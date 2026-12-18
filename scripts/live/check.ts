// Live integration: the shared client, the Orca worker core and the Paseo server handlers
// against a real Temps server seeded by scripts/live/seed.ts.
//   bun scripts/live/check.ts /tmp/temps-ade-it.json
import { readFileSync } from 'node:fs'
import { TempsClient, memoryStore, phaseOf, type TempsInstance } from '../../packages/temps-client/src'
import { TempsCore, type CoreHost } from '../../orca/temps-preview/src/core'
import { createHandlers } from '../../paseo/temps-preview/server/handlers'
import { statusView } from '../../paseo/temps-preview/shared/contracts'

const seed = JSON.parse(readFileSync(process.argv[2] ?? '/tmp/temps-ade-it.json', 'utf8')) as {
  serverUrl: string; keyFile: string; projectSlug: string; projectId: number; branch: string; environmentId: number
  deployments: { first: number; second: number; failed: number }
}
const token = readFileSync(seed.keyFile, 'utf8').trim()
/** The seeded project has no git checkout, so the "workspace" is a path bound to the project. */
const REPO_PATH = '/tmp/ade-it-repo'
const instance: TempsInstance = { id: 'it', name: 'local-temps', serverUrl: seed.serverUrl, email: null, minted: false }
const bound = { [`path:${REPO_PATH}`]: { instanceId: 'it', projectSlug: seed.projectSlug } }

let failures = 0
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    console.log(`  ✔ ${name}`)
  } catch (e) {
    failures++
    console.log(`  ✖ ${name}\n      ${(e as Error).message}`)
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}
const show = (v: unknown) => JSON.stringify(v).slice(0, 400)

console.log(`Temps ${seed.serverUrl}, project ${seed.projectSlug} (#${seed.projectId}), branch ${seed.branch}`)
const client = new TempsClient({ baseUrl: seed.serverUrl, token })

