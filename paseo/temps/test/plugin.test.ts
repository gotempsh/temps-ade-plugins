import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createHandlers, type AgentLauncher } from '../server/handlers'
import { tempsAgentTools } from '../server/agent-tools'
import { createAutofix } from '../server/autofix'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { agentTaskRpc, errorItem, fixErrorsRpc, instancesView, overviewView, loginState, statusView, tempsSettings, type TempsSettingsValues } from '../shared/contracts'
import { deployment, fakeFetch, previewEnv, prodEnv, project } from '../../../packages/temps-client/test/fixtures'

const root = join(import.meta.dir, '..')

function handlers(settings: Partial<TempsSettingsValues> | null, routes: Parameters<typeof fakeFetch>[0] = {}, branchOnDisk: string | null = null) {
  const api = fakeFetch(routes)
  const h = createHandlers({
    gitBranch: async () => branchOnDisk,
    readSettings: async () => (settings ? { values: { instances: [], bindings: {}, autofix: {}, ...settings }, revision: 'r1' } : null),
    gitRemote: async () => 'https://github.com/acme/shop.git',
    fetch: api.fetch,
    now: () => 5,
  })
  return { h, api }
}

const instance = { id: 'a', name: 'temps.test', serverUrl: 'https://temps.test', email: null, minted: false, token: 'tk_secret' }
const ok: Partial<TempsSettingsValues> = { instances: [instance] }
const ws = { branch: 'feat/login', directory: '/repo' }
const routes = {
  'GET /projects/by-slug/shop': () => project,
  'GET /projects/7/environments': () => [previewEnv],
  'GET /projects/7/deployments': () => ({ deployments: [deployment({ status: 'failed' })], total: 1, page: 1, per_page: 10 }),
}

