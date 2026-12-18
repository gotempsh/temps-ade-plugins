import { describe, expect, test } from 'bun:test'
import { TempsCore, asPaste, pickAgent, type AgentInfo, type CoreHost } from '../src/core'
import { findWorkspace, pathFromWorkspaceId } from '../src/worker'
import { ownerRepo, toMillis } from '../src/temps-client/service'
import { memoryStore, type ProjectBinding, type TempsInstance } from '../src/temps-client/index'
import { deployment, fakeFetch, previewEnv, project } from '../../../packages/temps-client/test/fixtures'

const prod: TempsInstance = { id: 'a', name: 'temps.test', serverUrl: 'https://temps.test', email: null, minted: false }

interface FakeState {
  instances: TempsInstance[]
  tokens: Record<string, string>
  bindings: Record<string, ProjectBinding>
  ctx: Awaited<ReturnType<CoreHost['readContext']>>
  remote: string | null
  agents: AgentInfo[]
  sent: { terminalId: string; text: string }[]
}

function setup(over: Partial<FakeState> = {}, routes: Parameters<typeof fakeFetch>[0] = {}, fetchImpl?: typeof fetch) {
  const st: FakeState = {
    instances: [prod],
    tokens: { a: 'tk_secret' },
    bindings: {},
    ctx: { workspaceId: 'ws1', branch: 'feat/login', terminals: [{ id: 't1' }] },
    remote: 'git@github.com:acme/shop.git',
    agents: [{ terminalId: 't1', state: 'waiting', title: 'Claude' }],
    sent: [],
    ...over,
  }
  const api = fakeFetch(routes)
  const store = memoryStore({ instances: st.instances, tokens: st.tokens, bindings: st.bindings })
  const host: CoreHost = {
    store,
    clientName: 'Orca on test',
    readContext: async () => st.ctx,
    workspacePath: async (w) => (w.workspaceId === 'ws1' ? '/repo' : null),
    gitRemote: async () => st.remote,
    listAgents: async () => st.agents,
    sendText: async (terminalId, text) => {
      st.sent.push({ terminalId, text })
      return true
    },
    fetch: fetchImpl ?? api.fetch,
    now: () => 1000,
  }
  return { core: new TempsCore(host), st, api, store, host }
}

const base = {
  'GET /projects/by-slug/shop': () => project,
  'GET /projects/7/environments': () => [previewEnv],
}
const deploys = (...d: ReturnType<typeof deployment>[]) => ({
  'GET /projects/7/deployments': () => ({ deployments: d, total: d.length, page: 1, per_page: 10 }),
})

describe('setup problems', () => {
  test('no instance yet asks to connect one', async () => {
    const { core } = setup({ instances: [], tokens: {} })
    expect(await core.status()).toMatchObject({ configured: false, setup: 'server' })
  })

  test('an instance without a token asks to sign in to it again', async () => {
    const { core } = setup({ tokens: {} })
    expect(await core.status()).toMatchObject({ setup: 'token', problem: 'Sign in to temps.test again.', instanceName: 'temps.test' })
  })

  test('no focused workspace', async () => {
    const { core } = setup({ ctx: null })
    expect(await core.status()).toMatchObject({ setup: 'workspace' })
  })

  test('no remote and no chosen project asks which project it is', async () => {
    const { core } = setup({ remote: null })
    expect(await core.status()).toMatchObject({ setup: 'project' })
  })

  test('bad token is reported as such, not as a crash', async () => {
    const { core } = setup({}, { 'GET /projects/by-slug/shop': () => new Response('nope', { status: 401 }) })
    const s = await core.status()
    expect(s.configured).toBe(true)
    expect(s).toMatchObject({ setup: 'token', problem: 'temps.test rejected the API token. Sign in again.' })
  })

  test('unknown project slug', async () => {
    const { core } = setup({}, { 'GET /projects/by-slug/shop': () => new Response('{}', { status: 404 }) })
    expect(await core.status()).toMatchObject({ setup: 'project', problem: 'temps.test has no project "shop". Choose the project for this repository.' })
  })

  test('a chosen project wins over the git remote', async () => {
    const { core, api } = setup({ bindings: { 'github.com/acme/shop': { instanceId: 'a', projectSlug: 'other' } } }, {
      'GET /projects/by-slug/other': () => project,
      'GET /projects/7/environments': () => [],
    })
    const s = await core.status()
    expect(s.projectSlug).toBe('other')
    expect(api.calls[0]!.url).toContain('/by-slug/other')
  })
})

