// The plugin's worker: Orca runs it in Node on the Orca host. It owns the network calls and the
// API tokens, which never reach the panel.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { TempsCore, UserError, describeApiError, type CoreHost, type OrcaAutofixRuleValue, type WorkspaceContext } from './core'
import { AUTOFIX_INTERVAL_MS, emptyAutoFixState, type InstanceStore, type ProjectBinding, type TempsInstance } from './temps-client/index'
import './protocol'

/** Instances and per-repository choices in the plugin's storage; tokens in Orca's encrypted secrets. */
export function orcaStore(orca: OrcaWorkerApi): InstanceStore {
  const tokenKey = (id: string) => `token:${id}`
  const bindings = async () => ((await orca.storage.get('bindings')) ?? {}) as unknown as Record<string, ProjectBinding>
  return {
    list: async () => ((await orca.storage.get('instances')) ?? []) as unknown as TempsInstance[],
    save: (instances) => orca.storage.set('instances', instances as unknown as never),
    getToken: (id) => orca.secrets.get(tokenKey(id)),
    setToken: (id, token) => orca.secrets.set(tokenKey(id), token),
    deleteToken: (id) => orca.secrets.delete(tokenKey(id)),
    bindings,
    async bind(repo, binding) {
      const all = await bindings()
      if (binding) all[repo] = binding
      else delete all[repo]
      await orca.storage.set('bindings', all as unknown as never)
    },
  }
}

function gitRemote(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', path, 'remote', 'get-url', 'origin'], { timeout: 3000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim() || null),
    )
  })
}

/** The focused workspace in Orca's list: by id, else by name (and branch, when Orca gave one). */
/**
 * Orca workspace ids carry the checkout folder: "<project>::<path>" or "<project>::<path>::workspace:<id>".
 */
export function pathFromWorkspaceId(id: string | undefined): string | null {
  return id?.split('::').find((part) => part.startsWith('/') || /^[A-Za-z]:[\\/]/.test(part)) ?? null
}

const loggedMisses = new Set<string>()

/** The focused workspace's checkout: Orca's list entry when it has one, else the folder in its id. */
export async function findWorkspace(
  orca: OrcaWorkerApi,
  current: WorkspaceContext,
): Promise<{ path: string; branch: string; id?: string; projectId?: string | null; hostId?: string | null } | null> {
  const idPath = pathFromWorkspaceId(current.workspaceId)
  const { workspaces, truncated } = await orca.host.call('workspace.list')
  const named = workspaces.filter((w) => w.name === current.displayName && (!current.branch || w.branch === current.branch))
  const active = (list: typeof workspaces) => onlyOne(list.filter((w) => w.status?.state === 'active'))
  const match =
    (current.workspaceId ? workspaces.find((w) => w.id === current.workspaceId) : undefined) ??
    (idPath ? workspaces.find((w) => w.path === idPath) : undefined) ??
    onlyOne(named) ??
    // Several workspaces share the name (say "main" in two repositories): the one Orca shows as active.
    active(named) ??
    (named.length === 0 ? active(workspaces.filter((w) => !current.branch || w.branch === current.branch)) : undefined)
  if (match) return { path: match.path, branch: match.branch ?? '', id: match.id, projectId: match.projectId ?? null, hostId: match.hostId }
  if (idPath && existsSync(idPath)) return { path: idPath, branch: '' }
  const id = current.workspaceId ?? current.displayName ?? '?'
  if (!loggedMisses.has(id)) {
    loggedMisses.add(id)
    const sample = workspaces.slice(0, 5).map((w) => `${w.id} (${w.name}${w.status ? `, ${w.status.state}` : ''})`).join('; ')
    orca.log(
      `No checkout found for workspace ${id} named "${current.displayName}"; ${workspaces.length} listed${truncated ? ' (truncated)' : ''}, ${named.length} with that name. First: ${sample}`,
    )
  }
  return null
}

