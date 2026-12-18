// What every ADE panel needs from Temps, independent of the host. Each plugin supplies an
// InstanceStore (its Temps instances, their tokens, and per-repository choices) and the
// workspace's branch and checkout path.
import { TempsApiError, TempsClient, phaseOf } from './client'
import { errorHeading, formatBuildFailureForAgent, formatErrorDetails, formatErrorForAgent, formatFixTask, phaseLabel, summarize } from './format'
import { slugFromRemote } from './git'
import { instanceName, repoKey, upsertInstance, type InstanceStore, type ProjectBinding, type TempsInstance } from './instances'
import type { BranchStatus, Project } from './types'
import type { TempsDomain, TempsErrorItem, TempsInstancesView, TempsProjectItem, TempsProjectPage, TempsSetupNeed, TempsStatusView } from './view'

export interface ServiceContext {
  branch: string
  /** Checkout directory, to guess the project from its git remote. */
  path: string | null
  /** Key for this workspace's choices when it has neither a git remote nor a known checkout. */
  fallbackKey?: string | null
}

export interface ServiceDeps {
  store: InstanceStore
  gitRemote(path: string): Promise<string | null>
  fetch?: typeof fetch
  now?: () => number
}

/** A failure the panel shows as-is. Carries Orca's `action_failed` code. */
export class UserError extends Error {
  readonly code = 'action_failed'
}

interface Resolved {
  client: TempsClient
  ctx: ServiceContext
  projectSlug: string
  instance: TempsInstance
}
type Unresolved = { problem: string; setup: TempsSetupNeed; projectSlug: string | null; instance: TempsInstance | null }

interface RepoInfo {
  key: string | null
  detectedSlug: string | null
  remote: string | null
}

/** How long "no instance has this project" is remembered before probing the instances again. */
const MISS_TTL_MS = 5 * 60_000
const PROJECTS_TTL_MS = 5 * 60_000

/** "owner/repo", lowercased, from any remote or clone URL form; null when it has no owner. */
/** A timestamp from Temps as epoch milliseconds: servers send ms, seconds, numeric strings or ISO dates. */
export function toMillis(v: unknown): number | null {
  if (v == null || v === '') return null
  const n = typeof v === 'number' ? v : /^\d+(\.\d+)?$/.test(String(v).trim()) ? Number(v) : Date.parse(String(v))
  if (!Number.isFinite(n) || n <= 0) return null
  return n < 1e11 ? n * 1000 : n
}

export function ownerRepo(remote: string | null | undefined): string | null {
  // A local path remote ("/srv/git/shop", "../shop") names no hosted repository.
  if (!remote || /^(\/|\.|file:)/.test(remote.trim())) return null
  const parts = (repoKey(remote, null) ?? '').split('/').filter(Boolean)
  // host/owner/repo (GitLab subgroups add more segments; the last two still name the repository)
  return parts.length >= 3 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : null
}

function projectRepo(p: Project): string | null {
  if (p.repo_owner && p.repo_name) return `${p.repo_owner}/${p.repo_name}`.toLowerCase().replace(/\.git$/, '')
  return ownerRepo(p.git_url)
}

export function projectItem(p: Project): TempsProjectItem {
  return {
    slug: p.slug,
    name: p.name,
    preset: p.preset ? p.preset.toLowerCase().replace(/[^a-z0-9]/g, '') || null : null,
    repo: p.repo_owner && p.repo_name ? `${p.repo_owner}/${p.repo_name}` : null,
    lastDeployedAt: toMillis(p.last_deployment),
  }
}

export class TempsService {
  /** Every project per instance, to match a git remote against; refreshed after PROJECTS_TTL_MS. */
  private readonly projectCache = new Map<string, { at: number; projects: Project[] }>()
  /** Instance found by probing, per repository, for hosts whose store cannot persist bindings. */
  private readonly found = new Map<string, { instanceId: string | null; at: number }>()