describe('server handlers', () => {
  test('status output satisfies the RPC schema Paseo validates', async () => {
    const { h } = handlers(ok, routes)
    const out = await h.status(ws)
    expect(statusView.parse(out)).toEqual(out)
    expect(out).toMatchObject({ configured: true, phase: 'failed', projectSlug: 'shop', branch: 'feat/login' })
  })

  test('unconfigured and invalid settings say what is missing', async () => {
    expect((await handlers(null).h.status(ws)).setup).toBe('server')
    expect(await handlers({ instances: [{ ...instance, token: '' }] }).h.status(ws)).toMatchObject({ setup: 'token', problem: 'Sign in to temps.test again.' })
    expect((await handlers(ok).h.status({ branch: null, directory: null })).setup).toBe('workspace')
    expect((await handlers(ok).h.status({ branch: null, directory: '/repo' })).setup).toBe('workspace')
  })

  test('when Paseo does not know the branch, git in the checkout is asked', async () => {
    const out = await handlers(ok, routes, 'feat/login').h.status({ branch: null, directory: '/repo' })
    expect(out).toMatchObject({ configured: true, branch: 'feat/login', projectSlug: 'shop' })
  })

  test('a pasted token is checked, and the record to save comes back with it', async () => {
    const { h } = handlers(null, { 'GET /projects': () => ({ projects: [] }) })
    const { instance: rec } = await h.checkInstance({ serverUrl: 'https://temps.test/', token: ' tk_new ', name: null })
    expect(rec).toMatchObject({ name: 'temps.test', serverUrl: 'https://temps.test', token: 'tk_new', minted: false })
    const bad = await handlers(null, { 'GET /projects': () => new Response('no', { status: 401 }) }).h.checkInstance({ serverUrl: 'https://temps.test', token: 'x', name: null }).then(() => null, (e: Error) => e)
    expect(bad?.message).toBe('temps.test rejected that API token. Check it, or sign in with the browser.')
  })

  test('binding checks the project and returns what to save for this repository', async () => {
    const { h } = handlers(ok, { 'GET /projects/by-slug/shop': () => project })
    expect(await h.bind({ ...ws, instanceId: 'a', projectSlug: null })).toEqual({
      message: 'This repository now uses Shop on temps.test.',
      repo: 'github.com/acme/shop',
      binding: { instanceId: 'a', projectSlug: null },
    })
  })

  test('browser sign-in hands the approved instance to the client to save', async () => {
    let now = 0
    const api = fakeFetch({
      'POST /auth/cli/device/start': () => ({ device_code: 'dev', user_code: 'ABCD-1234', verification_uri: 'https://temps.test/cli-login', verification_uri_complete: 'https://temps.test/cli-login/ABCD-1234', expires_in: 600, interval: 1 }),
      'POST /auth/cli/device/poll': () => ({ status: 'approved', api_key: 'tk_new', email: 'dev@temps.test', role: 'admin', key_prefix: 'tk_ne', user_id: 1 }),
    })
    const h = createHandlers({ readSettings: async () => null, gitRemote: async () => null, fetch: api.fetch, now: () => now })
    const { loginId, state } = await h.loginStart({ serverUrl: 'https://temps.test', name: 'Prod' })
    expect(loginState.parse(state)).toMatchObject({ status: 'pending', userCode: 'ABCD-1234' })
    now = 5_000
    const done = await h.loginPoll({ loginId })
    expect(loginState.parse(done)).toMatchObject({ status: 'approved', instance: { name: 'Prod', serverUrl: 'https://temps.test', email: 'dev@temps.test', minted: true, token: 'tk_new' } })
  })

  test('instances view satisfies its schema and carries no tokens', async () => {
    const out = await handlers(ok).h.instances(ws)
    expect(instancesView.parse(out)).toEqual(out)
    expect(JSON.stringify(out)).not.toContain('tk_secret')
  })

  test('errors are readable and never include the token', async () => {
    const { h } = handlers(ok, { 'GET /projects/by-slug/shop': () => new Response('denied tk_secret', { status: 403 }) })
    const err = await h.deploy(ws).catch((e) => e as Error)
    expect(err.message).toBe('This API token cannot access that project on temps.test.')
  })

  test('build failure message comes back as text for the composer', async () => {
    const { h } = handlers(ok, {
      ...routes,
      'GET /projects/7/deployments/200/jobs': () => ({
        total: 1,
        jobs: [{ id: 2, deployment_id: 200, job_id: 'build', job_type: 'x', name: 'Build image', status: 'failed', log_id: 'b' }],
      }),
      'GET /projects/7/deployments/200/jobs/build/logs': () => 'npm ERR! missing script: build',
    })
    const { text } = await h.buildFailureMessage(ws)
    expect(text).toContain('failed in step "Build image"')
    expect(text).toContain('missing script: build')
  })

  test('errors list satisfies its schema', async () => {
    const { h } = handlers(ok, {
      ...routes,
      'GET /projects/7/error-groups': () => ({
        data: [{ id: 5, project_id: 7, title: 'TypeError: boom', error_type: 'TypeError', status: 'unresolved', total_count: 3, first_seen: 'a', last_seen: 'b' }],
        pagination: { page: 1, page_size: 15, total_count: 1, total_pages: 1 },
      }),
    })
    const { errors } = await h.errors(ws)
    expect(errors.map((e) => errorItem.parse(e))).toEqual(errors)
  })

  test('rollback posts to the chosen deployment', async () => {
    const { h, api } = handlers(ok, { ...routes, 'POST /projects/7/deployments/150/rollback': () => deployment({ id: 201 }) })
    expect((await h.rollback({ ...ws, deploymentId: 150 })).message).toContain('#150')
    expect(api.calls.at(-1)!.method).toBe('POST')
  })
})

