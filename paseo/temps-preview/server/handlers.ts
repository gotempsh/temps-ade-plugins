// Server-side handlers, separate from index.server.ts so tests can drive them without Paseo.
import { execFile } from 'node:child_process'
import { hostname } from 'node:os'
import type { InstanceRecord, LoginStateView, TempsSettingsValues } from '../shared/contracts'
import {
  LoginSessions,
  TempsService,
  describeApiError,
  UserError,
  type InstanceStore,
  type LoginState,
  type ProjectBinding,
  type ServiceContext,
  type TempsInstance,
} from './temps-client/index'

export interface HandlerDeps {
  /** Current settings and their revision, or null while they are invalid. */
  readSettings(): Promise<{ values: TempsSettingsValues; revision: string } | null>
  gitRemote?(path: string): Promise<string | null>
  fetch?: typeof fetch
  now?: () => number
}

type WorkspaceInput = { branch: string | null; directory: string | null }

/**
 * Settings as an InstanceStore. Paseo's server side cannot write settings, so writes (a new
 * instance, a binding found by probing) are kept in memory until the settings revision changes,
 * i.e. until the client saved what the RPC returned.
 */
export function settingsStore(readSettings: HandlerDeps['readSettings']): InstanceStore {
  let overlay: { revision: string; instances: InstanceRecord[]; bindings: Record<string, ProjectBinding> } | null = null

  async function current() {
    const s = await readSettings()
    const values = s?.values ?? { instances: [], bindings: {} }
    const revision = s?.revision ?? ''
    if (!overlay || overlay.revision !== revision) {
      overlay = { revision, instances: values.instances.map((i) => ({ ...i })), bindings: { ...values.bindings } }
    }
    return overlay
  }
  const strip = ({ token: _token, ...i }: InstanceRecord): TempsInstance => i

  return {
    list: async () => (await current()).instances.map(strip),
    async save(list) {
      const o = await current()
      o.instances = list.map((i) => ({ ...i, token: o.instances.find((r) => r.id === i.id)?.token ?? '' }))
    },
    getToken: async (id) => (await current()).instances.find((i) => i.id === id)?.token || null,
    async setToken(id, token) {
      const o = await current()
      const existing = o.instances.find((i) => i.id === id)
      if (existing) existing.token = token
      else o.instances.push({ id, name: id, serverUrl: '', email: null, minted: false, token })
    },
    async deleteToken(id) {
      const r = (await current()).instances.find((i) => i.id === id)
      if (r) r.token = ''
    },
    bindings: async () => ({ ...(await current()).bindings }),
    async bind(repo, binding) {
      const o = await current()
      if (binding) o.bindings[repo] = binding
      else delete o.bindings[repo]
    },
  }
}

export function gitRemote(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', path, 'remote', 'get-url', 'origin'], { timeout: 3000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim() || null),
    )
  })
}

function toContext(input: WorkspaceInput): ServiceContext | null {
  return input.branch ? { branch: input.branch, path: input.directory } : null
}

/** Paseo shows a thrown error's message; keep it readable and never include the token. */
async function readable<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof UserError) throw new Error(e.message)
    throw new Error(describeApiError(e, ''))
  }
}

function forClient(state: LoginState): LoginStateView {
  if (state.status !== 'approved') return state
  return { status: 'approved', instance: { ...state.instance, token: state.apiKey } }
}

export function createHandlers(deps: HandlerDeps) {
  const store = settingsStore(deps.readSettings)
  const service = new TempsService({ store, gitRemote: deps.gitRemote ?? gitRemote, fetch: deps.fetch, now: deps.now })
  const logins = new LoginSessions(store, { clientName: `Paseo on ${hostname() || 'this computer'}`, fetch: deps.fetch, now: deps.now })

  return {
    instances: (i: WorkspaceInput) => readable(() => service.instances(toContext(i))),
    checkInstance: (i: { serverUrl: string; token: string; name: string | null }) =>
      readable(async () => {
        const instance = await service.addInstance(i)
        return { instance: { ...instance, token: i.token.trim() } }
      }),
    bind: (i: WorkspaceInput & { instanceId: string; projectSlug: string | null }) =>
      readable(async () => {
        const ctx = toContext(i)
        const message = await service.bindRepository(ctx, { instanceId: i.instanceId, projectSlug: i.projectSlug })
        const { repo, binding } = await service.instances(ctx)
        if (!repo || !binding) throw new UserError('Open a workspace first.')
        return { message, repo, binding }
      }),
    projects: (i: { instanceId: string; page?: number; perPage?: number; search?: string }) =>
      readable(() => service.projects(i.instanceId, i)),
    revokeInstance: (i: { id: string }) =>
      readable(async () => {
        await service.removeInstance(i.id)
        return { ok: true as const }
      }),
    loginStart: (i: { serverUrl: string; name: string | null }) =>
      readable(async () => {
        try {
          const { loginId, state } = await logins.start(i.serverUrl, i.name)
          return { loginId, state: forClient(state) }
        } catch (e) {
          if ((e as { status?: number }).status === 404) {
            throw new UserError('This Temps server does not support browser sign-in yet. Paste an API token instead.')
          }
          throw e
        }
      }),
    loginPoll: (i: { loginId: string }) => readable(async () => forClient(await logins.poll(i.loginId))),
    loginCancel: (i: { loginId: string }) =>
      readable(async () => {
        logins.cancel(i.loginId)
        return { ok: true as const }
      }),

    status: (i: WorkspaceInput) => readable(() => service.status(toContext(i))),
    errors: (i: WorkspaceInput) => readable(async () => ({ errors: await service.errors(toContext(i)) })),
    deploy: (i: WorkspaceInput) => readable(async () => ({ message: await service.deploy(toContext(i)) })),
    createEnvironment: (i: WorkspaceInput) => readable(async () => ({ message: await service.createBranchEnvironment(toContext(i)) })),
    rollback: (i: WorkspaceInput & { deploymentId: number }) =>
      readable(async () => ({ message: await service.rollback(toContext(i), i.deploymentId) })),
    errorMessage: (i: WorkspaceInput & { groupId: number }) =>
      readable(async () => ({ text: await service.errorMessage(toContext(i), i.groupId) })),
    buildFailureMessage: (i: WorkspaceInput) => readable(async () => ({ text: await service.buildFailureMessage(toContext(i)) })),
  }
}