  constructor(private readonly deps: ServiceDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private async repo(ctx: ServiceContext | null): Promise<RepoInfo> {
    const remote = ctx?.path ? await this.deps.gitRemote(ctx.path) : null
    return { key: repoKey(remote, ctx?.path ?? null) ?? ctx?.fallbackKey ?? null, detectedSlug: slugFromRemote(remote), remote }
  }

  private client(instance: TempsInstance, token: string): TempsClient {
    return new TempsClient({ baseUrl: instance.serverUrl, token, fetch: this.deps.fetch })
  }

  private async allProjects(instance: TempsInstance, token: string): Promise<Project[]> {
    const hit = this.projectCache.get(instance.id)
    if (hit && this.now() - hit.at < PROJECTS_TTL_MS) return hit.projects
    const client = this.client(instance, token)
    const projects: Project[] = []
    for (let page = 1; page <= 10; page++) {
      const res = await client.listProjects({ page, perPage: 100 })
      projects.push(...res.projects)
      if (res.projects.length < 100 || projects.length >= res.total) break
    }
    this.projectCache.set(instance.id, { at: this.now(), projects })
    return projects
  }

  /** Projects on any instance whose repository is this remote's owner/repo. Unreachable instances are skipped. */
  private async repoMatches(remote: string | null, instances: TempsInstance[]): Promise<{ instance: TempsInstance; project: Project }[]> {
    const want = ownerRepo(remote)
    if (!want) return []
    const found = await Promise.all(
      instances.map(async (instance) => {
        const token = await this.deps.store.getToken(instance.id)
        if (!token) return []
        const projects = await this.allProjects(instance, token).catch(() => [] as Project[])
        return projects.filter((p) => projectRepo(p) === want).map((project) => ({ instance, project }))
      }),
    )
    return found.flat()
  }

  /** The first instance that has the project, remembered per repository. */
  private async probe(key: string | null, slug: string, instances: TempsInstance[]): Promise<TempsInstance | null> {
    const cached = key ? this.found.get(key) : undefined
    if (cached?.instanceId) {
      const hit = instances.find((i) => i.id === cached.instanceId)
      if (hit) return hit
    }
    if (cached && !cached.instanceId && this.now() - cached.at < MISS_TTL_MS) return null
    for (const instance of instances) {
      const token = await this.deps.store.getToken(instance.id)
      if (!token) continue
      try {
        await this.client(instance, token).getProjectBySlug(slug)
        if (key) {
          this.found.set(key, { instanceId: instance.id, at: this.now() })
          await this.deps.store.bind(key, { instanceId: instance.id, projectSlug: null }).catch(() => {})
        }
        return instance
      } catch {
        /* not on this instance, or unreachable: try the next */
      }
    }
    if (key) this.found.set(key, { instanceId: null, at: this.now() })
    return null
  }

  private async resolve(ctx: ServiceContext | null): Promise<Resolved | Unresolved> {
    const instances = await this.deps.store.list()
    const none = { instance: null, projectSlug: null }
    if (instances.length === 0) return { ...none, problem: 'Connect a Temps instance to see this workspace\'s previews.', setup: 'server' }
    if (!ctx) return { ...none, problem: 'Open a workspace to see its Temps preview.', setup: 'workspace' }
    if (!ctx.branch.trim()) {
      return {
        ...none,
        problem: 'Could not tell which git branch this workspace is on, so there is no preview to show. Check out a branch, then refresh.',
        setup: 'workspace',
      }
    }

    const { key, detectedSlug, remote } = await this.repo(ctx)
    let binding: ProjectBinding | undefined = key ? (await this.deps.store.bindings())[key] : undefined
    // Not linked yet: find the project that deploys this repository, and link it when there is just one.
    if (!binding && remote) {
      const matches = await this.repoMatches(remote, instances)
      if (matches.length === 1) {
        const m = matches[0]!
        binding = { instanceId: m.instance.id, projectSlug: m.project.slug }
        if (key) await this.deps.store.bind(key, binding).catch(() => {})
      } else if (matches.length > 1) {
        return {
          ...none,
          setup: 'project',
          problem: `${matches.length} Temps projects deploy ${ownerRepo(remote)}. Choose the one for this workspace.`,
        }
      }
    }
    const projectSlug = binding?.projectSlug || detectedSlug
    let instance = binding ? instances.find((i) => i.id === binding.instanceId) ?? null : null
    if (!instance && instances.length === 1) instance = instances[0] ?? null
    if (!instance && projectSlug) instance = await this.probe(key, projectSlug, instances)

    if (!instance) {
      return {
        instance: null,
        projectSlug,
        setup: 'project',
        problem: projectSlug
          ? `None of your Temps instances has a project "${projectSlug}". Choose the instance and project for this repository.`
          : 'Choose the Temps instance and project for this repository.',
      }
    }
    const token = await this.deps.store.getToken(instance.id)
    if (!token) return { instance, projectSlug, setup: 'token', problem: `Sign in to ${instance.name} again.` }
    if (!projectSlug) {
      return { instance, projectSlug, setup: 'project', problem: `Could not tell which project on ${instance.name} this repository deploys to. Choose it.` }
    }
    return { client: this.client(instance, token), ctx, projectSlug, instance }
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
      throw new UserError(describeApiError(e, r.projectSlug, r.instance.name))
    }
  }