function gitBranch(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', path, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 3000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim() || null),
    )
  })
}

function onlyOne<T>(items: T[]): T | undefined {
  return items.length === 1 ? items[0] : undefined
}

export function orcaHost(orca: OrcaWorkerApi): CoreHost {
  return {
    store: orcaStore(orca),
    clientName: `Orca on ${hostname() || 'this computer'}`,
    readContext: () => orca.host.call('workspace.readContext'),
    async workspacePath(current) {
      return (await findWorkspace(orca, current))?.path || null
    },
    async listedBranch(current) {
      return (await findWorkspace(orca, current))?.branch || null
    },
    gitBranch,
    gitRemote,
    async listAgents(workspaceId) {
      const { agents } = await orca.host.call('agents.list', workspaceId ? { workspaceId } : {})
      return agents
    },
    async launchAgent({ workspace, agent, prompt, worktree }) {
      const found = await findWorkspace(orca, workspace)
      if (worktree && found?.projectId) {
        await orca.host.call('workspace.create', {
          projectId: found.projectId,
          ...(found.hostId ? { hostId: found.hostId } : {}),
          name: worktree.name,
          baseBranch: worktree.baseBranch,
          agent,
          prompt,
        })
        return `a new worktree (${worktree.name})`
      }
      const workspaceId = workspace.workspaceId ?? found?.id
      if (!workspaceId) throw new Error('Orca did not say which workspace this is.')
      await orca.host.call('agent.launch', { workspaceId, agent, prompt })
      return 'this workspace'
    },
    async findTarget(workspace) {
      const found = await findWorkspace(orca, workspace)
      return found ? { projectId: found.projectId ?? null, hostId: found.hostId ?? null, workspaceId: workspace.workspaceId ?? found.id ?? null } : null
    },
    async startInProject(target, task) {
      if (target.projectId) {
        await orca.host.call('workspace.create', {
          projectId: target.projectId,
          ...(target.hostId ? { hostId: target.hostId } : {}),
          name: task.name,
          baseBranch: task.baseBranch,
          agent: target.agent,
          prompt: task.prompt,
        })
        return `a new worktree (${task.name})`
      }
      if (!target.workspaceId) throw new Error('no Orca project or workspace to start the agent in')
      await orca.host.call('agent.launch', { workspaceId: target.workspaceId, agent: target.agent, prompt: task.prompt })
      return 'its workspace'
    },
    autofix: {
      rules: async () => ((await orca.storage.get('autofix.rules')) ?? {}) as unknown as Record<string, OrcaAutofixRuleValue>,
      saveRules: (rules) => orca.storage.set('autofix.rules', rules as unknown as never),
      load: async () => ({ ...emptyAutoFixState(), ...(((await orca.storage.get('autofix.state')) ?? {}) as object) }),
      save: (state) => orca.storage.set('autofix.state', state as unknown as never),
    },
    async notify(title, body) {
      await orca.host.call('notifications.show', { title, body })
    },
    async sendText(terminalId, text) {
      const { accepted } = await orca.host.call('terminal.sendText', { terminalId, text, enter: false })
      return accepted
    },
  }
}

/** Errors a panel should show as-is carry Orca's `action_failed` code. */
function guard<T>(orca: OrcaWorkerApi, fn: () => Promise<T>): Promise<T> {
  return fn().catch((e) => {
    if (e instanceof UserError) throw e
    orca.log(`temps-preview: ${(e as Error)?.stack ?? e}`)
    throw Object.assign(new Error(describeApiError(e, '')), { code: 'action_failed' })
  })
}

const timers: ReturnType<typeof setTimeout>[] = []

/** Orca awaits this when it stops the worker: stop auto-fix's timers. */
export function deactivate(): void {
  for (const t of timers.splice(0)) clearTimeout(t)
}

