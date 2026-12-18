// Orca-specific worker logic: the shared TempsService plus delivery into an agent's terminal.
// src/worker.ts wires it to Orca; test/core.test.ts to fakes.
import {
  LoginSessions,
  TempsService,
  UserError,
  type InstanceStore,
  type LoginState,
  type ServiceContext,
  type TempsErrorItem,
  type TempsInstancesView,
  type TempsProjectPage,
  type TempsOverview,
  type TempsScope,
  type TempsStatusView,
  type TempsTaskKind,
  AutoFixer,
  type AutoFixRule,
  type AutoFixRun,
  type AutoFixState,
} from './temps-client/index'

export { UserError, describeApiError } from './temps-client/index'

/** A sign-in as the panel sees it: never the device code or the new key. */
export type PanelLoginState =
  | { status: 'pending'; userCode: string; verificationUrl: string; expiresAt: number }
  | { status: 'approved'; instanceName: string }
  | { status: 'denied' | 'expired' | 'failed'; message: string }

export function forPanel(state: LoginState): PanelLoginState {
  return state.status === 'approved' ? { status: 'approved', instanceName: state.instance.name } : state
}

export interface WorkspaceContext {
  workspaceId?: string
  branch: string
  displayName?: string
  terminals: { id: string; title?: string }[]
}

export interface AgentInfo {
  terminalId: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  title: string | null
  /** Orca's agent id ("claude", "codex"), used to start another of the same kind. */
  agent?: string | null
}

export interface AutofixTarget {
  projectId: string | null
  hostId: string | null
  workspaceId: string | null
}

/** A saved auto-fix rule: what to watch, and where its agents start. */
export type OrcaAutofixRuleValue = Omit<AutoFixRule, 'key'> & AutofixTarget & { agent: string }

/** What the panel shows about auto-fix for the focused workspace's repository. */
export interface PanelAutofix {
  repo: string | null
  rule: OrcaAutofixRuleValue | null
  startedToday: number
  runs: AutoFixRun[]
  /** False when Orca cannot start agents in a new worktree here (no Orca project found). */
  canStart: boolean
}

/** Where a new agent starts: a new worktree branched off the checkout, or the workspace itself. */
export interface LaunchRequest {
  workspace: WorkspaceContext
  agent: string
  prompt: string
  /** Set for a new worktree: its name and the branch it starts from. */
  worktree: { name: string; baseBranch: string } | null
}

/** Everything the core needs from Orca. src/worker.ts implements it. */
export interface CoreHost {
  store: InstanceStore
  /** Shown on Temps' approval page, e.g. "Orca on dev-mac". */
  clientName: string
  readContext(): Promise<WorkspaceContext | null>
  /** Path of the workspace checkout, to guess the project from its git remote. */
  workspacePath(workspace: WorkspaceContext): Promise<string | null>
  /** The checked-out branch of a checkout, when Orca did not say; null when it is not a git checkout. */
  gitBranch?(path: string): Promise<string | null>
  /** Orca's own branch for the workspace from its workspace list, when readContext had none. */
  listedBranch?(workspace: WorkspaceContext): Promise<string | null>
  gitRemote(path: string): Promise<string | null>
  listAgents(workspaceId: string | undefined): Promise<AgentInfo[]>
  sendText(terminalId: string, text: string): Promise<boolean>
  /** Starts an agent with a prompt; resolves to where it runs ("a new worktree" or "this workspace"). */
  launchAgent?(request: LaunchRequest): Promise<string>
  /** Orca's project (and host) of a workspace, so auto-fix can create worktrees in it later. */
  findTarget?(workspace: WorkspaceContext): Promise<AutofixTarget | null>
  /** Starts an agent in a new worktree of an Orca project (or, without one, in the workspace). */
  startInProject?(target: AutofixTarget & { agent: string }, task: { name: string; baseBranch: string; prompt: string }): Promise<string>
  autofix?: {
    rules(): Promise<Record<string, OrcaAutofixRuleValue>>
    saveRules(rules: Record<string, OrcaAutofixRuleValue>): Promise<void>
    load(): Promise<AutoFixState>
    save(state: AutoFixState): Promise<void>
  }
  notify?(title: string, body: string): Promise<void>
  fetch?: typeof fetch
  now?: () => number
}