describe('settings', () => {
  test('defaults fill an empty document', () => {
    expect(tempsSettings.schema.parse({})).toEqual({ instances: [], bindings: {}, autofix: {} })
    expect(tempsSettings.scope).toBe('host')
  })

  test('version 1 (one server and token) migrates to a first instance', async () => {
    const v2 = await tempsSettings.migrate!({ serverUrl: 'https://temps.test', projectSlug: '', token: 'tk_old' }, 1)
    expect(tempsSettings.schema.parse(v2)).toEqual({
      instances: [{ id: 'default', name: 'temps.test', serverUrl: 'https://temps.test', email: null, minted: false, token: 'tk_old' }],
      bindings: {},
      autofix: {},
    })
    expect(await tempsSettings.migrate!({ serverUrl: '', token: '' }, 1)).toEqual({ instances: [], bindings: {}, autofix: {} })
  })
})

// Paseo refuses to compile a plugin that breaks these rules, so check them here first.
describe('Paseo layout rules', () => {
  const files = (dir: string): string[] =>
    readdirSync(join(root, dir)).flatMap((f) => {
      const p = join(dir, f)
      return statSync(join(root, p)).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : []
    })
  const imports = (file: string) => [...readFileSync(join(root, file), 'utf8').matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!)

  /** Top-level plugin folder an import lands in: 'client', 'server', 'shared', or null for packages. */
  const area = (file: string, i: string) => (i.startsWith('.') ? relative(root, join(root, file, '..', i)).split('/')[0] : null)

  test('client code imports no server code and no node: modules', () => {
    for (const f of ['index.client.tsx', ...files('client')]) {
      for (const i of imports(f)) {
        expect({ f, i, bad: i.startsWith('node:') || area(f, i) === 'server' }).toMatchObject({ bad: false })
      }
    }
  })

  test('server code imports no client code or React', () => {
    for (const f of ['index.server.ts', ...files('server')]) {
      for (const i of imports(f)) {
        expect({ f, i, bad: i === 'react' || i.startsWith('react-native') || area(f, i) === 'client' }).toMatchObject({ bad: false })
      }
    }
  })

  test('shared code imports neither side', () => {
    for (const f of files('shared')) {
      for (const i of imports(f)) expect({ f, i, bad: ['client', 'server'].includes(area(f, i) ?? '') || i.startsWith('node:') }).toMatchObject({ bad: false })
    }
  })

  test('nothing imports outside the plugin folder', () => {
    for (const f of ['index.client.tsx', 'index.server.ts', ...files('client'), ...files('server'), ...files('shared')]) {
      for (const i of imports(f)) {
        if (!i.startsWith('.')) continue
        const target = relative(root, join(root, f, '..', i))
        expect({ f, i, outside: target.startsWith('..') }).toMatchObject({ outside: false })
      }
    }
  })

  test('only entry files sit at the plugin root', () => {
    const rootTs = readdirSync(root).filter((f) => /\.(ts|tsx)$/.test(f))
    expect(rootTs.sort()).toEqual(['index.client.tsx', 'index.server.ts'])
  })

  test('vendored Temps client matches packages/temps-client (run `bun run sync-client`)', () => {
    const src = join(root, '../../packages/temps-client/src')
    for (const f of readdirSync(src)) {
      expect(readFileSync(join(root, 'server/temps-client', f), 'utf8')).toBe(readFileSync(join(src, f), 'utf8'))
    }
  })
})

const errorRoutes = {
  ...routes,
  'GET /projects/7/error-groups': () => ({
    data: [{ id: 5, project_id: 7, title: 'TypeError: boom', error_type: 'TypeError', status: 'unresolved', total_count: 3, first_seen: 'a', last_seen: 'b' }],
    pagination: { page: 1, page_size: 50, total_count: 1, total_pages: 1 },
  }),
  'GET /projects/7/error-groups/5/events': () => ({
    data: [{ id: 1, error_group_id: 5, timestamp: 't', created_at: 't', data: { stack: 'at checkout (cart.ts:12)' } }],
    pagination: { page: 1, page_size: 1, total_count: 1, total_pages: 1 },
  }),
}