  // ---- instances ------------------------------------------------------------

  /** True once at least one Temps instance is connected. */
  async hasInstances(): Promise<boolean> {
    return (await this.deps.store.list()).length > 0
  }

  /** Instances (without tokens) and what this workspace's repository uses, for a setup form. */
  async instances(ctx: ServiceContext | null): Promise<TempsInstancesView> {
    const list = await this.deps.store.list()
    const r = await this.resolve(ctx)
    const { key, detectedSlug, remote } = await this.repo(ctx)
    const binding = key ? (await this.deps.store.bindings())[key] ?? null : null
    const matches = remote ? await this.repoMatches(remote, list) : []
    return {
      matches: matches.map((m) => ({ instanceId: m.instance.id, instanceName: m.instance.name, project: projectItem(m.project) })),
      checkout: ctx?.path ?? null,
      remote: remote ? repoKey(remote, null) : null,
      instances: await Promise.all(list.map(async (i) => ({ ...i, signedIn: !!(await this.deps.store.getToken(i.id)) }))),
      repo: key,
      detectedSlug,
      binding,
      activeInstanceId: r.instance?.id ?? null,
      activeProjectSlug: r.projectSlug,
    }
  }

  /** Add an instance with a pasted API key, after checking Temps accepts it. */
  async addInstance(input: { serverUrl: string; token: string; name?: string | null }): Promise<TempsInstance> {
    const token = input.token.trim()
    if (!token) throw new UserError('Paste an API token, or sign in with the browser instead.')
    let client: TempsClient
    try {
      client = new TempsClient({ baseUrl: input.serverUrl, token, fetch: this.deps.fetch })
    } catch (e) {
      throw new UserError((e as Error).message)
    }
    const where = instanceName(client.baseUrl)
    try {
      await client.checkAccess()
    } catch (e) {
      if (e instanceof TempsApiError && e.status === 401) throw new UserError(`${where} rejected that API token. Check it, or sign in with the browser.`)
      throw new UserError(describeApiError(e, '', where))
    }
    this.found.clear()
    return upsertInstance(this.deps.store, { serverUrl: client.baseUrl, token, name: input.name })
  }

  /** One page of an instance's projects, optionally filtered by Temps' own search. */
  async projects(instanceId: string, opts: { page?: number; perPage?: number; search?: string } = {}): Promise<TempsProjectPage> {
    const instance = (await this.deps.store.list()).find((i) => i.id === instanceId)
    if (!instance) throw new UserError('That Temps instance was removed.')
    const token = await this.deps.store.getToken(instance.id)
    if (!token) throw new UserError(`Sign in to ${instance.name} again.`)
    const page = Math.max(1, Math.floor(opts.page ?? 1))
    const perPage = Math.min(100, Math.max(1, Math.floor(opts.perPage ?? 8)))
    const search = opts.search?.trim() ?? ''
    try {
      const res = await this.client(instance, token).listProjects({ page, perPage, search: search || undefined })
      return {
        instanceId,
        search,
        page,
        perPage,
        total: res.total,
        projects: res.projects.map(projectItem),
      }
    } catch (e) {
      throw new UserError(describeApiError(e, '', instance.name))
    }
  }