export default function activate(orca: OrcaWorkerApi): void {
  const core = new TempsCore(orcaHost(orca))
  const changed = (reason: string) => orca.panels.post('temps.changed', { reason })

  orca.panels.handle('temps.status', () => guard(orca, () => core.status()))
  orca.panels.handle('temps.errors', (input) => guard(orca, async () => ({ errors: await core.errors(input?.scope) })))
  orca.panels.handle('temps.overview', ({ scope }) => guard(orca, () => core.overview(scope)))
  orca.panels.handle('temps.sendTask', ({ kind, scope }) => guard(orca, async () => ({ message: await core.sendTask(kind, scope) })))
  orca.panels.handle('temps.autofix', () => guard(orca, () => core.autofix()))
  orca.panels.handle('temps.autofix.set', (input) =>
    guard(orca, async () => {
      const message = await core.setAutofix(input)
      changed('autofix')
      return { message }
    }),
  )
  // Auto-fix checks Temps every two minutes for the repositories that have it on.
  timers.push(setTimeout(() => void core.autofixTick().catch(() => {}), 30_000))
  timers.push(setInterval(() => void core.autofixTick().catch(() => {}), AUTOFIX_INTERVAL_MS))
  orca.panels.handle('temps.startTask', ({ kind, scope, worktree }) =>
    guard(orca, async () => ({ message: await core.startTask(kind, scope, worktree) })),
  )
  orca.panels.handle('temps.instances', () => guard(orca, () => core.instances()))
  orca.panels.handle('temps.addInstance', (input) =>
    guard(orca, async () => {
      const message = await core.addInstance(input)
      changed('instances')
      return { message }
    }),
  )
  orca.panels.handle('temps.removeInstance', ({ id }) =>
    guard(orca, async () => {
      await core.removeInstance(id)
      changed('instances')
      return { message: 'Instance removed.' }
    }),
  )
  orca.panels.handle('temps.projects', ({ instanceId, page, search }) => guard(orca, () => core.projects(instanceId, { page, search })))
  orca.panels.handle('temps.bind', (input) =>
    guard(orca, async () => {
      const message = await core.bind(input)
      changed('bind')
      return { message }
    }),
  )
  // The worker keeps polling Temps after a sign-in starts, so it completes even if the panel is
  // hidden; panels hear about the outcome through 'temps.changed'.
  orca.panels.handle('temps.login.start', ({ serverUrl, name }) =>
    guard(orca, async () => {
      const started = await core.startLogin(serverUrl, name)
      const timer = setInterval(async () => {
        const state = await core.pollLogin(started.loginId).catch(() => null)
        if (state?.status === 'pending') return
        clearInterval(timer)
        changed('login')
      }, 1000)
      timer.unref?.()
      return started
    }),
  )
  orca.panels.handle('temps.login.poll', ({ loginId }) =>
    guard(orca, async () => {
      const state = await core.pollLogin(loginId)
      if (state.status === 'approved') changed('login')
      return state
    }),
  )
  orca.panels.handle('temps.login.cancel', ({ loginId }) =>
    guard(orca, async () => {
      core.cancelLogin(loginId)
      return { ok: true as const }
    }),
  )
  orca.panels.handle('temps.deploy', () =>
    guard(orca, async () => {
      const message = await core.deploy()
      changed('deploy')
      return { message }
    }),
  )
  orca.panels.handle('temps.createEnvironment', () =>
    guard(orca, async () => {
      const message = await core.createEnvironment()
      changed('deploy')
      return { message }
    }),
  )
  orca.panels.handle('temps.rollback', ({ deploymentId }) =>
    guard(orca, async () => {
      const message = await core.rollback(deploymentId)
      changed('rollback')
      return { message }
    }),
  )
  orca.panels.handle('temps.sendError', ({ groupId }) => guard(orca, async () => ({ message: await core.sendError(groupId) })))
  orca.panels.handle('temps.sendBuildFailure', () => guard(orca, async () => ({ message: await core.sendBuildFailure() })))
}
