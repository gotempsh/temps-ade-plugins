import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createHandlers } from '../server/handlers'
import { errorItem, instancesView, loginState, statusView, tempsSettings, type TempsSettingsValues } from '../shared/contracts'
import { deployment, fakeFetch, previewEnv, project } from '../../../packages/temps-client/test/fixtures'

const root = join(import.meta.dir, '..')

function handlers(settings: Partial<TempsSettingsValues> | null, routes: Parameters<typeof fakeFetch>[0] = {}) {
  const api = fakeFetch(routes)
  const h = createHandlers({
    readSettings: async () => (settings ? { values: { instances: [], bindings: {}, ...settings }, revision: 'r1' } : null),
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
    expect(tempsSettings.schema.parse({})).toEqual({ instances: [], bindings: {} })
    expect(tempsSettings.scope).toBe('host')
  })

  test('version 1 (one server and token) migrates to a first instance', async () => {
    const v2 = await tempsSettings.migrate!({ serverUrl: 'https://temps.test', projectSlug: '', token: 'tk_old' }, 1)
    expect(tempsSettings.schema.parse(v2)).toEqual({
      instances: [{ id: 'default', name: 'temps.test', serverUrl: 'https://temps.test', email: null, minted: false, token: 'tk_old' }],
      bindings: {},
    })
    expect(await tempsSettings.migrate!({ serverUrl: '', token: '' }, 1)).toEqual({ instances: [], bindings: {} })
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
