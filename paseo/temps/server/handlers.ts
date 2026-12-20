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
  type TempsScope,
  type TempsTaskKind,
} from './temps-client/index'

export interface HandlerDeps {
  /** Current settings and their revision, or null while they are invalid. */
  readSettings(): Promise<{ values: TempsSettingsValues; revision: string } | null>
  gitRemote?(path: string): Promise<string | null>
  gitBranch?(path: string): Promise<string | null>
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

export function gitBranch(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', path, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 3000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim() || null),
    )
  })
}

/** What "Fix with agent" needs from Paseo; the real one is the plugin's `paseo` client. */
export interface AgentLauncher {
  providers: { listAvailable(): Promise<{ providers: { provider: string; available: boolean }[] }> }
  agents: { create(options: Record<string, unknown>): Promise<{ id: string }> }
  /** A new workspace first; its own handle then starts the agent in its folder. */
  workspaces: {
    create(options: Record<string, unknown>): Promise<{ id: string; agents: { create(options: Record<string, unknown>): Promise<{ id: string }> } }>
  }
}

/** Paseo's own failures read as Paseo's, not as Temps being unreachable. */
export async function viaPaseo<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof UserError) throw e
    throw new UserError(`Paseo could not ${what}: ${(e as Error)?.message ?? e}`)
  }
}

export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'errors'
}

/**
 * The checkout and branch. Paseo leaves `branch` empty for some workspaces (for example one opened on a
 * folder before its git state was read), so ask git in the directory before giving up.
 */
async function toContext(input: WorkspaceInput, branchOf: (path: string) => Promise<string | null>): Promise<ServiceContext | null> {
  const branch = input.branch || (input.directory ? await branchOf(input.directory) : null)
  return branch ? { branch, path: input.directory } : null
}

const TASK_GOAL: Record<TempsTaskKind, string> = {
  errors: 'fix the open errors',
  speed: 'speed up the slowest pages',
  traces: 'look into failing and slow traces',
  build: 'fix the build',
}

export async function pickProvider(paseo: AgentLauncher, wanted: string | null): Promise<string> {
  if (wanted) return wanted
  const { providers } = await viaPaseo('list agent providers', () => paseo.providers.listAvailable())
  const provider = providers.find((p) => p.available)?.provider
  if (!provider) throw new UserError('No agent provider is available in Paseo. Set one up, then try again.')
  return provider
}

/** A new worktree off `baseBranch`, then the agent in it. Resolves to the new workspace's id. */
export async function startInWorktree(
  paseo: AgentLauncher,
  where: { cwd: string; baseBranch: string; branchName: string },
  agent: Record<string, unknown>,
): Promise<string> {
  const ws = await viaPaseo('create the worktree', () =>
    paseo.workspaces.create({ source: { kind: 'worktree', cwd: where.cwd, action: 'branch-off', baseBranch: where.baseBranch, branchName: where.branchName } }),
  )
  await viaPaseo(`start the agent in ${where.branchName}`, () => ws.agents.create(agent))
  return ws.id
}

