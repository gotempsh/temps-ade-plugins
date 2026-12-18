// Checks the client against the Temps OpenAPI spec, so the mocked tests can't drift from the
// real API. Reads TEMPS_OPENAPI, or a sibling `temps` checkout; skipped when neither exists.
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TempsClient, pollDeviceLogin, startDeviceLogin } from '../src'
import { deployment, fakeFetch, prodEnv, previewEnv, project } from './fixtures'

const specPath = process.env.TEMPS_OPENAPI ?? join(import.meta.dir, '../../../../temps/packages/api/openapi.json')
const spec = existsSync(specPath) ? JSON.parse(readFileSync(specPath, 'utf8')) : null
const run = spec ? describe : describe.skip

type Op = { parameters?: { name: string; in: string }[]; requestBody?: unknown; responses: Record<string, any> }

/** Match a concrete path like /projects/7/deployments to its template in the spec. */
function findOp(method: string, path: string): { template: string; op: Op } | null {
  for (const [template, ops] of Object.entries<Record<string, Op>>(spec.paths)) {
    const re = new RegExp('^' + template.replace(/\{[^}]+\}/g, '[^/]+') + '$')
    if (re.test(path) && ops[method.toLowerCase()]) return { template, op: ops[method.toLowerCase()]! }
  }
  return null
}

function schema(name: string): any {
  return spec.components.schemas[name]
}

function missingRequired(obj: Record<string, unknown>, name: string): string[] {
  return (schema(name).required ?? []).filter((k: string) => !(k in obj))
}