describe('several instances', () => {
  const staging: TempsInstance = { id: 'b', name: 'Staging', serverUrl: 'https://staging.test', email: null, minted: false }
  /** Only staging has the project; each instance accepts only its own token. */
  function twoServers(): { fetch: typeof fetch; calls: string[] } {
    const calls: string[] = []
    const fn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get('authorization')
      calls.push(`${url.host} ${url.pathname}`)
      const own = url.host === 'staging.test' ? 'Bearer tk_b' : 'Bearer tk_a'
      if (auth !== own) return new Response('unauthorized', { status: 401 })
      const p = url.pathname.replace(/^\/api/, '')
      if (url.host === 'staging.test' && p === '/projects/by-slug/shop') return Response.json(project)
      if (url.host === 'staging.test' && p === '/projects/7/environments') return Response.json([previewEnv])
      if (url.host === 'staging.test' && p === '/projects/7/deployments') {
        return Response.json({ deployments: [deployment({ status: 'completed' })], total: 1, page: 1, per_page: 10 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    return { fetch: fn, calls }
  }

  test('the instance that has the project is found and remembered for the repository', async () => {
    const net = twoServers()
    const { core, store } = setup({ instances: [prod, staging], tokens: { a: 'tk_a', b: 'tk_b' } }, {}, net.fetch)
    const s = await core.status()
    expect(s).toMatchObject({ phase: 'ready', instanceId: 'b', instanceName: 'Staging' })
    expect(store.bound.get('github.com/acme/shop')).toEqual({ instanceId: 'b', projectSlug: null })

    net.calls.length = 0
    await core.status()
    expect(net.calls.some((c) => c.startsWith('temps.test'))).toBe(false)
  })

  test('when no instance has the project, the person is asked to choose', async () => {
    const net = twoServers()
    const { core } = setup({ instances: [prod, staging], tokens: { a: 'tk_a', b: 'tk_b' }, remote: 'git@github.com:acme/blog.git' }, {}, net.fetch)
    expect(await core.status()).toMatchObject({ setup: 'project', problem: expect.stringContaining('"blog"') })
  })

  test('binding checks the project on that instance before saving it', async () => {
    const net = twoServers()
    const { core, store } = setup({ instances: [prod, staging], tokens: { a: 'tk_a', b: 'tk_b' } }, {}, net.fetch)
    await expect(core.bind({ instanceId: 'a', projectSlug: 'shop' })).rejects.toThrow('temps.test has no project "shop"')
    expect(store.bound.size).toBe(0)
    expect(await core.bind({ instanceId: 'b', projectSlug: '' })).toBe('This repository now uses Shop on Staging.')
    expect(store.bound.get('github.com/acme/shop')).toEqual({ instanceId: 'b', projectSlug: null })
  })

  test('removing an instance drops its token and the repositories bound to it', async () => {
    const { core, store } = setup({
      instances: [prod, staging],
      tokens: { a: 'tk_a', b: 'tk_b' },
      bindings: { 'github.com/acme/shop': { instanceId: 'b', projectSlug: null } },
    })
    await core.removeInstance('b')
    expect((await store.list()).map((i) => i.id)).toEqual(['a'])
    expect(store.tokens.has('b')).toBe(false)
    expect(store.bound.size).toBe(0)
  })

  test('instances view never includes tokens', async () => {
    const { core } = setup({ instances: [prod, staging], tokens: { a: 'tk_a' } })
    const v = await core.instances()
    expect(v.instances.map((i) => [i.id, i.signedIn])).toEqual([['a', true], ['b', false]])
    expect(v).toMatchObject({ repo: 'github.com/acme/shop', detectedSlug: 'shop' })
    expect(JSON.stringify(v)).not.toContain('tk_')
  })
})

describe('matching the git repository', () => {
  const storefront = { ...project, slug: 'storefront', name: 'Storefront', repo_owner: 'Acme', repo_name: 'shop' }
  const other = { ...project, id: 8, slug: 'blog', name: 'Blog', repo_owner: 'acme', repo_name: 'blog' }

  test('one project deploys the repository: linked at once, even when its slug differs from the repo name', async () => {
    const { core, store } = setup({}, {
      'GET /projects': () => ({ projects: [other, storefront], total: 2, page: 1, per_page: 100 }),
      'GET /projects/by-slug/storefront': () => storefront,
      'GET /projects/7/environments': () => [previewEnv],
      ...deploys(deployment({ status: 'completed' })),
    })
    const s = await core.status()
    expect(s).toMatchObject({ setup: null, problem: null, projectSlug: 'storefront' })
    expect(store.bound.get('github.com/acme/shop')).toEqual({ instanceId: 'a', projectSlug: 'storefront' })
  })

  test('several projects deploy it (a monorepo): the person chooses among them', async () => {
    const api2 = { ...storefront, id: 9, slug: 'shop-api', name: 'Shop API', git_url: 'https://github.com/acme/shop.git', repo_owner: null, repo_name: null }
    const { core } = setup({}, { 'GET /projects': () => ({ projects: [storefront, api2, other], total: 3, page: 1, per_page: 100 }) })
    expect(await core.status()).toMatchObject({ setup: 'project', problem: '2 Temps projects deploy acme/shop. Choose the one for this workspace.' })
    const view = await core.instances()
    expect(view.matches.map((m) => m.project.slug)).toEqual(['storefront', 'shop-api'])
  })

  test('no git branch: no project lookups, no deploy', async () => {
    const { core, api } = setup({ ctx: { workspaceId: 'ws1', branch: '', terminals: [] } })
    expect(await core.status()).toMatchObject({ setup: 'workspace' })
    expect(await core.createEnvironment().then(() => null, (e) => e.message)).toContain('Could not tell which git branch')
    expect(api.calls.filter((c) => c.method === 'POST')).toEqual([])
  })
})

describe('no checkout found', () => {
  test('the workspace still gets a picker, and the choice is kept under the workspace', async () => {
    const { core, store } = setup({ ctx: { workspaceId: 'ws9', branch: 'main', terminals: [] } }, base)
    expect(await core.status()).toMatchObject({ setup: 'project' })
    const view = await core.instances()
    expect(view).toMatchObject({ repo: 'workspace:ws9', checkout: null, remote: null })
    expect(await core.bind({ instanceId: 'a', projectSlug: 'shop' })).toContain('Shop')
    expect(store.bound.get('workspace:ws9')).toEqual({ instanceId: 'a', projectSlug: 'shop' })
    expect((await core.status()).setup).not.toBe('project')
  })

  test('projects come a page at a time, searched by Temps, with preset, repo and last deploy', async () => {
    const asked: string[] = []
    const { core } = setup({}, {
      'GET /projects': (url: URL) => {
        asked.push(url.search)
        return {
          projects: [{ ...project, preset: 'Next.js', repo_owner: 'acme', repo_name: 'shop', last_deployment: 1700000000000 }],
          total: 9, page: 2, per_page: 8,
        }
      },
    })
    const page = await core.projects('a', { page: 2, search: ' sh ' })
    expect(asked).toEqual(['?page=2&per_page=8&search=sh'])
    expect(page).toEqual({
      instanceId: 'a', search: 'sh', page: 2, perPage: 8, total: 9,
      projects: [{ slug: project.slug, name: project.name, preset: 'nextjs', repo: 'acme/shop', lastDeployedAt: 1700000000000 }],
    })
  })
})

describe('status', () => {
  test('ready preview with a previous good deployment to roll back to', async () => {
    const { core, api } = setup({}, {
      ...base,
      ...deploys(
        deployment({ id: 300, status: 'completed', commit_message: 'Fix login\n\nbody' }),
        deployment({ id: 299, status: 'failed' }),
        deployment({ id: 298, status: 'deployed' }),
      ),
    })
    const s = await core.status()
    expect(s).toMatchObject({
      configured: true,
      problem: null,
      branch: 'feat/login',
      projectSlug: 'shop',
      phase: 'ready',
      label: 'Ready',
      url: previewEnv.main_url,
      commit: 'abcdef1',
      commitMessage: 'Fix login',
      previousDeploymentId: 298,
      agentCount: 1,
      checkedAt: 1000,
    })
    // The token goes to Temps, and only there.
    expect(api.calls.every((c) => c.auth === 'Bearer tk_secret' && c.url.startsWith('https://temps.test/api/'))).toBe(true)
    expect(JSON.stringify(s)).not.toContain('tk_secret')
  })
})

describe('actions', () => {
  test('deploy triggers the branch on its environment', async () => {
    const { core, api } = setup({}, {
      ...base,
      ...deploys(deployment({ status: 'completed' })),
      'POST /projects/7/trigger-pipeline': () => ({ message: 'Pipeline triggered', project_id: 7, environment_id: 2 }),
    })
    expect(await core.deploy()).toBe('Pipeline triggered')
    expect(api.calls.at(-1)!.body).toEqual({ branch: 'feat/login', environment_id: 2, commit: null })
  })

  test('with no environment for the branch, deploy explains instead of sending Temps an empty request', async () => {
    const noPreviews = { ...project, enable_preview_environments: false }
    const { core, api } = setup({}, { 'GET /projects/by-slug/shop': () => noPreviews, 'GET /projects/7/environments': () => [] })
    const s = await core.status()
    expect(s).toMatchObject({ hasEnvironment: false, previewsEnabled: false, previewSettingsUrl: 'https://temps.test/projects/shop/settings/delivery?section=previews' })
    expect(await core.deploy().then(() => null, (e) => e.message)).toBe(
      'No environment tracks feat/login, and preview environments are off for Shop. Turn them on, or create an environment for this branch.',
    )
    expect(api.calls.some((c) => c.method === 'POST')).toBe(false)
  })

  test('create environment names it after the branch and deploys it', async () => {
    const { core, api } = setup({}, {
      'GET /projects/by-slug/shop': () => project,
      'GET /projects/7/environments': () => [],
      'POST /projects/7/environments': (_u, body) => ({ ...previewEnv, id: 9, name: (body as { name: string }).name, is_preview: false }),
      'POST /projects/7/trigger-pipeline': () => ({ message: 'ok', project_id: 7, environment_id: 9 }),
    })
    expect(await core.createEnvironment()).toBe('Created the feat-login environment for feat/login and started its first deploy.')
    const posts = api.calls.filter((c) => c.method === 'POST')
    expect(posts.map((c) => c.body)).toEqual([{ name: 'feat-login', branch: 'feat/login' }, { branch: 'feat/login', environment_id: 9, commit: null }])
  })

  test('Temps problem details are shown as sentences, not JSON', async () => {
    const { core } = setup({}, {
      ...base,
      ...deploys(deployment({ status: 'completed' })),
      'POST /projects/7/trigger-pipeline': () =>
        new Response(JSON.stringify({ detail: 'Environment is protected', instance: '/error/bad-request' }), { status: 400 }),
    })
    expect(await core.deploy().then(() => null, (e) => e.message)).toBe('temps.test: Environment is protected.')
  })

  test('deploy without a token is a readable error', async () => {
    const { core } = setup({ tokens: {} })
    await expect(core.deploy()).rejects.toThrow('Sign in to temps.test again.')
  })

  test('addInstance checks the token and rejects an empty one', async () => {
    const { core, store } = setup({ instances: [], tokens: {} }, { 'GET /projects': () => ({ projects: [] }) })
    await expect(core.addInstance({ serverUrl: 'https://temps.test', token: '  ' })).rejects.toThrow('Paste an API token')
    expect(await core.addInstance({ serverUrl: 'https://temps.test/api/', token: ' tk_new ' })).toBe('Connected to temps.test.')
    const [i] = await store.list()
    expect(i).toMatchObject({ serverUrl: 'https://temps.test', name: 'temps.test', minted: false })
    expect(store.tokens.get(i!.id)).toBe('tk_new')
  })

  test('send error pastes a formatted message into the idle agent without pressing Enter', async () => {
    const { core, st } = setup(
      { agents: [{ terminalId: 'busy', state: 'working', title: 'Codex' }, { terminalId: 't9', state: 'done', title: 'Claude' }] },
      {
        ...base,
        ...deploys(deployment({ status: 'completed' })),
        'GET /projects/7/error-groups': () => ({
          data: [{ id: 5, project_id: 7, title: 'boom', error_type: 'TypeError', status: 'unresolved', total_count: 3, first_seen: 'a', last_seen: 'b' }],
          pagination: { page: 1, page_size: 50, total_count: 1, total_pages: 1 },
        }),
        'GET /projects/7/error-groups/5/events': () => ({
          data: [{ id: 1, error_group_id: 5, timestamp: 't', created_at: 't', data: { stack: 'at x (a.ts:1)' } }],
          pagination: { page: 1, page_size: 1, total_count: 1, total_pages: 1 },
        }),
      },
    )
    const msg = await core.sendError(5)
    expect(msg).toContain('Sent to Claude')
    expect(st.sent).toHaveLength(1)
    expect(st.sent[0]!.terminalId).toBe('t9')
    const text = st.sent[0]!.text
    expect(text.startsWith('\x1b[200~') && text.endsWith('\x1b[201~')).toBe(true)
    expect(text).toContain('TypeError: boom')
    expect(text).toContain('at x (a.ts:1)')
  })

  test('send fails clearly when no agent is running', async () => {
    const { core } = setup({ agents: [] }, { ...base, ...deploys(deployment({ status: 'failed' })) })
    await expect(core.sendBuildFailure()).rejects.toThrow('No agent is running')
  })

  test('send build failure refuses when the build did not fail', async () => {
    const { core } = setup({}, { ...base, ...deploys(deployment({ status: 'completed' })) })
    await expect(core.sendBuildFailure()).rejects.toThrow('has not failed')
  })

  test('errors list maps fields', async () => {
    const { core } = setup({}, {
      ...base,
      ...deploys(deployment({ status: 'completed' })),
      'GET /projects/7/error-groups': () => ({
        data: [{ id: 5, project_id: 7, title: 'boom', error_type: 'TypeError', status: 'unresolved', total_count: 3, first_seen: 'a', last_seen: '2026-12-17T10:00:00Z' }],
        pagination: { page: 1, page_size: 15, total_count: 1, total_pages: 1 },
      }),
    })
    expect(await core.errors()).toEqual([{ id: 5, title: 'TypeError: boom', errorType: 'TypeError', count: 3, lastSeen: '2026-12-17T10:00:00Z' }])
  })
})

describe('helpers', () => {
  test('the checkout folder is read from Orca workspace ids', () => {
    expect(pathFromWorkspaceId('e297af97::/Users/me/orca/workspaces/temps/temps-sandbox')).toBe('/Users/me/orca/workspaces/temps/temps-sandbox')
    expect(pathFromWorkspaceId('b4e284b4::/Users/me::workspace:4db4526d')).toBe('/Users/me')
    expect(pathFromWorkspaceId('ws1')).toBeNull()
    expect(pathFromWorkspaceId(undefined)).toBeNull()
  })

  test('owner/repo from every remote form', () => {
    expect(ownerRepo('git@github.com:Acme/Shop.git')).toBe('acme/shop')
    expect(ownerRepo('https://github.com/acme/shop')).toBe('acme/shop')
    expect(ownerRepo('ssh://git@gitlab.example.com:2222/group/sub/shop.git')).toBe('sub/shop')
    expect(ownerRepo('/local/path')).toBeNull()
  })

  test('pickAgent prefers idle agents and skips ones without a terminal', () => {
    expect(pickAgent([{ terminalId: null, state: 'waiting', title: 'x' }, { terminalId: 'a', state: 'working', title: 'y' }])?.terminalId).toBe('a')
    expect(pickAgent([])).toBeNull()
  })
  test('asPaste wraps in bracketed paste', () => {
    expect(asPaste('a\nb')).toBe('\x1b[200~a\nb\x1b[201~')
  })
})

describe('vendored client', () => {
  test('src/temps-client matches packages/temps-client (run `bun run sync-client`)', () => {
    const { readdirSync, readFileSync } = require('node:fs') as typeof import('node:fs')
    const { join } = require('node:path') as typeof import('node:path')
    const src = join(import.meta.dir, '../../../packages/temps-client/src')
    for (const f of readdirSync(src)) {
      expect(readFileSync(join(import.meta.dir, '../src/temps-client', f), 'utf8')).toBe(readFileSync(join(src, f), 'utf8'))
    }
  })
})

describe('toMillis', () => {
  test('accepts every timestamp shape a Temps server sends', () => {
    expect(toMillis(1_765_000_000_000)).toBe(1_765_000_000_000)
    expect(toMillis(1_765_000_000)).toBe(1_765_000_000_000)
    expect(toMillis('1765000000000')).toBe(1_765_000_000_000)
    expect(toMillis('2026-12-17T10:00:00Z')).toBe(Date.parse('2026-12-17T10:00:00Z'))
    expect(toMillis('2026-12-17 10:00:00.123+00')).not.toBeNull()
    for (const v of [null, undefined, '', 'never', 0]) expect(toMillis(v)).toBeNull()
  })
})

describe('findWorkspace', () => {
  const ws = (id: string, name: string, path: string, state = 'inactive') => ({ id, kind: 'worktree', name, path, branch: 'main', hostId: 'local', status: { state, unread: false, terminalCount: 1, lastActivityAt: null } })
  const fake = (workspaces: unknown[]) => {
    const logs: string[] = []
    return { orca: { host: { call: async () => ({ workspaces, truncated: false }) }, log: (m: string) => logs.push(m) } as never, logs }
  }

  test('a shared name is settled by the workspace Orca shows as active', async () => {
    const { orca } = fake([ws('a', 'main', '/r1'), ws('b', 'main', '/r2', 'active')])
    expect(await findWorkspace(orca, { workspaceId: 'opaque-1', branch: '', displayName: 'main', terminals: [] })).toMatchObject({ path: '/r2', branch: 'main', id: 'b' })
  })

  test('with no match it logs what Orca listed, once', async () => {
    const { orca, logs } = fake([ws('a', 'main', '/r1'), ws('b', 'main', '/r2')])
    expect(await findWorkspace(orca, { workspaceId: 'opaque-2', branch: '', displayName: 'main', terminals: [] })).toBeNull()
    await findWorkspace(orca, { workspaceId: 'opaque-2', branch: '', displayName: 'main', terminals: [] })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('2 with that name')
  })
})

describe('quick actions start agents', () => {
  const errorRoutes = {
    ...base,
    ...deploys(deployment({ status: 'completed' })),
    'GET /projects/7/error-groups': () => ({
      data: [{ id: 5, project_id: 7, title: 'boom', error_type: 'TypeError', status: 'unresolved', total_count: 3, first_seen: 'a', last_seen: 'b' }],
      pagination: { page: 1, page_size: 100, total_count: 1, total_pages: 1 },
    }),
    'GET /projects/7/error-groups/5/events': () => ({ data: [], pagination: { page: 1, page_size: 1, total_count: 0, total_pages: 0 } }),
  }

  test('a new agent of the kind already used here starts in a new worktree off the branch', async () => {
    const { core, host } = setup({ agents: [{ terminalId: 't1', state: 'waiting', title: 'Codex', agent: 'codex' }] }, errorRoutes)
    const launched: unknown[] = []
    host.launchAgent = async (r) => (launched.push(r), 'a new worktree (x)')
    const msg = await core.startTask('errors', 'project', true)
    expect(msg).toBe('Started codex in a new worktree (x) to fix the open errors.')
    expect(launched[0]).toMatchObject({ agent: 'codex', worktree: { baseBranch: 'feat/login' } })
    const r = launched[0] as { prompt: string; worktree: { name: string } }
    expect(r.worktree.name).toMatch(/^temps-fix-typeerror-boom-/)
    expect(r.prompt).toContain('TypeError: boom')
    expect(r.prompt).not.toContain('temps_')
  })

  test('when Orca cannot start one, the task goes to the running agent', async () => {
    const { core, host, st } = setup({}, errorRoutes)
    host.launchAgent = async () => {
      throw new Error('capability_denied')
    }
    expect(await core.startTask('errors', 'branch', false)).toContain('Sent to Claude')
    expect(st.sent[0]!.text).toContain('TypeError: boom')
  })

  test('with neither, it says what to do', async () => {
    const { core, host } = setup({ agents: [] }, errorRoutes)
    host.launchAgent = async () => {
      throw new Error('unknown_method')
    }
    await expect(core.startTask('errors', 'branch', true)).rejects.toThrow('Orca could not start an agent: unknown_method')
  })
})

describe('auto-fix', () => {
  const NOW = 1_765_000_000_000
  const routes = {
    ...base,
    'GET /projects': () => ({ projects: [{ ...project, repo_owner: 'acme', repo_name: 'shop' }], total: 1, page: 1, per_page: 100 }),
    ...deploys(deployment({ status: 'completed' })),
    'GET /projects/7/error-groups': () => ({
      data: [{ id: 5, project_id: 7, title: 'boom', error_type: 'TypeError', status: 'unresolved', total_count: 4, first_seen: new Date(NOW + 1000).toISOString(), last_seen: 'b' }],
      pagination: { page: 1, page_size: 50, total_count: 1, total_pages: 1 },
    }),
    'GET /projects/7/error-groups/5/events': () => ({ data: [], pagination: { page: 1, page_size: 1, total_count: 0, total_pages: 0 } }),
  }

  function withAutofix() {
    const env = setup({ agents: [{ terminalId: 't1', state: 'waiting', title: 'Codex', agent: 'codex' }] }, {
      ...routes,
      'GET /projects/7/environments': () => [{ ...previewEnv, id: 1, is_preview: false, branch: 'main', slug: 'production', name: 'Production' }, previewEnv],
    })
    let rules: Record<string, unknown> = {}
    let state: unknown = {}
    const started: unknown[] = []
    const notes: string[] = []
    let now = NOW
    env.host.now = () => now
    env.host.findTarget = async () => ({ projectId: 'p1', hostId: 'local', workspaceId: 'ws1' })
    env.host.startInProject = async (target, task) => (started.push({ target, task }), `a new worktree (${task.name})`)
    env.host.notify = async (title, body) => void notes.push(`${title}: ${body}`)
    env.host.autofix = {
      rules: async () => structuredClone(rules) as never,
      saveRules: async (r) => void (rules = r),
      load: async () => structuredClone(state) as never,
      save: async (s) => void (state = s),
    }
    return { ...env, started, notes, rules: () => rules, advance: (ms: number) => (now += ms) }
  }

  test('turning it on remembers the project, the agent kind and the moment; new errors then start an agent', async () => {
    const { core, started, notes, rules } = withAutofix()
    expect(await core.setAutofix({ enabled: true })).toContain('Auto-fix is on')
    expect(rules()['github.com/acme/shop']).toMatchObject({ projectSlug: 'shop', projectId: 'p1', agent: 'codex', since: NOW, minEvents: 3, environment: 'production' })
    const [run] = await core.autofixTick()
    expect(run).toMatchObject({ ok: true, errors: [5] })
    expect(started[0]).toMatchObject({ target: { projectId: 'p1', agent: 'codex' }, task: { baseBranch: 'main' } })
    expect((started[0] as { task: { prompt: string } }).task.prompt).not.toContain('temps_')
    expect(notes[0]).toContain('Temps auto-fix: shop')
    const view = await core.autofix()
    expect(view).toMatchObject({ repo: 'github.com/acme/shop', startedToday: 1, canStart: true })
    expect(await core.autofixTick()).toEqual([])
  })

  test('limits change in place, and turning it off stops it', async () => {
    const { core, rules } = withAutofix()
    await core.setAutofix({ enabled: true })
    await core.setAutofix({ enabled: true, minEvents: 10, environment: 'all' })
    expect(rules()['github.com/acme/shop']).toMatchObject({ minEvents: 10, environment: 'all', since: NOW })
    expect(await core.autofixTick()).toEqual([])
    expect(await core.setAutofix({ enabled: false })).toBe('Auto-fix is off.')
    expect(rules()).toEqual({})
  })
})
