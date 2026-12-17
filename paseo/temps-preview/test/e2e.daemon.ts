// End-to-end check against a running Paseo daemon with this plugin installed:
//   PASEO_URL=ws://127.0.0.1:6797/ws bun test/e2e.daemon.ts
// It starts a fake Temps server on localhost, writes the plugin's settings through Paseo's own
// settings RPC, then calls every Temps RPC the way the app does. Each call goes app -> daemon ->
// plugin subprocess -> HTTP -> fake Temps. Not part of `bun test` because it needs a daemon.
import { DaemonClient } from '@getpaseo/client/internal/daemon-client'
import { buildFailureMessageRpc, deployRpc, errorMessageRpc, errorsRpc, rollbackRpc, statusRpc, statusView } from '../shared/contracts'

const PLUGIN = process.env.PLUGIN_ID ?? 'temps-preview'
const url = process.env.PASEO_URL ?? 'ws://127.0.0.1:6797/ws'
const TOKEN = 'tk_e2e_secret'

// ---- fake Temps -----------------------------------------------------------------------------
const seen: string[] = []
const project = { id: 7, slug: 'shop', name: 'Shop', main_branch: 'main', enable_preview_environments: true }
const env = {
  id: 2, project_id: 7, name: 'feat-login', slug: 'feat-login', main_url: 'https://feat-login.shop.test', subdomain: 'feat-login',
  branch: 'feat/login', is_preview: true, protected: false, sleeping: false, current_deployment_id: 300, created_at: 0, updated_at: 0,
}
const dep = (id: number, status: string) => ({
  id, project_id: 7, environment_id: 2, status, url: '', is_current: id === 300, branch: 'feat/login',
  commit_hash: 'abcdef1234567', commit_message: 'Fix login', created_at: 0,
})
let latestStatus = 'failed'
const temps = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const u = new URL(req.url)
    seen.push(`${req.method} ${u.pathname}${u.search}`)
    if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return new Response('unauthorized', { status: 401 })
    const p = u.pathname.replace(/^\/api/, '')
    if (p === '/projects/by-slug/shop') return Response.json(project)
    if (p === '/projects/7/environments') return Response.json([env])
    if (p === '/projects/7/deployments') return Response.json({ deployments: [dep(300, latestStatus), dep(299, 'completed')], total: 2, page: 1, per_page: 10 })
    if (p === '/projects/7/deployments/300/jobs') {
      return Response.json({ total: 1, jobs: [{ id: 1, deployment_id: 300, job_id: 'build', job_type: 'build', name: 'Build image', status: 'failed', log_id: 'l', error_message: 'exit code 1' }] })
    }
    if (p === '/projects/7/deployments/300/jobs/build/logs') return new Response('step 4/9: npm run build\nnpm ERR! missing script: build', { headers: { 'content-type': 'text/plain' } })
    if (p === '/projects/7/trigger-pipeline' && req.method === 'POST') return Response.json({ message: 'Pipeline triggered', project_id: 7, environment_id: 2 })
    if (p === '/projects/7/deployments/299/rollback' && req.method === 'POST') return Response.json(dep(301, 'pending'))
    if (p === '/projects/7/error-groups') {
      return Response.json({
        data: [{ id: 5, project_id: 7, title: "TypeError: Cannot read properties of undefined (reading 'id')", error_type: 'TypeError', status: 'unresolved', total_count: 12, first_seen: 'a', last_seen: '2026-12-17T10:00:00Z', affected_users: 3 }],
        pagination: { page: 1, page_size: 15, total_count: 1, total_pages: 1 },
      })
    }
    if (p === '/projects/7/error-groups/5/events') {
      return Response.json({
        data: [{ id: 1, error_group_id: 5, timestamp: 't', created_at: 't', data: { exception: { values: [{ type: 'TypeError', value: "Cannot read properties of undefined (reading 'id')", stacktrace: { frames: [{ function: 'getUser', filename: 'lib/user.ts', lineno: 42, colno: 17 }] } }] } } }],
        pagination: { page: 1, page_size: 1, total_count: 1, total_pages: 1 },
      })
    }
    return new Response('not found', { status: 404 })
  },
})

// ---- tiny runner ----------------------------------------------------------------------------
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

// The client the Paseo app itself uses for plugin RPCs. A wrong URL hangs, so bound the connect.
const daemon = new DaemonClient({ url, clientId: 'temps-e2e', clientType: 'cli', appVersion: '0.21.6' })
await Promise.race([
  daemon.connect(),
  new Promise((_, reject) => setTimeout(() => reject(new Error(`could not connect to ${url} within 10s`)), 10_000)),
])
const invoke = (method: string, input: unknown) => daemon.invokePluginRpc(PLUGIN, method, input)
const ws = { branch: 'feat/login', directory: process.cwd() }

console.log(`Paseo ${url}, plugin ${PLUGIN}, fake Temps http://127.0.0.1:${temps.port}`)

await check('plugin is installed and running', async () => {
  const list = (await daemon.listPlugins()) as { id: string; status: string }[]
  const me = list.find((p) => p.id === PLUGIN)
  assert(me, `not installed; have ${list.map((p) => p.id).join(', ')}`)
  assert(me.status === 'running', `status ${me.status}`)
})