type Deliverable = AgentInfo & { terminalId: string }

/** Orca rejects agent prompts over 4096 characters; leave room for what it adds. */
const PROMPT_MAX = 4000

/** Wrap text in bracketed-paste markers so a multi-line message lands in the agent's prompt
 *  as one paste instead of submitting at the first newline. Enter is left to the person. */
export function asPaste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`
}

/** An agent that is not mid-turn is preferred, so the message is not typed over its output. */
export function pickAgent(agents: AgentInfo[]): Deliverable | null {
  const rank = { waiting: 0, done: 1, blocked: 2, working: 3 } as const
  const usable = agents.filter((a): a is Deliverable => !!a.terminalId)
  return usable.sort((a, b) => rank[a.state] - rank[b.state])[0] ?? null
}

const TASK_GOAL: Record<TempsTaskKind, string> = {
  errors: 'fix the open errors',
  speed: 'speed up the slowest pages',
  traces: 'look into failing and slow traces',
  build: 'fix the build',
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'task'
}

export class TempsCore {
  private readonly service: TempsService
  private readonly logins: LoginSessions

  constructor(private readonly host: CoreHost) {
    this.service = new TempsService({ store: host.store, gitRemote: host.gitRemote, fetch: host.fetch, now: host.now })
    this.logins = new LoginSessions(host.store, { clientName: host.clientName, fetch: host.fetch, now: host.now })
  }

  private async context(): Promise<{ ctx: ServiceContext | null; workspaceId?: string }> {
    const w = await this.host.readContext()
    if (!w) return { ctx: null }
    const path = await this.host.workspacePath(w).catch(() => null)
    // Without a checkout path the choice is still remembered, under the workspace itself.
    const fallbackKey = w.workspaceId ? `workspace:${w.workspaceId}` : w.displayName ? `workspace-name:${w.displayName}` : null
    // Orca reports an empty branch for some workspaces; never let that reach Temps as branch "".
    let branch = w.branch.trim()
    if (!branch) branch = ((await this.host.listedBranch?.(w).catch(() => null)) ?? '').trim()
    if (!branch && path) branch = ((await this.host.gitBranch?.(path).catch(() => null)) ?? '').trim()
    return { ctx: { branch, path, fallbackKey }, workspaceId: w.workspaceId }
  }

  async status(): Promise<TempsStatusView> {
    const { ctx, workspaceId } = await this.context()
    const view = await this.service.status(ctx)
    if (!view.configured) return view
    const agents = await this.host.listAgents(workspaceId).catch(() => [])
    return { ...view, agentCount: agents.filter((a) => a.terminalId).length }
  }

  async instances(): Promise<TempsInstancesView> {
    return this.service.instances((await this.context()).ctx)
  }

  async addInstance(input: { serverUrl: string; token: string; name?: string | null }): Promise<string> {
    const i = await this.service.addInstance(input)
    return `Connected to ${i.name}.`
  }

  removeInstance(id: string): Promise<void> {
    return this.service.removeInstance(id)
  }

  projects(instanceId: string, opts: { page?: number; search?: string } = {}): Promise<TempsProjectPage> {
    return this.service.projects(instanceId, { ...opts, perPage: 8 })
  }

  async bind(input: { instanceId: string; projectSlug?: string | null }): Promise<string> {
    return this.service.bindRepository((await this.context()).ctx, input)
  }

  async startLogin(serverUrl: string, name?: string | null): Promise<{ loginId: string; state: PanelLoginState }> {
    try {
      const { loginId, state } = await this.logins.start(serverUrl, name)
      return { loginId, state: forPanel(state) }
    } catch (e) {
      if (e instanceof UserError) throw e
      const status = (e as { status?: number }).status
      throw new UserError(
        status === 404
          ? 'This Temps server does not support browser sign-in yet. Paste an API token instead.'
          : `Could not start the sign-in: ${(e as Error).message}`,
      )
    }
  }

  async pollLogin(loginId: string): Promise<PanelLoginState> {
    return forPanel(await this.logins.poll(loginId))
  }

  cancelLogin(loginId: string): void {
    this.logins.cancel(loginId)
  }

  async deploy(): Promise<string> {
    return this.service.deploy((await this.context()).ctx)
  }

  async createEnvironment(): Promise<string> {
    return this.service.createBranchEnvironment((await this.context()).ctx)
  }

  async rollback(deploymentId: number): Promise<string> {
    return this.service.rollback((await this.context()).ctx, deploymentId)
  }

  async errors(scope: TempsScope = 'branch'): Promise<TempsErrorItem[]> {
    return this.service.errors((await this.context()).ctx, scope)
  }

  async overview(scope: TempsScope): Promise<TempsOverview> {
    return this.service.overview((await this.context()).ctx, scope)
  }

  /** A quick action: the task goes into the workspace's agent, which has no Temps tools in Orca. */
  async sendTask(kind: TempsTaskKind, scope: TempsScope): Promise<string> {
    const { ctx, workspaceId } = await this.context()
    const agent = await this.requireAgent(workspaceId)
    const task = await this.service.task(ctx, kind, { scope, tools: false, maxChars: PROMPT_MAX })
    return this.deliver(agent, task.prompt)
  }

  /**
   * A quick action that starts a new agent on the task, in a new worktree branched off this one
   * (or in this workspace). The agent is the kind already used here, else Claude. When Orca cannot
   * start one, the task goes to the agent already running instead.
   */
  async startTask(kind: TempsTaskKind, scope: TempsScope, worktree: boolean): Promise<string> {
    const w = await this.host.readContext()
    const { ctx, workspaceId } = await this.context()
    if (!w || !ctx?.branch) throw new UserError('Open a workspace on a git branch first.')
    const task = await this.service.task(ctx, kind, { scope, tools: false, maxChars: PROMPT_MAX })
    const agents = await this.host.listAgents(workspaceId).catch(() => [] as AgentInfo[])
    const agent = agents.find((a) => a.agent)?.agent ?? 'claude'
    if (this.host.launchAgent) {
      try {
        const name = `temps-fix-${slug(task.title.replace(/^Fix:?\s*/, ''))}-${Date.now().toString(36).slice(-4)}`
        const where = await this.host.launchAgent({
          workspace: w,
          agent,
          prompt: task.prompt,
          worktree: worktree ? { name, baseBranch: ctx.branch } : null,
        })
        return `Started ${agent} in ${where} to ${TASK_GOAL[kind]}.`
      } catch (e) {
        const existing = pickAgent(agents)
        if (!existing) throw e instanceof UserError ? e : new UserError(`Orca could not start an agent: ${(e as Error).message}`)
      }
    }
    const existing = pickAgent(agents)
    if (!existing) throw new UserError('No agent is running in this workspace. Start one, then try again.')
    return this.deliver(existing, task.prompt)
  }

  /** Checked before any Temps call, so "no agent" is reported instead of an unrelated API error. */
  private async requireAgent(workspaceId: string | undefined): Promise<Deliverable> {
    const agent = pickAgent(await this.host.listAgents(workspaceId))
    if (!agent) throw new UserError('No agent is running in this workspace. Start one, then try again.')
    return agent
  }

  private async deliver(agent: Deliverable, text: string): Promise<string> {
    const ok = await this.host.sendText(agent.terminalId, asPaste(text))
    if (!ok) throw new UserError('Orca did not accept the text for that terminal.')
    return `Sent to ${agent.title ?? 'the agent'}. Review it and press Enter to submit.`
  }

  async sendError(groupId: number): Promise<string> {
    const { ctx, workspaceId } = await this.context()
    const agent = await this.requireAgent(workspaceId)
    return this.deliver(agent, await this.service.errorMessage(ctx, groupId))
  }

  async sendBuildFailure(): Promise<string> {
    const { ctx, workspaceId } = await this.context()
    const agent = await this.requireAgent(workspaceId)
    return this.deliver(agent, await this.service.buildFailureMessage(ctx))
  }

  // ---- auto-fix ---------------------------------------------------------------

  private fixer: AutoFixer<AutoFixRule & OrcaAutofixRuleValue> | null = null

  private autofixer(): AutoFixer<AutoFixRule & OrcaAutofixRuleValue> | null {
    const store = this.host.autofix
    if (!store || !this.host.startInProject) return null
    this.fixer ??= new AutoFixer<AutoFixRule & OrcaAutofixRuleValue>({
      service: this.service,
      load: store.load,
      save: store.save,
      now: this.host.now,
      tools: false,
      maxChars: PROMPT_MAX,
      launch: (rule, task) =>
        this.host.startInProject!(rule, {
          name: `temps-autofix-${slug(task.title.replace(/^Auto-fix:?\s*/, ''))}-${(this.host.now?.() ?? Date.now()).toString(36).slice(-4)}`,
          baseBranch: task.baseBranch,
          prompt: task.prompt,
        }),
      notify: async (run) => {
        await this.host.notify?.(
          run.ok ? `Temps auto-fix: ${run.project}` : `Temps auto-fix could not run for ${run.project}`,
          run.ok ? `${run.title}. Started an agent in ${run.message}.` : run.message,
        ).catch(() => {})
      },
    })
    return this.fixer
  }

  /** One pass over every rule; the worker calls it on a timer. Never throws. */
  async autofixTick(): Promise<AutoFixRun[]> {
    const fixer = this.autofixer()
    if (!fixer) return []
    const rules = await this.host.autofix!.rules().catch(() => ({}))
    return fixer.tick(Object.entries(rules).map(([key, r]) => ({ ...r, key })))
  }

  async autofix(): Promise<PanelAutofix> {
    const { ctx } = await this.context()
    const { repo } = await this.service.instances(ctx)
    const rules: Record<string, OrcaAutofixRuleValue> = (await this.host.autofix?.rules().catch(() => ({}))) ?? {}
    const rule = repo ? rules[repo] ?? null : null
    const summary = repo && this.autofixer() ? await this.autofixer()!.summary(repo) : { startedToday: 0, runs: [] }
    const w = await this.host.readContext()
    const target = w ? await this.host.findTarget?.(w).catch(() => null) : null
    return { repo, rule, startedToday: summary.startedToday, runs: summary.runs, canStart: !!target?.projectId && !!this.autofixer() }
  }

  /** Turns auto-fix on (from now on), changes its limits, or turns it off, for this repository. */
  async setAutofix(input: { enabled: boolean; environment?: 'production' | 'all'; minEvents?: number; maxPerDay?: number }): Promise<string> {
    const store = this.host.autofix
    if (!store) throw new UserError('This Orca cannot run auto-fix.')
    const { ctx, workspaceId } = await this.context()
    const view = await this.service.status(ctx)
    const { repo } = await this.service.instances(ctx)
    if (!repo || !view.configured || !view.projectSlug || !view.instanceId) throw new UserError('Link this workspace to a Temps project first.')
    const rules = await store.rules()
    if (!input.enabled) {
      delete rules[repo]
      await store.saveRules(rules)
      return 'Auto-fix is off.'
    }
    const existing = rules[repo]
    if (existing) {
      rules[repo] = {
        ...existing,
        environment: input.environment ?? existing.environment,
        minEvents: input.minEvents ?? existing.minEvents,
        maxPerDay: input.maxPerDay ?? existing.maxPerDay,
      }
      await store.saveRules(rules)
      return 'Saved.'
    }
    const w = await this.host.readContext()
    const target = w ? await this.host.findTarget?.(w).catch(() => null) : null
    if (!target?.projectId) throw new UserError('Orca did not say which project this workspace belongs to, so it cannot create worktrees for auto-fix.')
    const agents = await this.host.listAgents(workspaceId).catch(() => [] as AgentInfo[])
    rules[repo] = {
      instanceId: view.instanceId,
      projectSlug: view.projectSlug,
      environment: input.environment ?? 'production',
      minEvents: input.minEvents ?? 3,
      maxPerDay: input.maxPerDay ?? 3,
      since: this.host.now?.() ?? Date.now(),
      ...target,
      agent: agents.find((a) => a.agent)?.agent ?? 'claude',
    }
    await store.saveRules(rules)
    return 'Auto-fix is on. New errors from now on start an agent.'
  }
}