function launcher(providers = [{ provider: 'claude', available: true }]) {
  const calls: { kind: string; options: Record<string, any> }[] = []
  const paseo: AgentLauncher = {
    providers: { listAvailable: async () => ({ providers }) },
    agents: { create: async (options) => (calls.push({ kind: 'agent', options }), { id: 'ag1' }) },
    workspaces: {
      create: async (options) => {
        calls.push({ kind: 'workspace', options })
        return { id: 'ws1', agents: { create: async (agent) => (calls.push({ kind: 'workspace-agent', options: agent }), { id: 'ag2' }) } }
      },
    },
  }
  return { paseo, calls }
}

describe('fix with agent', () => {
  test('starts an agent in a new worktree branched off the checkout', async () => {
    const { h } = handlers(ok, errorRoutes)
    const { paseo, calls } = launcher()
    const out = await h.fixErrors({ ...ws, groupIds: [5], provider: 'codex/gpt-5', worktree: true }, paseo)
    expect(fixErrorsRpc.output.parse(out)).toEqual(out)
    expect(out.workspaceId).toBe('ws1')
    const { options } = calls[0]!
    expect(calls[0]!.kind).toBe('workspace')
    expect(options.source).toMatchObject({ kind: 'worktree', cwd: '/repo', action: 'branch-off', baseBranch: 'feat/login' })
    expect(options.source.branchName).toMatch(/^temps-fix\/typeerror-boom-/)
    expect(options.agent).toBeUndefined()
    expect(calls[1]!.kind).toBe('workspace-agent')
    const agentOpts = calls[1]!.options
    expect(agentOpts.cwd).toBeUndefined()
    expect(agentOpts.config).toEqual({ provider: 'codex/gpt-5' })
    expect(agentOpts.prompt).toContain('TypeError: boom')
    expect(agentOpts.prompt).toContain('at checkout (cart.ts:12)')
    expect(agentOpts.labels).toEqual({ 'temps.project': 'shop', 'temps.errors': '5' })
  })

  test('works in this checkout with the first available provider when none is given', async () => {
    const { h } = handlers(ok, errorRoutes)
    const { paseo, calls } = launcher([{ provider: 'opencode', available: false }, { provider: 'claude', available: true }])
    const out = await h.fixErrors({ ...ws, groupIds: [5], provider: null, worktree: false }, paseo)
    expect(out.workspaceId).toBeNull()
    expect(calls[0]).toMatchObject({ kind: 'agent', options: { cwd: '/repo', config: { provider: 'claude' } } })
  })

  test('a Paseo failure says it was Paseo, not Temps', async () => {
    const { h } = handlers(ok, errorRoutes)
    const { paseo } = launcher()
    paseo.workspaces.create = async () => {
      throw new Error('createAgent requires provider and cwd')
    }
    const err = await h.fixErrors({ ...ws, groupIds: [5], provider: 'claude', worktree: true }, paseo).then(() => null, (e: Error) => e)
    expect(err?.message).toBe('Paseo could not create the worktree: createAgent requires provider and cwd')
  })

  test('says so when no provider is available', async () => {
    const { h } = handlers(ok, errorRoutes)
    const err = await h.fixErrors({ ...ws, groupIds: [5], provider: null, worktree: false }, launcher([]).paseo).then(() => null, (e: Error) => e)
    expect(err?.message).toContain('No agent provider')
  })
})