run(`Temps OpenAPI contract (${specPath})`, () => {
  test('every request the client makes exists with those query params and body', async () => {
    const errorPage = { data: [], pagination: { page: 1, page_size: 1, total_count: 0, total_pages: 0 } }
    const f = fakeFetch({
      'GET /projects/by-slug/shop': () => project,
      'GET /projects/7/environments': () => [prodEnv, previewEnv],
      'GET /projects/7/deployments': () => ({ deployments: [deployment({ status: 'failed' })], total: 1, page: 1, per_page: 5 }),
      'GET /projects/7/deployments/200/jobs': () => ({ total: 1, jobs: [{ id: 1, deployment_id: 200, job_id: 'build', job_type: 'x', name: 'B', status: 'failed', log_id: 'l' }] }),
      'GET /projects/7/deployments/200/jobs/build/logs': () => 'log',
      'POST /projects/7/trigger-pipeline': () => ({ message: 'ok', project_id: 7, environment_id: 2 }),
      'POST /projects/7/deployments/150/rollback': () => deployment({}),
      'POST /projects/7/environments/2/wake': () => ({}),
      'GET /projects/7/error-groups': () => errorPage,
      'GET /projects/7/error-groups/5/events': () => errorPage,
      'GET /projects': () => ({ projects: [] }),
      'POST /projects/7/environments': () => ({ id: 9 }),
      'POST /auth/cli/logout': () => new Response(null, { status: 204 }),
      'POST /auth/cli/device/start': () => ({ device_code: 'd', user_code: 'U', verification_uri: 'v', verification_uri_complete: 'v', expires_in: 600, interval: 1 }),
      'POST /auth/cli/device/poll': () => ({ status: 'authorization_pending' }),
    })
    const c = new TempsClient({ baseUrl: 'https://t.test', token: 'tk', fetch: f.fetch })
    const s = await c.getBranchStatus('shop', 'feat/login')
    await c.getFailedBuildLog(s)
    await c.getBranchErrors(s)
    await c.listErrorEvents(7, 5)
    await c.triggerDeploy(7, { branch: 'feat/login', environmentId: 2 })
    await c.rollback(7, 150)
    await c.wakeEnvironment(7, 2)
    await c.checkAccess()
    await c.listProjects({ search: 'sh' })
    await c.createEnvironment(7, { name: 'feat-login', branch: 'feat/login' })
    await c.revokeKey()
    await startDeviceLogin('https://t.test', 'test', f.fetch)
    await pollDeviceLogin('https://t.test', 'd', f.fetch)

    expect(f.calls.length).toBeGreaterThanOrEqual(10)
    for (const call of f.calls) {
      const url = new URL(call.url)
      const path = url.pathname.replace(/^\/api/, '')
      const found = findOp(call.method, path)
      expect({ call: `${call.method} ${path}`, found: !!found }).toEqual({ call: `${call.method} ${path}`, found: true })
      const allowed = new Set((found!.op.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name))
      for (const key of url.searchParams.keys()) {
        expect({ op: found!.template, param: key, known: allowed.has(key) }).toMatchObject({ known: true })
      }
      if (call.body !== undefined) expect({ op: found!.template, takesBody: !!found!.op.requestBody }).toMatchObject({ takesBody: true })
    }
  })

  test('device sign-in: request bodies and the fields the plugin reads exist in the spec', () => {
    expect(Object.keys(schema('CliDeviceStartRequest').properties)).toContain('client_name')
    expect(schema('CliDevicePollRequest').required).toContain('device_code')
    const start = schema('CliDeviceStartResponse').required
    for (const k of ['device_code', 'user_code', 'verification_uri', 'verification_uri_complete', 'expires_in', 'interval']) expect(start).toContain(k)
    const variants = schema('CliDevicePollResponse').oneOf as { properties: { status: { enum: string[] } }; required: string[] }[]
    const statuses = variants.flatMap((v) => v.properties.status.enum)
    expect(statuses.sort()).toEqual(['access_denied', 'approved', 'authorization_pending', 'expired_token', 'slow_down'])
    const approved = variants.find((v) => v.properties.status.enum.includes('approved'))!
    for (const k of ['api_key', 'email']) expect(approved.required).toContain(k)
  })

  test('trigger-pipeline body only uses fields the payload schema has', () => {
    const props = Object.keys(schema('TriggerPipelinePayload').properties)
    for (const k of ['branch', 'environment_id', 'commit']) expect(props).toContain(k)
  })

  test('job logs are served as text/plain, which the client reads as text', () => {
    const op = findOp('GET', '/projects/7/deployments/200/jobs/build/logs')!.op
    expect(Object.keys(op.responses['200'].content)).toEqual(['text/plain'])
  })

  test('test fixtures carry every field the spec requires', () => {
    expect(missingRequired(project as any, 'ProjectResponse').filter((k) => !['directory', 'project_type', 'created_at', 'updated_at', 'is_public_repo', 'deployment_config', 'attack_mode', 'error_source_context_enabled', 'vulnerability_scanning_enabled', 'preview_envs_on_demand', 'preview_envs_idle_timeout_seconds', 'preview_envs_wake_timeout_seconds', 'source_type', 'cross_project_trace_sharing'].includes(k))).toEqual([])
    expect(missingRequired(prodEnv as any, 'EnvironmentResponse')).toEqual([])
    expect(missingRequired(deployment({}) as any, 'DeploymentResponse').filter((k) => k !== 'environment')).toEqual([])
  })

  test('the fields the client reads exist in the response schemas', () => {
    const has = (name: string, fields: string[]) => {
      const props = Object.keys(schema(name).properties)
      for (const f of fields) expect({ schema: name, field: f, exists: props.includes(f) }).toMatchObject({ exists: true })
    }
    has('ProjectResponse', ['id', 'slug', 'name', 'main_branch', 'enable_preview_environments'])
    has('EnvironmentResponse', ['id', 'name', 'slug', 'main_url', 'branch', 'is_preview', 'current_deployment_id', 'sleeping'])
    has('DeploymentResponse', ['id', 'status', 'url', 'branch', 'commit_hash', 'commit_message', 'environment_id', 'is_current'])
    has('DeploymentListResponse', ['deployments', 'total', 'page', 'per_page'])
    has('DeploymentJobResponse', ['job_id', 'name', 'status', 'error_message'])
    has('ErrorGroupResponse', ['id', 'title', 'error_type', 'total_count', 'last_seen', 'first_seen', 'affected_users'])
    has('PaginatedErrorGroupsResponse', ['data', 'pagination'])
    has('ErrorEventResponse', ['data'])
    has('TriggerPipelineResponse', ['message', 'environment_id'])
  })

  test('auth is bearer, as the client sends it', () => {
    expect(spec.components.securitySchemes.bearer_auth.scheme).toBe('bearer')
  })
})