console.log('\nShared client against real Temps')
await check('getBranchStatus finds the preview environment and the failed latest deployment', async () => {
  const s = await client.getBranchStatus(seed.projectSlug, seed.branch)
  assert(s.environment?.id === seed.environmentId, `environment ${show(s.environment)}`)
  assert(s.latest?.id === seed.deployments.failed, `latest ${show(s.latest)}`)
  assert(s.phase === 'failed', `phase ${s.phase} (status ${s.latest?.status})`)
})
await check('deployment statuses from real Temps map to phases', async () => {
  const list = await client.listDeployments(seed.projectId, { environmentId: seed.environmentId, perPage: 10 })
  const byId = new Map(list.deployments.map((d) => [d.id, d.status]))
  for (const id of [seed.deployments.first, seed.deployments.second]) {
    assert(phaseOf(byId.get(id)) !== 'none', `deployment ${id} missing from list`)
  }
  console.log(`      statuses: ${list.deployments.map((d) => `#${d.id}=${d.status}`).join(', ')}`)
})
await check('failed build log comes back as text with the failing step', async () => {
  const s = await client.getBranchStatus(seed.projectSlug, seed.branch)
  const r = await client.getFailedBuildLog(s)
  assert(r, 'no failed job found')
  assert(r.log.length > 0, 'empty log')
  console.log(`      failed job: ${r.job.name} (${r.job.status})${r.job.error_message ? ` — ${r.job.error_message.slice(0, 100)}` : ''}`)
  console.log(`      log tail: ${r.log.trim().split('\n').slice(-2).join(' | ').slice(0, 160)}`)
})
await check('error groups for the environment include the seeded errors', async () => {
  const s = await client.getBranchStatus(seed.projectSlug, seed.branch)
  const groups = await client.getBranchErrors(s)
  const types = groups.map((g) => g.error_type)
  assert(types.includes('TypeError') && types.includes('RangeError'), `groups ${show(groups.map((g) => [g.error_type, g.title, g.total_count]))}`)
  const typeErr = groups.find((g) => g.error_type === 'TypeError')!
  assert(typeErr.total_count >= 3, `TypeError count ${typeErr.total_count}`)
})
await check('latest error event carries a stack trace the formatter can read', async () => {
  const s = await client.getBranchStatus(seed.projectSlug, seed.branch)
  const g = (await client.getBranchErrors(s)).find((x) => x.error_type === 'TypeError')!
  const ev = await client.listErrorEvents(seed.projectId, g.id, 1)
  const { extractStack } = await import('../../packages/temps-client/src')
  const stack = extractStack(ev.data[0]?.data)
  assert(stack && stack.includes('getUser'), `stack ${show(ev.data[0]?.data)}`)
})
await check('a wrong token gets 401 from real Temps', async () => {
  const bad = new TempsClient({ baseUrl: seed.serverUrl, token: 'tk_not_a_real_key' })
  const err = await bad.getProjectBySlug(seed.projectSlug).then(() => null, (e) => e)
  assert(err?.status === 401, `got ${err?.status ?? 'success'}`)
})

console.log('\nOrca worker core against real Temps (Orca host faked, Temps real)')
const sent: { terminalId: string; text: string }[] = []
function orcaHostWith(store: CoreHost['store']): CoreHost {
  return {
    store,
    clientName: 'Orca live check',
    readContext: async () => ({ workspaceId: 'ws1', branch: seed.branch, terminals: [{ id: 't1' }] }),
    workspacePath: async () => REPO_PATH,
    gitRemote: async () => null,
    listAgents: async () => [{ terminalId: 't1', state: 'waiting', title: 'Claude' }],
    sendText: async (terminalId, text) => (sent.push({ terminalId, text }), true),
  }
}
const orcaHost = orcaHostWith(memoryStore({ instances: [instance], tokens: { it: token }, bindings: bound }))
const core = new TempsCore(orcaHost)
await check('panel status', async () => {
  const s = await core.status()
  assert(s.configured && !s.problem, show(s))
  assert(s.phase === 'failed' && s.environmentName && s.agentCount === 1, show(s))
  assert(s.previousDeploymentId === seed.deployments.second || s.previousDeploymentId === seed.deployments.first || s.previousDeploymentId === null, show(s))
  console.log(`      ${s.summary}; rollback target #${s.previousDeploymentId}`)
})
await check('send build failure types the real log into the agent', async () => {
  const msg = await core.sendBuildFailure()
  assert(/Sent to Claude/.test(msg), msg)
  assert(sent.at(-1)!.text.includes('failed in step'), show(sent.at(-1)))
})
await check('send error types the real stack trace into the agent', async () => {
  const errs = await core.errors()
  const te = errs.find((e) => e.errorType === 'TypeError')
  assert(te, show(errs))
  await core.sendError(te.id)
  assert(sent.at(-1)!.text.includes('getUser (lib/user.ts:42:17)'), sent.at(-1)!.text.slice(0, 500))
})

console.log('\nPaseo server handlers against real Temps')
const h = createHandlers({
  readSettings: async () => ({ values: { instances: [{ ...instance, token }], bindings: bound }, revision: 'r1' }),
  gitRemote: async () => null,
})
const ws = { branch: seed.branch, directory: REPO_PATH }
await check('status satisfies the RPC schema', async () => {
  const s = statusView.parse(await h.status(ws))
  assert(s.phase === 'failed', show(s))
})
await check('error message and build failure message', async () => {
  const errs = (await h.errors(ws)).errors
  const { text } = await h.errorMessage({ ...ws, groupId: errs[0]!.id })
  assert(text.includes('Stack trace'), text.slice(0, 300))
  const b = await h.buildFailureMessage(ws)
  assert(b.text.includes('Build log'), b.text.slice(0, 300))
})

console.log('\nSeveral instances against real Temps')
await check('the instance that has the project is found, skipping one that rejects its token', async () => {
  // Same server under two names; the first one's token is wrong, so probing must move on.
  const other: TempsInstance = { ...instance, id: 'stale', name: 'stale-key', serverUrl: seed.serverUrl.replace('127.0.0.1', 'localhost') }
  const store = memoryStore({ instances: [other, instance], tokens: { stale: 'tk_not_a_real_key', it: token } })
  const c = new TempsCore({ ...orcaHostWith(store), gitRemote: async () => `https://git.example.test/acme/${seed.projectSlug}.git` })
  const s = await c.status()
  assert(s.instanceId === 'it' && s.phase !== 'none', show(s))
  assert(store.bound.get(`git.example.test/acme/${seed.projectSlug}`)?.instanceId === 'it', show([...store.bound]))
})

// Approving needs a browser session; the admin's login stands in for the person in the browser.
const adminEmail = process.env.TEMPS_ADMIN_EMAIL
const adminPasswordFile = process.env.TEMPS_ADMIN_PASSWORD_FILE
console.log('\nBrowser sign-in against real Temps (approval done with the admin session)')
if (!adminEmail || !adminPasswordFile) {
  console.log('  - skipped: set TEMPS_ADMIN_EMAIL and TEMPS_ADMIN_PASSWORD_FILE to approve a sign-in')
} else {
  await check('sign in, approve, use the new key, then remove the instance and the key is revoked', async () => {
    const login = await fetch(`${seed.serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: readFileSync(adminPasswordFile, 'utf8').trim() }),
    })
    assert(login.ok, `admin login: ${login.status}`)
    const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')

    const store = memoryStore()
    const c = new TempsCore(orcaHostWith(store))
    assert((await c.status()).setup === 'server', 'starts unconnected')
    const { loginId, state } = await c.startLogin(seed.serverUrl, 'Signed-in Temps')
    assert(state.status === 'pending', show(state))
    console.log(`      code ${state.userCode}, page ${state.verificationUrl}`)
    assert(state.verificationUrl.includes(state.userCode), 'the page link carries the code')
    assert(state.verificationUrl.startsWith(`${seed.serverUrl}/`), `the page link must be a full URL on the server: ${state.verificationUrl}`)

    const approve = await fetch(`${seed.serverUrl}/api/auth/cli/device/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ user_code: state.userCode }),
    })
    assert(approve.ok, `approve: ${approve.status} ${await approve.text()}`)

    let done = await c.pollLogin(loginId)
    for (let i = 0; i < 20 && done.status === 'pending'; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      done = await c.pollLogin(loginId)
    }
    assert(done.status === 'approved' && done.instanceName === 'Signed-in Temps', show(done))
    const [saved] = await store.list()
    assert(saved?.minted && saved.email === adminEmail, show(saved))
    const minted = store.tokens.get(saved.id)!
    assert(minted.startsWith('tk_'), 'a Temps API key was stored')
    console.log(`      approved as ${saved.email}; key stored, not shown`)

    // One instance, no git remote: choose the project, then the panel shows the preview.
    assert((await c.status()).setup === 'project', 'asks for the project')
    console.log(`      ${await c.bind({ instanceId: saved.id, projectSlug: seed.projectSlug })}`)
    const s = await c.status()
    assert(s.configured && !s.problem && s.instanceName === 'Signed-in Temps', show(s))

    await c.removeInstance(saved.id)
    const after = await fetch(`${seed.serverUrl}/api/projects?page=1&per_page=1`, { headers: { authorization: `Bearer ${minted}` } })
    assert(after.status === 401, `the removed instance's key should be revoked, got ${after.status}`)
    assert((await store.list()).length === 0 && store.bound.size === 0, 'instance and binding removed')
  })
}

// Writes last: they change what the earlier checks read.
console.log('\nActions against real Temps')
await check('rollback to the previous good deployment creates a new deployment', async () => {
  const s = await core.status()
  assert(s.previousDeploymentId, 'no rollback target')
  const msg = await core.rollback(s.previousDeploymentId)
  assert(/Rolling back to deployment #\d+ \(new deployment #\d+\)/.test(msg), msg)
  console.log(`      ${msg}`)
})
await check('deploy triggers the pipeline (image project: Temps may refuse git pipelines)', async () => {
  const r = await core.deploy().then((m) => ({ ok: true, m }), (e: Error) => ({ ok: false, m: e.message }))
  console.log(`      ${r.ok ? 'accepted' : 'refused'}: ${r.m.slice(0, 200)}`)
  assert(r.ok || /Temps returned 4\d\d/.test(r.m), `unreadable error: ${r.m}`)
})

console.log(failures ? `\n${failures} check(s) failed` : '\nall live checks passed')
process.exit(failures ? 1 : 0)