describe('agent tools', () => {
  const run = async (h: ReturnType<typeof handlers>['h'], name: string, input: unknown = {}) => {
    const tools = tempsAgentTools({ service: h.service, gitBranch: async () => 'feat/login' })
    const t = tools.find((x) => x.name === name)!
    return (t as any).execute(input, { agent: { cwd: '/repo' } })
  }

  test('every tool has a valid name and a description', () => {
    const tools = tempsAgentTools({ service: handlers(ok).h.service, gitBranch: async () => null })
    expect(tools.map((t) => t.name)).toEqual([
      'temps_status', 'temps_errors', 'temps_error_details', 'temps_build_failure',
      'temps_analytics', 'temps_performance', 'temps_traces', 'temps_trace',
    ])
    for (const t of tools) expect(t.name).toMatch(/^[a-z][a-z0-9_]*$/)
  })

  test('errors come from the project linked to the agent checkout', async () => {
    const { h } = handlers(ok, errorRoutes)
    const out = await run(h, 'temps_errors')
    expect(out.isError).toBeUndefined()
    expect(out.text).toContain('TypeError: boom')
  })

  test('traces pass the filters to Temps', async () => {
    const { h, api } = handlers(ok, { ...routes, 'GET /otel/trace-summaries': () => ({ data: [{ trace_id: 'abc' }], total: 1 }) })
    const out = await run(h, 'temps_traces', { hours: 2, status: 'error', sort_by: 'duration', limit: 5 })
    expect(out.isError).toBeUndefined()
    const url = new URL(api.calls.find((c) => c.url.includes('trace-summaries'))!.url)
    expect(url.searchParams.get('project_id')).toBe('7')
    expect(url.searchParams.get('status')).toBe('error')
    expect(url.searchParams.get('sort_by')).toBe('duration')
    expect(url.searchParams.get('limit')).toBe('5')
  })

  test('a checkout off any branch is a readable tool error', async () => {
    const { h } = handlers(ok, routes)
    const tools = tempsAgentTools({ service: h.service, gitBranch: async () => null })
    const out = await (tools[0] as any).execute({}, { agent: { cwd: '/tmp/x' } })
    expect(out).toMatchObject({ isError: true })
    expect(out.text).toContain('not on a git branch')
  })
})

describe('domains', () => {
  test('custom domains of the environment come first, active before pending, then Temps domains', async () => {
    const { h } = handlers(ok, {
      ...routes,
      'GET /projects/7/custom-domains': () => ({
        domains: [
          { id: 1, domain: 'www.shop.com', status: 'pending', redirect_to: null, branch: null, environment: { id: 2, name: 'p', slug: 'p' } },
          { id: 2, domain: 'shop.com', status: 'active', redirect_to: null, branch: null, environment: { id: 2, name: 'p', slug: 'p' } },
          { id: 3, domain: 'prod.shop.com', status: 'active', redirect_to: null, branch: null, environment: { id: 1, name: 'x', slug: 'x' } },
        ],
        total: 3,
      }),
      'GET /projects/7/environments/2/domains': () => [
        { id: 9, environment_id: 2, domain: 'feat-login.shop.example.com', url: 'https://feat-login.shop.example.com' },
        { id: 10, environment_id: 2, domain: 'alt.shop.example.com', url: 'https://alt.shop.example.com' },
      ],
    })
    const out = await h.status(ws)
    expect(statusView.parse(out)).toEqual(out)
    expect(out.domains.map((d) => [d.url, d.custom, d.status])).toEqual([
      ['https://shop.com', true, 'active'],
      ['https://www.shop.com', true, 'pending'],
      ['https://feat-login.shop.example.com', false, null],
      ['https://alt.shop.example.com', false, null],
    ])
  })
})

describe('project timestamps', () => {
  test('a server sending last_deployment as a date string still satisfies the schemas', async () => {
    const listed = { ...project, repo_owner: 'acme', repo_name: 'shop', last_deployment: '2026-12-17T10:00:00Z' }
    const { h } = handlers(ok, { ...routes, 'GET /projects': () => ({ projects: [listed], total: 1, page: 1, per_page: 100 }) })
    const out = await h.instances(ws)
    expect(instancesView.parse(out)).toEqual(out)
    expect(out.matches[0]!.project.lastDeployedAt).toBe(Date.parse('2026-12-17T10:00:00Z'))
  })
})