await check('daemon compiled the client bundle (panel + settings screen)', async () => {
  const catalog = (await daemon.getPluginCatalog()) as { id: string; clientBundle?: string; clientBundleHash?: string }[]
  const me = catalog.find((p) => p.id === PLUGIN)
  assert(me?.clientBundle && me.clientBundleHash, `no client bundle: ${JSON.stringify(me)?.slice(0, 200)}`)
  for (const text of ['Send build failure to agent', 'Open Temps settings', 'API token', 'temps.status']) {
    assert(me.clientBundle.includes(text), `bundle is missing "${text}"`)
  }
})

await check('before configuring, status explains what is missing', async () => {
  const read = (await invoke('settings.temps.read', {})) as { status: string; revision: string }
  if (read.status === 'ready') await invoke('settings.temps.write', { revision: read.revision, values: { serverUrl: '', projectSlug: '', token: '' } })
  const s = statusView.parse(await invoke(statusRpc.name, ws))
  assert(s.configured === false && /server URL/.test(s.problem ?? ''), JSON.stringify(s))
})

await check('settings write through Paseo’s settings RPC', async () => {
  const read = (await invoke('settings.temps.read', {})) as { status: string; revision: string }
  assert(read.status === 'ready', `settings ${read.status}`)
  const res = (await invoke('settings.temps.write', {
    revision: read.revision,
    values: { serverUrl: `http://127.0.0.1:${temps.port}`, projectSlug: 'shop', token: TOKEN },
  })) as { status: string }
  assert(res.status === 'saved', `write ${JSON.stringify(res)}`)
})

await check('status reaches Temps and comes back schema-valid, without the token', async () => {
  const s = statusView.parse(await invoke(statusRpc.name, ws))
  assert(s.configured && !s.problem, JSON.stringify(s))
  assert(s.phase === 'failed' && s.projectSlug === 'shop' && s.environmentName === 'feat-login', JSON.stringify(s))
  assert(s.previousDeploymentId === 299, `previous ${s.previousDeploymentId}`)
  assert(!JSON.stringify(s).includes(TOKEN), 'token leaked into the panel response')
})

await check('errors list', async () => {
  const { errors } = (await invoke(errorsRpc.name, ws)) as { errors: { id: number; errorType: string }[] }
  assert(errors.length === 1 && errors[0]!.id === 5 && errors[0]!.errorType === 'TypeError', JSON.stringify(errors))
})

await check('error message for the agent has the stack trace', async () => {
  const { text } = (await invoke(errorMessageRpc.name, { ...ws, groupId: 5 })) as { text: string }
  assert(text.includes('`feat/login`') && text.includes('getUser (lib/user.ts:42:17)'), text)
})

await check('build failure message has the failed step and log tail', async () => {
  const { text } = (await invoke(buildFailureMessageRpc.name, ws)) as { text: string }
  assert(text.includes('"Build image"') && text.includes('missing script: build') && text.includes('exit code 1'), text)
})

await check('deploy triggers the pipeline for the branch', async () => {
  const { message } = (await invoke(deployRpc.name, ws)) as { message: string }
  assert(message === 'Pipeline triggered', message)
  assert(seen.some((s) => s.startsWith('POST /api/projects/7/trigger-pipeline')), 'no trigger call')
})

await check('rollback to the previous good deployment', async () => {
  const { message } = (await invoke(rollbackRpc.name, { ...ws, deploymentId: 299 })) as { message: string }
  assert(message.includes('#299') && message.includes('#301'), message)
})

await check('bad input is rejected by the RPC schema before reaching the plugin', async () => {
  const err = await invoke(rollbackRpc.name, { ...ws, deploymentId: 'nope' }).then(() => null, (e: Error) => e)
  assert(err, 'accepted a string deploymentId')
})

await check('a rejected token is reported in status, not thrown', async () => {
  const read = (await invoke('settings.temps.read', {})) as { revision: string; values: Record<string, string> }
  await invoke('settings.temps.write', { revision: read.revision, values: { ...read.values, token: 'tk_wrong' } })
  const s = statusView.parse(await invoke(statusRpc.name, ws))
  assert(/rejected the API token/.test(s.problem ?? ''), JSON.stringify(s))
})

await check('Temps unreachable gives a readable error on deploy', async () => {
  const read = (await invoke('settings.temps.read', {})) as { revision: string; values: Record<string, string> }
  await invoke('settings.temps.write', { revision: read.revision, values: { ...read.values, token: TOKEN, serverUrl: 'http://127.0.0.1:9' } })
  const err = await invoke(deployRpc.name, ws).then(() => null, (e: Error) => e)
  assert(err && /Could not reach Temps/.test(err.message), String(err?.message))
})

// Leave the plugin unconfigured again.
const last = (await invoke('settings.temps.read', {})) as { revision: string }
await invoke('settings.temps.write', { revision: last.revision, values: { serverUrl: '', projectSlug: '', token: '' } })

await daemon.close()
temps.stop(true)
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed')
process.exit(failures ? 1 : 0)