  /** Remove an instance and its token. A key the plugin minted through sign-in is revoked first. */
  async removeInstance(id: string): Promise<void> {
    const list = await this.deps.store.list()
    const instance = list.find((i) => i.id === id)
    if (!instance) return
    const token = await this.deps.store.getToken(id)
    if (instance.minted && token) await this.client(instance, token).revokeKey().catch(() => {})
    await this.deps.store.deleteToken(id)
    await this.deps.store.save(list.filter((i) => i.id !== id))
    const bindings = await this.deps.store.bindings()
    for (const [repo, b] of Object.entries(bindings)) if (b.instanceId === id) await this.deps.store.bind(repo, null)
    this.found.clear()
  }

  /**
   * Choose the instance and project for this workspace's repository. The project is checked on
   * that instance first; an empty slug means "guess it from the git remote".
   */
  async bindRepository(ctx: ServiceContext | null, input: { instanceId: string; projectSlug?: string | null }): Promise<string> {
    const { key, detectedSlug } = await this.repo(ctx)
    if (!key) throw new UserError('Open a workspace first.')
    const instance = (await this.deps.store.list()).find((i) => i.id === input.instanceId)
    if (!instance) throw new UserError('That Temps instance is no longer configured.')
    const token = await this.deps.store.getToken(instance.id)
    if (!token) throw new UserError(`Sign in to ${instance.name} first.`)
    const explicit = input.projectSlug?.trim() || null
    const slug = explicit || detectedSlug
    if (!slug) throw new UserError('Enter the project slug: it could not be guessed from the git remote.')
    let name: string
    try {
      name = (await this.client(instance, token).getProjectBySlug(slug)).name ?? slug
    } catch (e) {
      throw new UserError(describeApiError(e, slug, instance.name))
    }
    this.found.delete(key)
    await this.deps.store.bind(key, { instanceId: instance.id, projectSlug: explicit })
    return `This repository now uses ${name} on ${instance.name}.`
  }

  async status(ctx: ServiceContext | null): Promise<TempsStatusView> {
    const r = await this.resolve(ctx)
    const base: TempsStatusView = {
      configured: false,
      problem: null,
      setup: null,
      instanceId: null,
      instanceName: null,
      branch: ctx?.branch ?? null,
      projectSlug: r.projectSlug,
      phase: 'none',
      label: phaseLabel('none'),
      summary: '',
      environmentName: null,
      url: null,
      dashboardUrl: null,
      domains: [],
      hasEnvironment: false,
      previewsEnabled: null,
      previewSettingsUrl: null,
      commit: null,
      commitMessage: null,
      previousDeploymentId: null,
      agentCount: 0,
      checkedAt: this.deps.now?.() ?? Date.now(),
    }
    base.instanceId = r.instance?.id ?? null
    base.instanceName = r.instance?.name ?? null
    if ('problem' in r) return { ...base, problem: r.problem, setup: r.setup }
    base.configured = true

    let s: BranchStatus
    try {
      s = await r.client.getBranchStatus(r.projectSlug, r.ctx.branch)
    } catch (e) {
      return { ...base, problem: describeApiError(e, r.projectSlug, r.instance.name), setup: setupFor(e) }
    }
    return {
      ...base,
      phase: s.phase,
      label: phaseLabel(s.phase),
      summary: summarize(s),
      environmentName: s.environment?.name ?? null,
      url: s.url,
      dashboardUrl: s.dashboardUrl,
      domains: await this.domains(r.client, s),
      hasEnvironment: s.environment !== null,
      previewsEnabled: s.project.enable_preview_environments ?? null,
      previewSettingsUrl: `${r.client.baseUrl}/projects/${encodeURIComponent(s.project.slug)}/settings/delivery?section=previews`,
      commit: s.latest?.commit_hash?.slice(0, 7) ?? null,
      commitMessage: s.latest?.commit_message?.split('\n')[0] ?? null,
      previousDeploymentId: await this.previousReady(r.client, s),
    }
  }