/** Starts the agent in a new worktree branched off the checkout, or in the checkout itself. */
async function launch(
  paseo: AgentLauncher,
  baseBranch: string,
  i: { directory: string | null; provider: string | null; worktree: boolean },
  task: { prompt: string; title: string; project: string },
  labels: Record<string, string>,
  goal: string,
): Promise<{ message: string; workspaceId: string | null }> {
  const provider = await pickProvider(paseo, i.provider)
  const agent = {
    config: { provider },
    prompt: task.prompt,
    title: task.title,
    labels: { 'temps.project': task.project, ...labels },
  }
  if (i.worktree) {
    const branchName = `temps-fix/${slugify(task.title.replace(/^Fix:?\s*/, ''))}-${Date.now().toString(36).slice(-4)}`
    const ws = await startInWorktree(paseo, { cwd: i.directory!, baseBranch, branchName }, agent)
    return { message: `Started an agent on ${branchName} to ${goal}.`, workspaceId: ws }
  }
  await viaPaseo('start the agent', () => paseo.agents.create({ ...agent, cwd: i.directory }))
  return { message: `Started an agent here to ${goal}.`, workspaceId: null }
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
  const ctxOf = (i: WorkspaceInput) => toContext(i, (p) => (deps.gitBranch ?? gitBranch)(p))
  const service = new TempsService({ store, gitRemote: deps.gitRemote ?? gitRemote, fetch: deps.fetch, now: deps.now })
  const logins = new LoginSessions(store, { clientName: `Paseo on ${hostname() || 'this computer'}`, fetch: deps.fetch, now: deps.now })

  return {
    service,
    /** Starts an agent (in a new worktree, or in this checkout) with a task to fix the chosen errors. */
    fixErrors: (
      i: WorkspaceInput & { groupIds: number[]; scope?: TempsScope; provider: string | null; worktree: boolean },
      paseo: AgentLauncher,
    ) =>
      readable(async () => {
        const ctx = await ctxOf(i)
        if (!ctx || !i.directory) throw new UserError('Open a workspace on a git branch first.')
        const task = await service.fixTask(ctx, i.groupIds, { scope: i.scope })
        const n = i.groupIds.length
        return launch(paseo, ctx.branch, i, task, { 'temps.errors': i.groupIds.join(',') }, n === 1 ? 'fix the error' : `fix ${n} errors`)
      }),
    /** A quick action from the overview: a new agent with a task built from Temps data. */
    agentTask: (
      i: WorkspaceInput & { kind: TempsTaskKind; scope: TempsScope; provider: string | null; worktree: boolean },
      paseo: AgentLauncher,
    ) =>
      readable(async () => {
        const ctx = await ctxOf(i)
        if (!ctx || !i.directory) throw new UserError('Open a workspace on a git branch first.')
        const task = await service.task(ctx, i.kind, { scope: i.scope })
        return launch(paseo, ctx.branch, i, task, { 'temps.task': i.kind }, TASK_GOAL[i.kind])
      }),
    overview: (i: WorkspaceInput & { scope: TempsScope }) => readable(async () => service.overview(await ctxOf(i), i.scope)),
    instances: (i: WorkspaceInput) => readable(async () => service.instances((await ctxOf(i)))),
    checkInstance: (i: { serverUrl: string; token: string; name: string | null }) =>
      readable(async () => {
        const instance = await service.addInstance(i)
        return { instance: { ...instance, token: i.token.trim() } }
      }),
    bind: (i: WorkspaceInput & { instanceId: string; projectSlug: string | null }) =>
      readable(async () => {
        const ctx = (await ctxOf(i))
        const message = await service.bindRepository(ctx, { instanceId: i.instanceId, projectSlug: i.projectSlug })
        const { repo, binding } = await service.instances(ctx)
        if (!repo || !binding) throw new UserError('Open a workspace first.')
        return { message, repo, binding }
      }),
    projects: (i: { instanceId: string; page?: number; perPage?: number; search?: string }) =>
      readable(async () => service.projects(i.instanceId, i)),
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

    status: (i: WorkspaceInput) => readable(async () => service.status((await ctxOf(i)))),
    errors: (i: WorkspaceInput & { scope?: TempsScope }) => readable(async () => ({ errors: await service.errors(await ctxOf(i), i.scope) })),
    deploy: (i: WorkspaceInput) => readable(async () => ({ message: await service.deploy((await ctxOf(i))) })),
    createEnvironment: (i: WorkspaceInput) => readable(async () => ({ message: await service.createBranchEnvironment((await ctxOf(i))) })),
    rollback: (i: WorkspaceInput & { deploymentId: number }) =>
      readable(async () => ({ message: await service.rollback((await ctxOf(i)), i.deploymentId) })),
    errorMessage: (i: WorkspaceInput & { groupId: number }) =>
      readable(async () => ({ text: await service.errorMessage((await ctxOf(i)), i.groupId) })),
    buildFailureMessage: (i: WorkspaceInput) => readable(async () => ({ text: await service.buildFailureMessage((await ctxOf(i))) })),
  }
}
