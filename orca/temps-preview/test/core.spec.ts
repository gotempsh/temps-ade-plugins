import { describe, expect, test } from 'bun:test'
import { TempsCore, asPaste, pickAgent, type AgentInfo, type CoreHost } from '../src/core'
import { deployment, fakeFetch, previewEnv, project } from '../../../packages/temps-client/test/fixtures'

interface FakeState {
  settings: Record<string, unknown>
  token: string | null
  ctx: Awaited<ReturnType<CoreHost['readContext']>>
  remote: string | null
  agents: AgentInfo[]
  sent: { terminalId: string; text: string }[]
}

function setup(over: Partial<FakeState> = {}, routes: Parameters<typeof fakeFetch>[0] = {}) {
  const st: FakeState = {
    settings: { serverUrl: 'https://temps.test', projectSlug: '' },
    token: 'tk_secret',
    ctx: { workspaceId: 'ws1', branch: 'feat/login', terminals: [{ id: 't1' }] },
    remote: 'git@github.com:acme/shop.git',
    agents: [{ terminalId: 't1', state: 'waiting', title: 'Claude' }],
    sent: [],
    ...over,
  }
  const api = fakeFetch(routes)
  const host: CoreHost = {
    settings: async () => st.settings,
    getToken: async () => st.token,
    setToken: async (t) => void (st.token = t),
    deleteToken: async () => void (st.token = null),
    readContext: async () => st.ctx,
    workspacePath: async (id) => (id === 'ws1' ? '/repo' : null),
    gitRemote: async () => st.remote,
    listAgents: async () => st.agents,
    sendText: async (terminalId, text) => {
      st.sent.push({ terminalId, text })
      return true
    },
    fetch: api.fetch,
    now: () => 1000,
  }
  return { core: new TempsCore(host), st, api }
}

const base = {
  'GET /projects/by-slug/shop': () => project,
  'GET /projects/7/environments': () => [previewEnv],
}
const deploys = (...d: ReturnType<typeof deployment>[]) => ({
  'GET /projects/7/deployments': () => ({ deployments: d, total: d.length, page: 1, per_page: 10 }),
})

describe('configuration problems', () => {
  test('missing server URL', async () => {
    const { core } = setup({ settings: {} })
    const s = await core.status()
    expect(s.configured).toBe(false)
    expect(s.problem).toContain('server URL')
  })

  test('missing token asks for one', async () => {
    const { core } = setup({ token: null })
    expect((await core.status()).problem).toContain('token')
  })

  test('no focused workspace', async () => {
    const { core } = setup({ ctx: null })
    expect((await core.status()).problem).toContain('Open a workspace')
  })

  test('no remote and no slug setting', async () => {
    const { core } = setup({ remote: null })
    expect((await core.status()).problem).toContain('Project slug')
  })

  test('bad token is reported as such, not as a crash', async () => {
    const { core } = setup({}, { 'GET /projects/by-slug/shop': () => new Response('nope', { status: 401 }) })
    const s = await core.status()
    expect(s.configured).toBe(true)
    expect(s.problem).toBe('Temps rejected the API token. Replace it.')
  })

  test('unknown project slug', async () => {
    const { core } = setup({}, { 'GET /projects/by-slug/shop': () => new Response('{}', { status: 404 }) })
    expect((await core.status()).problem).toContain('No Temps project "shop"')
  })

  test('slug setting wins over the git remote', async () => {
    const { core, api } = setup({ settings: { serverUrl: 'https://temps.test', projectSlug: 'other' } }, {
      'GET /projects/by-slug/other': () => project,
      'GET /projects/7/environments': () => [],
    })
    const s = await core.status()
    expect(s.projectSlug).toBe('other')
    expect(api.calls[0]!.url).toContain('/by-slug/other')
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

  test('deploy without a token is a readable error', async () => {
    const { core } = setup({ token: null })
    await expect(core.deploy()).rejects.toThrow('Add a Temps API token')
  })

  test('saveToken trims and rejects empty', async () => {
    const { core, st } = setup({ token: null })
    await core.saveToken('  tk_new  ')
    expect(st.token).toBe('tk_new')
    await expect(core.saveToken('   ')).rejects.toThrow('empty')
    await core.clearToken()
    expect(st.token).toBeNull()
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
