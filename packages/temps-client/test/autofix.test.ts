import { describe, expect, test } from 'bun:test'
import { AutoFixer, TempsService, emptyAutoFixState, memoryStore, type AutoFixRule, type AutoFixState, type AutoFixTask } from '../src'
import { deployment, fakeFetch, prodEnv, previewEnv, project } from './fixtures'

const NOW = Date.parse('2026-12-18T12:00:00Z')
const rule: AutoFixRule = { key: 'github.com/acme/shop', instanceId: 'a', projectSlug: 'shop', environment: 'production', minEvents: 3, maxPerDay: 2, since: NOW - 3_600_000 }

const group = (id: number, over: Record<string, unknown> = {}) => ({
  id, project_id: 7, title: `boom ${id}`, error_type: 'TypeError', status: 'unresolved', total_count: 5,
  first_seen: new Date(NOW - 60_000).toISOString(), last_seen: new Date(NOW).toISOString(), ...over,
})

function setup(groups: ReturnType<typeof group>[], launchImpl?: (task: AutoFixTask) => Promise<string>) {
  const api = fakeFetch({
    'GET /projects/by-slug/shop': () => project,
    'GET /projects/7/environments': () => [prodEnv, previewEnv],
    'GET /projects/7/deployments': () => ({ deployments: [deployment({ id: 100, environment_id: 1, status: 'completed', branch: 'main' })], total: 1, page: 1, per_page: 5 }),
    'GET /projects/7/error-groups': () => ({ data: groups, pagination: { page: 1, page_size: 50, total_count: groups.length, total_pages: 1 } }),
    'GET /projects/7/error-groups/1/events': () => ({ data: [{ id: 1, error_group_id: 1, timestamp: 't', created_at: 't', data: { stack: 'at pay (cart.ts:9)' } }], pagination: { page: 1, page_size: 1, total_count: 1, total_pages: 1 } }),
  })
  const store = memoryStore({ instances: [{ id: 'a', name: 'temps.test', serverUrl: 'https://temps.test', email: null, minted: false }], tokens: { a: 'tk' } })
  const service = new TempsService({ store, gitRemote: async () => null, fetch: api.fetch, now: () => NOW })
  let state: AutoFixState = emptyAutoFixState()
  const launched: AutoFixTask[] = []
  let now = NOW
  const fixer = new AutoFixer({
    service,
    load: async () => structuredClone(state),
    save: async (s) => void (state = s),
    launch: async (_r, task) => (launchImpl ? launchImpl(task) : (launched.push(task), "a new worktree")),
    now: () => now,
  })
  return { fixer, api, launched, state: () => state, advance: (ms: number) => (now += ms) }
}

describe('auto-fix', () => {
  test('new errors on production start one agent off the main branch, with their stack traces', async () => {
    const { fixer, api, launched } = setup([group(1), group(2)])
    const runs = await fixer.tick([rule])
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ ok: true, errors: [1, 2], message: 'a new worktree' })
    expect(launched[0]).toMatchObject({ baseBranch: 'main', project: 'shop', title: 'Auto-fix 2 new Temps errors' })
    expect(launched[0]!.prompt).toContain('Temps auto-fix started you because 2 new errors appeared on the Production environment')
    expect(launched[0]!.prompt).toContain('at pay (cart.ts:9)')
    const call = api.calls.find((c) => c.url.includes('/error-groups?'))!
    expect(new URL(call.url).searchParams.get('environment_id')).toBe('1')
  })

  test('the same errors never start a second agent', async () => {
    const { fixer, launched } = setup([group(1)])
    await fixer.tick([rule])
    expect(await fixer.tick([rule])).toEqual([])
    expect(launched).toHaveLength(1)
  })

  test('old backlog, rare errors and preview-only rules are left alone', async () => {
    const { fixer, launched } = setup([group(1, { first_seen: new Date(NOW - 7_200_000).toISOString() }), group(2, { total_count: 2 })])
    expect(await fixer.tick([rule])).toEqual([])
    expect(launched).toHaveLength(0)
  })

  test('the daily cap holds', async () => {
    let n = 10
    const groups = [group(1)]
    const { fixer, launched } = setup(groups)
    for (let i = 0; i < 4; i++) {
      groups.unshift(group(n++))
      await fixer.tick([rule])
    }
    expect(launched).toHaveLength(2)
    expect((await fixer.summary(rule.key)).startedToday).toBe(2)
  })

  test('a failed start is recorded, not marked handled, and retried after a pause', async () => {
    let fail = true
    const { fixer, advance } = setup([group(1)], async () => {
      if (fail) throw new Error('no provider')
      return 'a new worktree'
    })
    expect((await fixer.tick([rule]))[0]).toMatchObject({ ok: false, message: 'Could not start an agent: no provider' })
    fail = false
    expect(await fixer.tick([rule])).toEqual([])
    advance(16 * 60_000)
    expect((await fixer.tick([rule]))[0]).toMatchObject({ ok: true, errors: [1] })
  })
})
