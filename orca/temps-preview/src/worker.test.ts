// `orca plugin test .` runs this in Node with Orca's runtime: the real worker over a mock host
// that refuses what Orca refuses (missing capability, bad params, worker-only methods).
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const project = { id: 7, slug: 'shop', name: 'Shop', main_branch: 'main', enable_preview_environments: true }
const env = {
  id: 2, project_id: 7, name: 'feat-login', slug: 'feat-login', main_url: 'https://feat-login.shop.test',
  subdomain: 'feat-login', branch: 'feat/login', is_preview: true, protected: false, sleeping: false,
  current_deployment_id: 300, created_at: 0, updated_at: 0,
}
const dep = (id: number, status: string) => ({
  id, project_id: 7, environment_id: 2, status, url: '', is_current: id === 300, branch: 'feat/login',
  commit_hash: 'abcdef1234567', commit_message: 'Fix login', created_at: 0,
})

/** Stands in for the Temps server: the worker calls it with Node's global fetch. */
function fakeTemps(): { calls: string[]; restore(): void } {
  const calls: string[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const auth = new Headers(init?.headers).get('authorization')
    calls.push(`${method} ${url.pathname}`)
    if (auth !== 'Bearer tk_test') return new Response('unauthorized', { status: 401 })
    const p = url.pathname.replace(/^\/api/, '')
    const json = (v: unknown) => Response.json(v)
    if (p === '/projects/by-slug/shop') return json(project)
    if (p === '/projects/7/environments') return json([env])
    if (p === '/projects/7/deployments') return json({ deployments: [dep(300, 'completed'), dep(299, 'deployed')], total: 2, page: 1, per_page: 10 })
    if (p === '/projects/7/trigger-pipeline' && method === 'POST') return json({ message: 'Pipeline triggered', project_id: 7, environment_id: 2 })
    if (p === '/projects/7/error-groups') {
      return json({
        data: [{ id: 5, project_id: 7, title: 'TypeError: boom', error_type: 'TypeError', status: 'unresolved', total_count: 3, first_seen: 'a', last_seen: '2026-12-17T10:00:00Z' }],
        pagination: { page: 1, page_size: 15, total_count: 1, total_pages: 1 },
      })
    }
    if (p === '/projects/7/error-groups/5/events') {
      return json({ data: [{ id: 1, error_group_id: 5, timestamp: 't', created_at: 't', data: { stack: 'at login (app.ts:3)' } }], pagination: { page: 1, page_size: 1, total_count: 1, total_pages: 1 } })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  return { calls, restore: () => void (globalThis.fetch = real) }
}

function host(overrides: { secrets?: Record<string, string>; agents?: unknown[] } = {}) {
  return mockHost({
    settings: { serverUrl: 'https://temps.test', projectSlug: 'shop' },
    secrets: overrides.secrets ?? { apiToken: 'tk_test' },
    results: {
      'workspace.readContext': { workspaceId: 'ws1', branch: 'feat/login', displayName: 'feat/login', terminals: [{ id: 't1' }] },
      'workspace.list': { workspaces: [{ id: 'ws1', kind: 'worktree', name: 'feat/login', path: '/tmp/no-such-repo', branch: 'feat/login', hostId: 'local' }], truncated: false },
      'agents.list': { agents: overrides.agents ?? [{ terminalId: 't1', title: 'Claude', agent: 'claude', state: 'waiting', stateStartedAt: 0 }] },
      'terminal.sendText': { accepted: true },
    },
  })
}

test('status reads settings, secret and workspace, and Orca refuses nothing', async () => {
  const temps = fakeTemps()
  try {
    const worker = await mountWorker(main, { host: host() })
    const s = await worker.request('temps.status')
    assert.equal(s.configured, true)
    assert.equal(s.problem, null)
    assert.equal(s.phase, 'ready')
    assert.equal(s.url, 'https://feat-login.shop.test')
    assert.equal(s.previousDeploymentId, 299)
    assert.equal(s.agentCount, 1)
    assert.ok(!JSON.stringify(s).includes('tk_test'), 'the token never reaches the panel')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    temps.restore()
  }
})

test('without a token the panel is asked for one, and saving it stores a secret and tells panels', async () => {
  const temps = fakeTemps()
  try {
    const worker = await mountWorker(main, { host: host({ secrets: {} }) })
    assert.match((await worker.request('temps.status')).problem ?? '', /token/)
    await worker.request('temps.saveToken', { token: '  tk_test ' })
    assert.equal(worker.host.data().secrets.apiToken, 'tk_test')
    assert.deepEqual(worker.posts.at(-1), { event: 'temps.changed', payload: { reason: 'token' } })
    assert.equal((await worker.request('temps.status')).configured, true)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    temps.restore()
  }
})

test('deploy triggers the pipeline and tells open panels', async () => {
  const temps = fakeTemps()
  try {
    const worker = await mountWorker(main, { host: host() })
    assert.deepEqual(await worker.request('temps.deploy'), { message: 'Pipeline triggered' })
    assert.ok(temps.calls.includes('POST /api/projects/7/trigger-pipeline'))
    assert.deepEqual(worker.posts.at(-1), { event: 'temps.changed', payload: { reason: 'deploy' } })
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    temps.restore()
  }
})

test('sending an error types it into the agent terminal as a paste, without Enter', async () => {
  const temps = fakeTemps()
  try {
    const worker = await mountWorker(main, { host: host() })
    const { message } = await worker.request('temps.sendError', { groupId: 5 })
    assert.match(message, /Sent to Claude/)
    const [sent] = worker.host.callsOf('terminal.sendText') as { terminalId: string; text: string; enter: boolean }[]
    assert.equal(sent?.terminalId, 't1')
    assert.equal(sent?.enter, false)
    assert.ok(sent?.text.startsWith('\x1b[200~') && sent.text.endsWith('\x1b[201~'))
    assert.match(sent?.text ?? '', /TypeError: boom/)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    temps.restore()
  }
})

test('with no agent, sending fails with a readable action_failed error and types nothing', async () => {
  const temps = fakeTemps()
  try {
    const worker = await mountWorker(main, { host: host({ agents: [] }) })
    const err = await worker.request('temps.sendError', { groupId: 5 }).then(() => null, (e: { code?: string; message: string }) => e)
    assert.equal(err?.code, 'action_failed')
    assert.match(err?.message ?? '', /No agent is running/)
    assert.equal(worker.host.callsOf('terminal.sendText').length, 0)
    await worker.deactivate()
  } finally {
    temps.restore()
  }
})

test('a rejected token is reported, not thrown', async () => {
  const temps = fakeTemps()
  try {
    const worker = await mountWorker(main, { host: host({ secrets: { apiToken: 'tk_wrong' } }) })
    const s = await worker.request('temps.status')
    assert.equal(s.configured, true)
    assert.match(s.problem ?? '', /rejected the API token/)
    await worker.deactivate()
  } finally {
    temps.restore()
  }
})
