// Orca-specific worker logic: the shared TempsService plus delivery into an agent's terminal.
// src/worker.ts wires it to Orca; test/core.test.ts to fakes.
import {
  TempsService,
  UserError,
  type ServiceContext,
  type TempsErrorItem,
  type TempsStatusView,
} from './temps-client/index'

export { UserError, describeApiError } from './temps-client/index'

export const TOKEN_SECRET = 'apiToken'
const SETTINGS_HINT = 'Settings → Plugins → Temps Preview'

export interface WorkspaceContext {
  workspaceId?: string
  branch: string
  terminals: { id: string; title?: string }[]
}

export interface AgentInfo {
  terminalId: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  title: string | null
}

/** Everything the core needs from Orca. src/worker.ts implements it. */
export interface CoreHost {
  settings(): Promise<{ serverUrl?: unknown; projectSlug?: unknown }>
  getToken(): Promise<string | null>
  setToken(token: string): Promise<void>
  deleteToken(): Promise<void>
  readContext(): Promise<WorkspaceContext | null>
  /** Path of the workspace checkout, to guess the project from its git remote. */
  workspacePath(workspaceId: string | undefined): Promise<string | null>
  gitRemote(path: string): Promise<string | null>
  listAgents(workspaceId: string | undefined): Promise<AgentInfo[]>
  sendText(terminalId: string, text: string): Promise<boolean>
  fetch?: typeof fetch
  now?: () => number
}

type Deliverable = AgentInfo & { terminalId: string }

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

export class TempsCore {
  private readonly service: TempsService

  constructor(private readonly host: CoreHost) {
    this.service = new TempsService({
      config: async () => ({ ...(await host.settings()), token: await host.getToken() }),
      gitRemote: host.gitRemote,
      fetch: host.fetch,
      now: host.now,
      settingsHint: SETTINGS_HINT,
    })
  }

  private async context(): Promise<{ ctx: ServiceContext | null; workspaceId?: string }> {
    const w = await this.host.readContext()
    if (!w) return { ctx: null }
    return { ctx: { branch: w.branch, path: await this.host.workspacePath(w.workspaceId) }, workspaceId: w.workspaceId }
  }

  async status(): Promise<TempsStatusView> {
    const { ctx, workspaceId } = await this.context()
    const view = await this.service.status(ctx)
    if (!view.configured) return view
    const agents = await this.host.listAgents(workspaceId).catch(() => [])
    return { ...view, agentCount: agents.filter((a) => a.terminalId).length }
  }

  async saveToken(token: string): Promise<void> {
    const t = token.trim()
    if (!t) throw new UserError('The token is empty.')
    await this.host.setToken(t)
  }

  clearToken(): Promise<void> {
    return this.host.deleteToken()
  }

  async deploy(): Promise<string> {
    return this.service.deploy((await this.context()).ctx)
  }

  async rollback(deploymentId: number): Promise<string> {
    return this.service.rollback((await this.context()).ctx, deploymentId)
  }

  async errors(): Promise<TempsErrorItem[]> {
    return this.service.errors((await this.context()).ctx)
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
}