const insightRoutes = {
  ...errorRoutes,
  'GET /projects/7/deployments': () => ({
    deployments: [deployment({ id: 300, status: 'completed', is_current: true, created_at: 1_765_000_000_000 }), deployment({ id: 299, status: 'failed' })],
    total: 2, page: 1, per_page: 5,
  }),
  'GET /analytics/general-stats': () => ({ total_unique_visitors: 1234, total_page_views: 5600, total_visits: 1500, avg_bounce_rate: 41.2, visitors_trend_percentage: 12.5 }),
  'GET /analytics/page-paths': () => ({ page_paths: [{ page_path: '/', page_view_count: 3000 }, { page_path: '/pricing', page_view_count: 900 }], total_count: 2 }),
  'GET /projects/7/unique-counts': (url: URL) => ({ count: { visitors: 400, sessions: 520, paths: 31, returning_visitors: 100 }[url.searchParams.get('metric')!] }),
  'GET /projects/7/hourly-visits': () => [{ date: '2026-12-17T09:00:00Z', count: 4 }, { date: '2026-12-17T10:00:00Z', count: 9 }],
  'GET /projects/7/events/properties/breakdown': (url: URL) =>
    url.searchParams.get('group_by') === 'referrer_hostname'
      ? { items: [{ value: 'google.com', count: 30, percentage: 30 }, { value: '', count: 70, percentage: 70 }], total: 100, property: 'referrer_hostname' }
      : { items: [], total: 0, property: url.searchParams.get('group_by') },
  'GET /performance/metrics': () => ({ lcp_p75: 3200, inp_p75: 150, cls_p75: 0.31, fcp_p75: 1200, ttfb_p75: 400 }),
  'GET /performance/page-metrics': () => ({
    groups: [
      { group_key: '/pricing', events: 40, lcp: 2100, cls: 0.02 },
      { group_key: '/blog', events: 25, lcp: 5200, inp: 600 },
    ],
    total_events: 65, grouped_by: 'path',
  }),
  'GET /otel/trace-summaries': (url: URL) => {
    const failing = url.searchParams.get('status') === 'error'
    const t = { trace_id: failing ? 'bad1' : 'slow1', root_span_name: failing ? 'POST /checkout' : 'GET /search', service_name: 'web', duration_ms: failing ? 830 : 2400, error_count: failing ? 1 : 0, span_count: 12, start_time: '2026-12-17T10:00:00Z', kind: 'SERVER', status_code: failing ? 'ERROR' : 'OK' }
    return { data: [t], total: failing ? 3 : 250 }
  },
  'GET /otel/traces/7/bad1': () => ({
    count: 2,
    data: [
      { span_id: 'a', parent_span_id: null, name: 'POST /checkout', duration_ms: 830, status_code: 'ERROR', status_message: 'card declined' },
      { span_id: 'b', parent_span_id: 'a', name: 'db.query orders', duration_ms: 700, status_code: 'OK' },
    ],
  }),
}