  /** Custom domains of the environment (active first), then its Temps domains; failures leave a list out. */
  private async domains(client: TempsClient, s: BranchStatus): Promise<TempsDomain[]> {
    const env = s.environment
    if (!env) return []
    const [custom, own] = await Promise.all([
      client.listCustomDomains(s.project.id).then((r) => r.domains, () => []),
      client.listEnvironmentDomains(s.project.id, env.id).catch(() => []),
    ])
    const rank = (status: string) => (status === 'active' ? 0 : status === 'pending' ? 1 : 2)
    const out: TempsDomain[] = []
    const seen = new Set<string>()
    const add = (d: TempsDomain) => {
      const host = d.url.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase()
      if (!host || seen.has(host)) return
      seen.add(host)
      out.push(d)
    }
    custom
      .filter((d) => d.environment?.id === env.id)
      .sort((a, b) => rank(a.status) - rank(b.status) || a.domain.localeCompare(b.domain))
      .forEach((d) => add({ url: `https://${d.domain}`, custom: true, status: d.status, redirectTo: d.redirect_to ?? null }))
    if (env.main_url) add({ url: env.main_url, custom: false, status: null, redirectTo: null })
    own.forEach((d) => add({ url: d.url, custom: false, status: null, redirectTo: null }))
    return out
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
    if (!s.environment) {
      throw new UserError(
        s.project.enable_preview_environments
          ? `No environment tracks ${r.ctx.branch} yet. Push the branch and Temps creates its preview, or create an environment for it.`
          : `No environment tracks ${r.ctx.branch}, and preview environments are off for ${s.project.name}. Turn them on, or create an environment for this branch.`,
      )
    }
    const env = s.environment
    const res = await this.wrap(r, () => r.client.triggerDeploy(s.project.id, { branch: r.ctx.branch, environmentId: env.id }))
    return res.message || `Deploy of ${r.ctx.branch} started.`
  }

