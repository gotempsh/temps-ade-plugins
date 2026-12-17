// What every ADE panel needs from Temps, independent of the host. Each plugin supplies config
// (server URL, token, optional project slug) and the workspace's branch and checkout path.
import { TempsApiError, TempsClient, phaseOf } from './client'
import { errorHeading, formatBuildFailureForAgent, formatErrorForAgent, phaseLabel, summarize } from './format'
import { slugFromRemote } from './git'
import type { BranchStatus } from './types'
import type { TempsErrorItem, TempsStatusView } from './view'

export interface ServiceConfig {
  serverUrl?: unknown
  projectSlug?: unknown
  token?: string | null
}

export interface ServiceContext {
  branch: string
  /** Checkout directory, to guess the project from its git remote. */
  path: string | null
}

export interface ServiceDeps {
  config(): Promise<ServiceConfig>
  gitRemote(path: string): Promise<string | null>
  fetch?: typeof fetch
  now?: () => number
  /** Where the person fixes settings, e.g. "Settings → Plugins → Temps". */
  settingsHint?: string
}

/** A failure the panel shows as-is. Carries Orca's `action_failed` code. */
export class UserError extends Error {
  readonly code = 'action_failed'
}

interface Resolved {
  client: TempsClient
  ctx: ServiceContext
  projectSlug: string
}
type Unresolved = { problem: string; projectSlug: string | null }

export class TempsService {
  constructor(private readonly deps: ServiceDeps) {}

  private get hint(): string {
    return this.deps.settingsHint ?? 'the plugin settings'
  }

  private async resolve(ctx: ServiceContext | null): Promise<Resolved | Unresolved> {
    const c = await this.deps.config()
    const serverUrl = typeof c.serverUrl === 'string' ? c.serverUrl.trim() : ''
    let projectSlug = typeof c.projectSlug === 'string' && c.projectSlug.trim() ? c.projectSlug.trim() : null
    if (!projectSlug && ctx?.path) projectSlug = slugFromRemote(await this.deps.gitRemote(ctx.path))
    if (!serverUrl) return { problem: `Set your Temps server URL in ${this.hint}.`, projectSlug }
    if (!c.token) return { problem: 'Add a Temps API token.', projectSlug }
    if (!ctx) return { problem: 'Open a workspace to see its Temps preview.', projectSlug }
    if (!projectSlug) return { problem: `Could not tell which Temps project this is. Set "Project slug" in ${this.hint}.`, projectSlug }
    try {
      return { client: new TempsClient({ baseUrl: serverUrl, token: c.token, fetch: this.deps.fetch }), ctx, projectSlug }
    } catch (e) {
      return { problem: (e as Error).message, projectSlug }
    }
  }

  private async require(ctx: ServiceContext | null): Promise<Resolved> {
    const r = await this.resolve(ctx)
    if ('problem' in r) throw new UserError(r.problem)
    return r
  }

  private async branchStatus(r: Resolved): Promise<BranchStatus> {
    return this.wrap(r, () => r.client.getBranchStatus(r.projectSlug, r.ctx.branch))
  }

  private async wrap<T>(r: Resolved, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (e) {
      throw new UserError(describeApiError(e, r.projectSlug, this.hint))
    }
  }

  async status(ctx: ServiceContext | null): Promise<TempsStatusView> {
    const r = await this.resolve(ctx)
    const base: TempsStatusView = {
      configured: false,
      problem: null,
      branch: ctx?.branch ?? null,
      projectSlug: r.projectSlug,
      phase: 'none',
      label: phaseLabel('none'),
      summary: '',
      environmentName: null,
      url: null,
      dashboardUrl: null,
      commit: null,
      commitMessage: null,
      previousDeploymentId: null,
      agentCount: 0,
      checkedAt: this.deps.now?.() ?? Date.now(),
    }
    if ('problem' in r) return { ...base, problem: r.problem }
    base.configured = true

    let s: BranchStatus
    try {
      s = await this.branchStatus(r)
    } catch (e) {
      return { ...base, problem: (e as Error).message }
    }
    return {
      ...base,
      phase: s.phase,
      label: phaseLabel(s.phase),
      summary: summarize(s),
      environmentName: s.environment?.name ?? null,
      url: s.url,
      dashboardUrl: s.dashboardUrl,
      commit: s.latest?.commit_hash?.slice(0, 7) ?? null,
      commitMessage: s.latest?.commit_message?.split('\n')[0] ?? null,
      previousDeploymentId: await this.previousReady(r.client, s),
    }
  }

  private async previousReady(client: TempsClient, s: BranchStatus): Promise<number | null> {
    if (!s.environment || !s.latest) return null
    try {
      const list = await client.listDeployments(s.project.id, { environmentId: s.environment.id, perPage: 10 })
      return list.deployments.find((d) => d.id !== s.latest!.id && phaseOf(d.status) === 'ready')?.id ?? null
    } catch {
      return null
    }
  }

  async deploy(ctx: ServiceContext | null): Promise<string> {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const res = await this.wrap(r, () => r.client.triggerDeploy(s.project.id, { branch: r.ctx.branch, environmentId: s.environment?.id }))
    return res.message || `Deploy of ${r.ctx.branch} started.`
  }

  async rollback(ctx: ServiceContext | null, deploymentId: number): Promise<string> {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const d = await this.wrap(r, () => r.client.rollback(s.project.id, deploymentId))
    return `Rolling back to deployment #${deploymentId} (new deployment #${d.id}).`
  }

  async errors(ctx: ServiceContext | null): Promise<TempsErrorItem[]> {
    const r = await this.resolve(ctx)
    if ('problem' in r) return []
    const s = await this.branchStatus(r)
    const groups = await this.wrap(r, () => r.client.getBranchErrors(s, 15))
    return groups.map((g) => ({ id: g.id, title: errorHeading(g), errorType: g.error_type, count: g.total_count, lastSeen: g.last_seen }))
  }

  /** Markdown for an agent describing one open error, with its latest stack trace. */
  async errorMessage(ctx: ServiceContext | null, groupId: number): Promise<string> {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const group = (await this.wrap(r, () => r.client.getBranchErrors(s, 50))).find((g) => g.id === groupId)
    if (!group) throw new UserError('That error is no longer open on this branch.')
    const events = await r.client.listErrorEvents(s.project.id, groupId, 1).catch(() => null)
    return formatErrorForAgent(s, group, events?.data[0] ?? null)
  }

  /** Markdown for an agent with the failed build step and its log tail. */
  async buildFailureMessage(ctx: ServiceContext | null): Promise<string> {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const failed = await this.wrap(r, () => r.client.getFailedBuildLog(s))
    if (!failed) throw new UserError('The latest deployment on this branch has not failed.')
    return formatBuildFailureForAgent(s, failed.job, failed.log)
  }
}

export function describeApiError(e: unknown, projectSlug: string, hint = 'the plugin settings'): string {
  if (e instanceof UserError) return e.message
  if (e instanceof TempsApiError) {
    if (e.status === 401) return 'Temps rejected the API token. Replace it.'
    if (e.status === 403) return 'This API token cannot access that project.'
    if (e.status === 404 && e.path.startsWith('/projects/by-slug/')) return `No Temps project "${projectSlug}". Set "Project slug" in ${hint}.`
    return `Temps returned ${e.status}: ${e.body.slice(0, 160) || 'no details'}`
  }
  return `Could not reach Temps: ${(e as Error)?.message ?? String(e)}`
}