describe('overview', () => {
  test('the project at a glance satisfies its schema, with vitals rated and worst pages first', async () => {
    const { h, api } = handlers(ok, insightRoutes)
    const o = await h.overview({ ...ws, scope: 'project' })
    expect(overviewView.parse(o)).toEqual(o)
    expect(o.visitors).toEqual({ visitors: 1234, pageViews: 5600, visits: 1500, bounceRate: 41.2, trend: 12.5 })
    expect(o.vitals!.map((v) => [v.name, v.display, v.rating])).toEqual([
      ['LCP', '3.2 s', 'fair'], ['INP', '150 ms', 'good'], ['CLS', '0.31', 'poor'], ['FCP', '1.2 s', 'good'], ['TTFB', '400 ms', 'good'],
    ])
    expect(o.slowPages.map((p) => p.path)).toEqual(['/blog', '/pricing'])
    expect(o.errors).toMatchObject({ open: 1, events: 3 })
    expect(o.traces).toMatchObject({ total: 250, failing: 3 })
    expect(o.traces!.failed[0]!.url).toBe('https://temps.test/projects/shop/traces/bad1')
    expect(o.deployments[0]).toMatchObject({ id: 300, phase: 'ready', current: true, environment: 'feat-login' })
    expect(o.links.speed).toBe('https://temps.test/projects/shop/speed')
    expect(o.traffic).toMatchObject({ visitors: 400, sessions: 520, pages: 31, returning: 25 })
    expect(o.traffic!.hourly.filter((x) => x.count).map((x) => x.count)).toEqual([4, 9])
    expect(o.traffic!.breakdowns).toEqual([
      {
        key: 'referrers',
        title: 'Referrers',
        url: 'https://temps.test/projects/shop/analytics/dimensions/referrers',
        items: [{ value: 'Direct', count: 70, percentage: 70 }, { value: 'google.com', count: 30, percentage: 30 }],
      },
    ])
    // Project scope does not filter by environment.
    const stats = new URL(api.calls.find((c) => c.url.includes('general-stats'))!.url)
    expect(stats.searchParams.get('environment_id')).toBeNull()
  })

  test('branch scope filters every query by the branch environment', async () => {
    const { h, api } = handlers(ok, insightRoutes)
    await h.overview({ ...ws, scope: 'branch' })
    for (const part of ['general-stats', 'performance/metrics', 'trace-summaries', 'error-groups']) {
      const call = api.calls.find((c) => c.url.includes(part))!
      expect(new URL(call.url).searchParams.get('environment_id')).toBe('2')
    }
  })

  test('a section Temps cannot give is null, not an error', async () => {
    const { h } = handlers(ok, { ...insightRoutes, 'GET /performance/metrics': () => new Response('no', { status: 500 }), 'GET /analytics/general-stats': () => new Response('no', { status: 404 }) })
    const o = await h.overview({ ...ws, scope: 'project' })
    expect(o.vitals).toBeNull()
    expect(o.visitors).toBeNull()
    expect(o.traces).not.toBeNull()
  })
})

describe('quick actions', () => {
  test('speed task lists the vitals and the slowest pages', async () => {
    const { h } = handlers(ok, insightRoutes)
    const { paseo, calls } = launcher()
    const out = await h.agentTask({ ...ws, kind: 'speed', scope: 'project', provider: 'claude', worktree: true }, paseo)
    expect(agentTaskRpc.output.parse(out)).toEqual(out)
    const prompt = calls[1]!.options.prompt as string
    expect(prompt).toContain('LCP 3.2 s (fair)')
    expect(prompt.indexOf('/blog')).toBeLessThan(prompt.indexOf('/pricing'))
    expect(calls[1]!.options.labels).toMatchObject({ 'temps.task': 'speed' })
    expect(out.message).toContain('speed up the slowest pages')
  })

  test('traces task includes the spans of failing traces', async () => {
    const { h } = handlers(ok, insightRoutes)
    const { paseo, calls } = launcher()
    await h.agentTask({ ...ws, kind: 'traces', scope: 'project', provider: 'claude', worktree: false }, paseo)
    const prompt = calls[0]!.options.prompt as string
    expect(prompt).toContain('POST /checkout')
    expect(prompt).toContain('POST /checkout 830 ms ERROR: card declined')
    expect(prompt).toContain('  db.query orders 700 ms')
    expect(calls[0]!.options.cwd).toBe('/repo')
  })

  test('errors task takes the newest open errors in the chosen scope', async () => {
    const { h, api } = handlers(ok, insightRoutes)
    const { paseo, calls } = launcher()
    await h.agentTask({ ...ws, kind: 'errors', scope: 'project', provider: 'claude', worktree: true }, paseo)
    expect(calls[1]!.options.prompt).toContain('all environments')
    const call = api.calls.find((c) => c.url.includes('error-groups?'))!
    expect(new URL(call.url).searchParams.get('environment_id')).toBeNull()
  })

  test('nothing to do is a readable error', async () => {
    const { h } = handlers(ok, { ...insightRoutes, 'GET /performance/metrics': () => ({}), 'GET /performance/page-metrics': () => ({ groups: [], total_events: 0 }) })
    const err = await h.agentTask({ ...ws, kind: 'speed', scope: 'project', provider: 'claude', worktree: true }, launcher().paseo).then(() => null, (e: Error) => e)
    expect(err?.message).toBe('Temps has no page speed data for the last day yet.')
  })
})