  /**
   * Create a regular environment that tracks this branch and deploy it. Unlike a preview, Temps
   * keeps it (and deploys every push to the branch) until someone deletes it.
   */
  async createBranchEnvironment(ctx: ServiceContext | null): Promise<string> {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    if (s.environment) throw new UserError(`${s.environment.name} already tracks ${r.ctx.branch}.`)
    const name = environmentName(r.ctx.branch)
    const env = await this.wrap(r, () => r.client.createEnvironment(s.project.id, { name, branch: r.ctx.branch }))
    await this.wrap(r, () => r.client.triggerDeploy(s.project.id, { branch: r.ctx.branch, environmentId: env.id }))
    return `Created the ${env.name} environment for ${r.ctx.branch} and started its first deploy.`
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

  /** A task for a new agent to fix the given open errors, with their stack traces. */
  async fixTask(ctx: ServiceContext | null, groupIds: number[]): Promise<{ prompt: string; title: string; project: string }> {
    if (groupIds.length === 0) throw new UserError('Choose at least one error.')
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const open = await this.wrap(r, () => r.client.getBranchErrors(s, 100))
    const groups = groupIds.map((id) => open.find((g) => g.id === id)).filter((g): g is NonNullable<typeof g> => !!g)
    if (groups.length === 0) throw new UserError('Those errors are no longer open on this branch.')
    const details = await Promise.all(
      groups.map(async (g) => {
        const events = await r.client.listErrorEvents(s.project.id, g.id, 1).catch(() => null)
        return formatErrorDetails(g, events?.data[0] ?? null, s.latest?.commit_hash)
      }),
    )
    const first = errorHeading(groups[0]!).slice(0, 60)
    return {
      prompt: formatFixTask(s, details),
      title: groups.length === 1 ? `Fix: ${first}` : `Fix ${groups.length} Temps errors`,
      project: s.project.slug,
    }
  }

  // ---- insights for agents ---------------------------------------------------

  private window(days: number, environmentId?: number) {
    const end = new Date(this.now())
    const start = new Date(end.getTime() - Math.min(Math.max(days, 1 / 24), 90) * 86_400_000)
    return { start: start.toISOString(), end: end.toISOString(), environmentId }
  }

  /** Visitors, page views, top pages and events over the last `days` days (project-wide unless `branchOnly`). */
  async analytics(ctx: ServiceContext | null, opts: { days?: number; branchOnly?: boolean } = {}) {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const w = this.window(opts.days ?? 7, opts.branchOnly ? s.environment?.id : undefined)
    const [stats, pages, events] = await Promise.all([
      this.wrap(r, () => r.client.generalStats(s.project.id, w)),
      r.client.pagePaths(s.project.id, w, 10).catch(() => null),
      r.client.analyticsEvents(s.project.id, w, 10).catch(() => null),
    ])
    return { project: s.project.slug, window: w, stats, topPages: pages?.page_paths ?? [], topEvents: events ?? [] }
  }

  /** Core Web Vitals overall and per page, worst LCP first. */
  async performance(ctx: ServiceContext | null, opts: { days?: number; branchOnly?: boolean } = {}) {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const w = this.window(opts.days ?? 7, opts.branchOnly ? s.environment?.id : undefined)
    const [overall, pages] = await Promise.all([
      this.wrap(r, () => r.client.performanceMetrics(s.project.id, w)),
      r.client.pageMetrics(s.project.id, w).catch(() => null),
    ])
    const byLcp = [...(pages?.groups ?? [])].sort((a, b) => Number(b.lcp ?? 0) - Number(a.lcp ?? 0)).slice(0, 15)
    return { project: s.project.slug, window: w, overall, pages: byLcp }
  }

  /** Recent traces: failing ones, slow ones, or the latest. */
  async traces(
    ctx: ServiceContext | null,
    opts: { hours?: number; status?: 'ok' | 'error'; minDurationMs?: number; sortBy?: 'start_time' | 'duration'; limit?: number; branchOnly?: boolean } = {},
  ) {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const w = this.window((opts.hours ?? 24) / 24, opts.branchOnly ? s.environment?.id : undefined)
    const res = await this.wrap(r, () =>
      r.client.traceSummaries(s.project.id, { ...w, status: opts.status, minDurationMs: opts.minDurationMs, sortBy: opts.sortBy, limit: Math.min(opts.limit ?? 20, 100) }),
    )
    return { project: s.project.slug, window: w, traces: res.data, total: res.total ?? null }
  }

  /** Every span of one trace. */
  async trace(ctx: ServiceContext | null, traceId: string) {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    return this.wrap(r, () => r.client.trace(s.project.id, traceId))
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

/** Which setting an API failure points at, so the panel can open its setup form there. */
export function setupFor(e: unknown): TempsSetupNeed {
  if (e instanceof TempsApiError) {
    if (e.status === 401) return 'token'
    if (e.status === 404 && e.path.startsWith('/projects/by-slug/')) return 'project'
    return null
  }
  return e instanceof UserError ? null : 'server'
}

/** `where` names the instance, e.g. "temps.example.com". */
/** The `detail` (or `title`) of a Temps problem+json body, or null when the body is not one. */
function problemDetail(body: string): string | null {
  try {
    const p = JSON.parse(body) as { detail?: unknown; title?: unknown }
    const text = typeof p.detail === 'string' && p.detail ? p.detail : typeof p.title === 'string' ? p.title : null
    return text ? (/[.!?]$/.test(text) ? text : `${text}.`) : null
  } catch {
    return null
  }
}

/** An environment name for a branch, as Temps names previews: lowercase, dashes, at most 40. */
export function environmentName(branch: string): string {
  const slug = branch.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
  if (!slug) throw new UserError(`"${branch}" cannot name an environment.`)
  return slug
}

export function describeApiError(e: unknown, projectSlug: string, where = 'Temps'): string {
  if (e instanceof UserError) return e.message
  if (e instanceof TempsApiError) {
    if (e.status === 401) return `${where} rejected the API token. Sign in again.`
    if (e.status === 403) return `This API token cannot access that project on ${where}.`
    if (e.status === 404 && e.path.startsWith('/projects/by-slug/')) return `${where} has no project "${projectSlug}". Choose the project for this repository.`
    const detail = problemDetail(e.body)
    if (detail) return `${where}: ${detail}`
    return `${where} returned ${e.status}${e.body ? `: ${e.body.slice(0, 160)}` : ''}`
  }
  return `Could not reach Temps: ${(e as Error)?.message ?? String(e)}`
}
