// Seeds a local Temps dev server with what the plugins show, for live integration tests:
// an API key, a project with a preview environment on `feat/login`, two good deployments
// (so rollback has a target), one failed deployment (with real job logs), and runtime errors
// sent through Temps' Sentry-compatible ingest. Prints JSON for test/live.ts; the API key goes
// to a 0600 file, never stdout.
//
//   TEMPS_URL=http://127.0.0.1:8080 TEMPS_ADMIN_EMAIL=dev@temps.sh \
//   TEMPS_ADMIN_PASSWORD_FILE=~/.temps-dev/slot-0.admin-password bun scripts/live/seed.ts
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'

const base = (process.env.TEMPS_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '')
const email = process.env.TEMPS_ADMIN_EMAIL ?? 'dev@temps.sh'
const password = readFileSync(process.env.TEMPS_ADMIN_PASSWORD_FILE!, 'utf8').trim()
const keyFile = process.env.TEMPS_IT_KEY_FILE ?? '/tmp/temps-ade-it.api-key'
const SLUG = process.env.TEMPS_IT_PROJECT ?? 'ade-it-shop'
const BRANCH = 'feat/login'
const GOOD_IMAGE = 'traefik/whoami:v1.10'
const BAD_IMAGE = 'temps-ade-it/does-not-exist:0.0.0'

let cookie = ''
async function api<T>(method: string, path: string, body?: unknown, auth?: string): Promise<T> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(auth ? { authorization: `Bearer ${auth}` } : cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  })
  const setCookie = res.headers.getSetCookie?.() ?? []
  if (setCookie.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ')
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`)
  return (text ? JSON.parse(text) : undefined) as T
}

const log = (...a: unknown[]) => console.error('[seed]', ...a)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// 1. Session, then an API key the plugins use as their token.
await api('POST', '/auth/login', { email, password })
log('logged in as', email)
const key = await api<{ api_key: string; id: number }>('POST', '/api-keys', { name: `ade-plugins-it-${Date.now()}`, role_type: 'admin' })
writeFileSync(keyFile, key.api_key + '\n', { mode: 0o600 })
chmodSync(keyFile, 0o600)
const token = key.api_key
log('api key created; written to', keyFile)

// 2. Project (image-based) and a preview environment that tracks the branch.
type Project = { id: number; slug: string; main_branch: string }
let project: Project
try {
  project = await api<Project>('GET', `/projects/by-slug/${SLUG}`, undefined, token)
  log('reusing project', project.slug, project.id)
} catch {
  project = await api<Project>('POST', '/projects', {
    name: SLUG,
    expected_slug: SLUG,
    directory: '.',
    main_branch: 'main',
    preset: 'dockerfile',
    storage_service_ids: [],
    source_type: 'docker_image',
    exposed_port: 80,
  }, token)
  log('created project', project.slug, project.id)
}

type Env = { id: number; name: string; branch?: string | null; main_url: string }
let envs = await api<Env[]>('GET', `/projects/${project.id}/environments`, undefined, token)
let env = envs.find((e) => e.branch === BRANCH)
if (!env) {
  env = await api<Env>('POST', `/projects/${project.id}/environments`, { name: 'feat-login', branch: BRANCH, set_as_preview: true }, token)
  log('created environment', env.name, env.id)
}

// 3. Deployments: wait for each to settle so the plugin sees a stable history.
type Dep = { id: number; status: string }
async function deploy(image: string): Promise<Dep> {
  const started = await api<Dep>('POST', `/projects/${project.id}/environments/${env!.id}/deploy/image`, { image_ref: image }, token)
  const deadline = Date.now() + 180_000
  for (;;) {
    const d = await api<Dep>('GET', `/projects/${project.id}/deployments/${started.id}`, undefined, token)
    if (!['pending', 'queued', 'running', 'building', 'built'].includes(d.status)) return d
    if (Date.now() > deadline) throw new Error(`deployment ${started.id} still ${d.status} after 180s`)
    await sleep(2000)
  }
}
const first = await deploy(GOOD_IMAGE)
log('deployment', first.id, first.status)
const second = await deploy(GOOD_IMAGE)
log('deployment', second.id, second.status)
const failed = await deploy(BAD_IMAGE)
log('deployment', failed.id, failed.status)

// 4. Runtime errors through the Sentry-compatible ingest, tied to the environment by its DSN.
const dsnRes = await api<{ dsn: string } & Record<string, unknown>>('POST', `/projects/${project.id}/dsns/get-or-create`, { environment_id: env.id, base_url: base }, token)
const dsn = new URL(String(dsnRes.dsn))
const publicKey = dsn.username
const sentryProject = dsn.pathname.replace(/^\//, '')
async function sendError(type: string, value: string, fn: string, file: string, line: number) {
  const res = await fetch(`${base}/api/${sentryProject}/store/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${publicKey}, sentry_client=temps-ade-it/1.0`,
    },
    body: JSON.stringify({
      event_id: crypto.randomUUID().replace(/-/g, ''),
      timestamp: new Date().toISOString(),
      platform: 'node',
      level: 'error',
      environment: env!.name,
      exception: {
        values: [{ type, value, stacktrace: { frames: [
          { function: 'handler', filename: 'app/api/route.ts', lineno: 10, colno: 3, in_app: true },
          { function: fn, filename: file, lineno: line, colno: 17, in_app: true },
        ] } }],
      },
    }),
  })
  if (!res.ok) throw new Error(`sentry store -> ${res.status}: ${(await res.text()).slice(0, 300)}`)
}
for (let i = 0; i < 3; i++) await sendError('TypeError', "Cannot read properties of undefined (reading 'id')", 'getUser', 'lib/user.ts', 42)
await sendError('RangeError', 'Invalid time value', 'formatDate', 'lib/date.ts', 7)
log('sent 4 error events')

// Error grouping is asynchronous; wait until the groups are visible.
for (let i = 0; i < 30; i++) {
  const page = await api<{ data: unknown[] }>('GET', `/projects/${project.id}/error-groups?environment_id=${env.id}&page_size=20`, undefined, token)
  if (page.data.length >= 2) break
  await sleep(1000)
}

console.log(JSON.stringify({
  serverUrl: base,
  keyFile,
  projectSlug: project.slug,
  projectId: project.id,
  branch: BRANCH,
  environmentId: env.id,
  deployments: { first: first.id, second: second.id, failed: failed.id },
  statuses: { first: first.status, second: second.status, failed: failed.status },
}, null, 2))