describe('auto-fix', () => {
  const NOW = Date.parse('2026-12-18T12:00:00Z')
  const rule = { instanceId: 'a', projectSlug: 'shop', environment: 'production' as const, minEvents: 1, maxPerDay: 3, since: NOW - 60_000, cwd: '/repo', provider: null }
  const routes = {
    'GET /projects/by-slug/shop': () => project,
    'GET /projects/7/environments': () => [prodEnv, previewEnv],
    'GET /projects/7/deployments': () => ({ deployments: [deployment({ id: 100, environment_id: 1, status: 'completed', branch: 'main' })], total: 1, page: 1, per_page: 5 }),
    'GET /projects/7/error-groups': () => ({
      data: [{ id: 9, project_id: 7, title: 'boom', error_type: 'TypeError', status: 'unresolved', total_count: 2, first_seen: new Date(NOW).toISOString(), last_seen: 'b' }],
      pagination: { page: 1, page_size: 50, total_count: 1, total_pages: 1 },
    }),
    'GET /projects/7/error-groups/9/events': () => ({ data: [], pagination: { page: 1, page_size: 1, total_count: 0, total_pages: 0 } }),
  }

  test('a rule in the settings starts an agent in a new worktree off main and notifies', async () => {
    const settings = { ...ok, autofix: { 'github.com/acme/shop': rule } }
    const { h } = handlers(settings, routes)
    const { paseo, calls } = launcher()
    const notes: unknown[] = []
    let api: typeof paseo | null = null
    const af = createAutofix({
      service: h.service,
      readSettings: async () => ({ values: { instances: [], bindings: {}, ...settings } }),
      paseo: () => api,
      notify: async (run, ws) => void notes.push({ ok: run.ok, ws }),
      stateFile: `${mkdtempSync(join(tmpdir(), 'temps-af-'))}/state.json`,
      now: () => NOW,
    })
    // Before Paseo was seen, the start fails and is recorded; it is retried later.
    expect((await af.tick())[0]).toMatchObject({ ok: false })
    api = paseo
    const later = createAutofix({
      service: h.service,
      readSettings: async () => ({ values: { instances: [], bindings: {}, ...settings } }),
      paseo: () => api,
      notify: async (run, ws) => void notes.push({ ok: run.ok, ws }),
      stateFile: `${mkdtempSync(join(tmpdir(), 'temps-af-'))}/state.json`,
      now: () => NOW,
    })
    const [run] = await later.tick()
    expect(run).toMatchObject({ ok: true, errors: [9] })
    const { options } = calls[0]!
    expect(options.source).toMatchObject({ kind: 'worktree', cwd: '/repo', action: 'branch-off', baseBranch: 'main' })
    expect(options.source.branchName).toMatch(/^temps-autofix\/typeerror-boom-/)
    expect(calls[1]!.options.labels).toMatchObject({ 'temps.autofix': 'true', 'temps.errors': '9' })
    expect(notes.at(-1)).toEqual({ ok: true, ws: 'ws1' })
    const view = await later.view('github.com/acme/shop')
    expect(view).toMatchObject({ startedToday: 1, handled: 1, ready: true, rule: { projectSlug: 'shop' } })
    expect(view.runs[0]!.title).toBe('Auto-fix: TypeError: boom')
    expect(await later.tick()).toEqual([])
  })
})
