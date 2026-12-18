// What every ADE panel needs from Temps, independent of the host. Each plugin supplies an
// InstanceStore (its Temps instances, their tokens, and per-repository choices) and the
// workspace's branch and checkout path.
import { TempsApiError, TempsClient, phaseOf, type InsightWindow } from './client'
import { VITAL_NAMES, clipPrompt, errorHeading, formatBuildFailureForAgent, formatErrorDetails, formatErrorForAgent, formatFixTask, formatSpeedTask, formatTracesTask, phaseLabel, rateVital, showVital, summarize, type VitalName } from './format'
import { slugFromRemote } from './git'
import { instanceName, repoKey, upsertInstance, type InstanceStore, type ProjectBinding, type TempsInstance } from './instances'
import type { BranchStatus, ErrorGroup, Project, TraceSummary } from './types'
import type { TempsBreakdown, TempsDeploymentItem, TempsDomain, TempsTraffic, TempsErrorItem, TempsInstancesView, TempsOverview, TempsProjectItem, TempsProjectPage, TempsScope, TempsSetupNeed, TempsStatusView, TempsTaskKind, TempsTraceItem, TempsVital } from './view'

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
const HOUR = 3_600_000

/** Visitors per hour across the window, with hours Temps left out as zero. */
export function fillHours(points: { date: string; count: number }[], start: number, end: number): { at: number; count: number }[] {
  const by = new Map<number, number>()
  for (const p of points) {
    const at = toMillis(p.date)
    if (at) by.set(Math.floor(at / HOUR) * HOUR, (by.get(Math.floor(at / HOUR) * HOUR) ?? 0) + (p.count ?? 0))
  }
  const first = Math.ceil(start / HOUR) * HOUR
  const inside = [...by.keys()].some((at) => at >= first && at <= end)
  // Clocks that disagree with Temps: show the hours as given rather than an empty window.
  if (!inside) return [...by].sort((a, b) => a[0] - b[0]).map(([at, count]) => ({ at, count }))
  const out: { at: number; count: number }[] = []
  for (let at = first; at <= end; at += HOUR) out.push({ at, count: by.get(at) ?? 0 })
  return out
}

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

  async errors(ctx: ServiceContext | null, scope: TempsScope = 'branch'): Promise<TempsErrorItem[]> {
    const r = await this.resolve(ctx)
    if ('problem' in r) return []
    const s = await this.branchStatus(r)
    const { groups } = await this.wrap(r, () => this.openErrors(r, s, scope, 15))
    return groups.map(errorItem)
  }

  /** Unresolved error groups, newest first, for the whole project or only the branch's environment. */
  private async openErrors(r: Resolved, s: BranchStatus, scope: TempsScope, limit: number): Promise<{ groups: ErrorGroup[]; total: number }> {
    if (scope === 'branch' && !s.environment) return { groups: [], total: 0 }
    const page = await r.client.listErrorGroups(s.project.id, {
      environmentId: scope === 'branch' ? s.environment!.id : undefined,
      status: 'unresolved',
      pageSize: limit,
    })
    return { groups: page.data, total: page.pagination?.total_count ?? page.data.length }
  }

  private where(s: BranchStatus, scope: TempsScope): string {
    return scope === 'branch' ? `branch \`${s.branch}\`${s.url ? `, ${s.url}` : ''}` : 'all environments'
  }

  /** A task for a new agent to fix the given open errors (or the newest ten), with their stack traces. */
  async fixTask(
    ctx: ServiceContext | null,
    groupIds: number[] | null,
    opts: { scope?: TempsScope; tools?: boolean; maxChars?: number } = {},
  ): Promise<{ prompt: string; title: string; project: string }> {
    if (groupIds && groupIds.length === 0) throw new UserError('Choose at least one error.')
    const scope = opts.scope ?? 'branch'
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const { groups: open } = await this.wrap(r, () => this.openErrors(r, s, scope, 100))
    const groups = groupIds
      ? groupIds.map((id) => open.find((g) => g.id === id)).filter((g): g is ErrorGroup => !!g)
      : open.slice(0, 10)
    if (groups.length === 0) {
      throw new UserError(groupIds ? 'Those errors are no longer open.' : `No open errors on ${scope === 'branch' ? 'this branch' : s.project.name}.`)
    }
    const details = await Promise.all(
      groups.map(async (g) => {
        const events = await r.client.listErrorEvents(s.project.id, g.id, 1).catch(() => null)
        return formatErrorDetails(g, events?.data[0] ?? null, s.latest?.commit_hash)
      }),
    )
    const first = errorHeading(groups[0]!).slice(0, 60)
    return {
      prompt: formatFixTask(s, details, { tools: opts.tools, where: this.where(s, scope), maxChars: opts.maxChars }),
      title: groups.length === 1 ? `Fix: ${first}` : `Fix ${groups.length} Temps errors`,
      project: s.project.slug,
    }
  }

  /** The prompt behind a quick action: fix errors, speed up pages, investigate traces or fix the build. */
  async task(
    ctx: ServiceContext | null,
    kind: TempsTaskKind,
    opts: { scope?: TempsScope; tools?: boolean; maxChars?: number } = {},
  ): Promise<{ prompt: string; title: string; project: string }> {
    const scope = opts.scope ?? 'branch'
    if (kind === 'errors') return this.fixTask(ctx, null, opts)
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    if (kind === 'build') {
      const failed = await this.wrap(r, () => r.client.getFailedBuildLog(s))
      if (!failed) throw new UserError('The latest deployment on this branch has not failed.')
      return { prompt: formatBuildFailureForAgent(s, failed.job, failed.log, opts.maxChars), title: `Fix the ${s.branch} build`, project: s.project.slug }
    }
    const envId = this.scopeEnv(s, scope)
    if (envId === null) throw new UserError(`There is no Temps environment for ${s.branch} yet.`)
    const w = this.window(1, envId)
    if (kind === 'speed') {
      const [overall, pages] = await Promise.all([
        this.wrap(r, () => r.client.performanceMetrics(s.project.id, w)),
        r.client.pageMetrics(s.project.id, w).catch(() => null),
      ])
      const vitals = p75Vitals(overall)
      const slow = slowPages(pages?.groups ?? [], 8)
      if (vitals.length === 0 && slow.length === 0) throw new UserError('Temps has no page speed data for the last day yet.')
      return {
        prompt: clipPrompt(formatSpeedTask({ project: s.project.name, where: this.where(s, scope), url: null, overall: vitals, pages: slow }, opts), opts.maxChars),
        title: `Speed up ${s.project.name}`,
        project: s.project.slug,
      }
    }
    const [failed, slowest] = await Promise.all([
      this.wrap(r, () => r.client.traceSummaries(s.project.id, { ...w, status: 'error', limit: 8 })),
      this.wrap(r, () => r.client.traceSummaries(s.project.id, { ...w, sortBy: 'duration', limit: 8 })),
    ])
    if (failed.data.length === 0 && slowest.data.length === 0) throw new UserError('Temps recorded no traces in the last day.')
    const brief = (t: TraceSummary) => ({ id: t.trace_id, name: t.root_span_name, service: t.service_name, durationMs: t.duration_ms, errors: t.error_count, spans: t.span_count })
    const spans = await Promise.all(
      failed.data.slice(0, 3).map(async (t) => ({ traceId: t.trace_id, lines: spanLines(await r.client.trace(s.project.id, t.trace_id).catch(() => null)) })),
    )
    return {
      prompt: clipPrompt(formatTracesTask({ project: s.project.name, where: this.where(s, scope), failed: failed.data.map(brief), slowest: slowest.data.map(brief), spans: spans.filter((x) => x.lines.length) }, opts), opts.maxChars),
      title: failed.data.length ? `Fix ${failed.data.length} failing traces` : `Speed up slow requests`,
      project: s.project.slug,
    }
  }

  /** The environment id to filter by: undefined for the whole project, null when the branch has none. */
  private scopeEnv(s: BranchStatus, scope: TempsScope): number | undefined | null {
    if (scope === 'project') return undefined
    return s.environment?.id ?? null
  }

  /**
   * New errors for auto-fix: unresolved groups in the rule's environment, first seen after the rule
   * was turned on, seen at least `minEvents` times and not handled yet. Null when there are none.
   */
  async autofixBatch(
    rule: { instanceId: string; projectSlug: string; environment: 'production' | 'all'; minEvents: number; since: number },
    handled: ReadonlySet<number>,
    opts: { limit?: number; tools?: boolean; maxChars?: number } = {},
  ): Promise<{ prompt: string; title: string; project: string; baseBranch: string; errors: number[] } | null> {
    const instance = (await this.deps.store.list()).find((i) => i.id === rule.instanceId)
    if (!instance) throw new UserError('The Temps instance for auto-fix was removed.')
    const token = await this.deps.store.getToken(instance.id)
    if (!token) throw new UserError(`Sign in to ${instance.name} again.`)
    const client = this.client(instance, token)
    const project = await client.getProjectBySlug(rule.projectSlug)
    let env: { id: number; name: string } | undefined
    if (rule.environment === 'production') {
      const envs = await client.listEnvironments(project.id)
      env = envs.find((e) => !e.is_preview && e.branch === project.main_branch) ?? envs.find((e) => e.slug === 'production')
      if (!env) return null
    }
    const page = await client.listErrorGroups(project.id, { environmentId: env?.id, status: 'unresolved', pageSize: 50 })
    const fresh = page.data
      .filter((g) => !handled.has(g.id) && (toMillis(g.first_seen) ?? 0) >= rule.since && (g.total_count ?? 0) >= rule.minEvents)
      .slice(0, opts.limit ?? 5)
    if (fresh.length === 0) return null
    const status = await client.getBranchStatus(project.slug, project.main_branch)
    const details = await Promise.all(
      fresh.map(async (g) => {
        const events = await client.listErrorEvents(project.id, g.id, 1).catch(() => null)
        return formatErrorDetails(g, events?.data[0] ?? null, status.latest?.commit_hash)
      }),
    )
    const where = env ? `the ${env.name} environment` : 'all environments'
    return {
      prompt: formatFixTask(status, details, {
        tools: opts.tools,
        maxChars: opts.maxChars,
        where,
        intro: `Temps auto-fix started you because ${fresh.length === 1 ? 'a new error appeared' : `${fresh.length} new errors appeared`} on ${where}. You are on a new branch off ${project.main_branch}; nobody is watching, so work it through and leave the result ready for review.`,
      }),
      title: fresh.length === 1 ? `Auto-fix: ${errorHeading(fresh[0]!).slice(0, 60)}` : `Auto-fix ${fresh.length} new Temps errors`,
      project: project.slug,
      baseBranch: project.main_branch,
      errors: fresh.map((g) => g.id),
    }
  }

  /** The project over the last day, like its overview page in Temps. Parts Temps cannot give are null. */
  async overview(ctx: ServiceContext | null, scope: TempsScope = 'project'): Promise<TempsOverview> {
    const r = await this.require(ctx)
    const s = await this.branchStatus(r)
    const base = `${r.client.baseUrl}/projects/${encodeURIComponent(s.project.slug)}`
    const links = {
      project: base,
      analytics: `${base}/analytics`,
      speed: `${base}/speed`,
      traces: `${base}/traces`,
      errors: `${base}/errors`,
      deployments: `${base}/deployments`,
    }
    const envId = this.scopeEnv(s, scope)
    const out: TempsOverview = {
      scope,
      hours: 24,
      projectSlug: s.project.slug,
      projectName: s.project.name,
      projectPreset: projectItem(s.project).preset,
      environmentName: s.environment?.name ?? null,
      links,
      visitors: null,
      topPages: [],
      traffic: null,
      vitals: null,
      slowPages: [],
      errors: null,
      traces: null,
      deployments: [],
    }
    const deployments = (async () => {
      const [list, envs] = await Promise.all([
        r.client.listDeployments(s.project.id, { environmentId: envId ?? undefined, perPage: 5 }),
        r.client.listEnvironments(s.project.id).catch(() => [] as { id: number; name: string }[]),
      ])
      out.deployments = list.deployments.map((d) => deploymentItem(d, envs, `${base}/deployments/${d.id}`))
    })().catch(() => {})
    const errors = this.openErrors(r, s, scope, 5)
      .then(({ groups, total }) => {
        out.errors = { open: total, events: groups.reduce((n, g) => n + (g.total_count ?? 0), 0), top: groups.slice(0, 3).map(errorItem) }
      })
      .catch(() => {})
    if (envId === null) {
      await Promise.all([deployments, errors])
      return out
    }
    const w = this.window(1, envId)
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)
    await Promise.all([
      deployments,
      errors,
      r.client.generalStats(s.project.id, w).then((g) => {
        out.visitors = {
          visitors: num(g.total_unique_visitors),
          pageViews: num(g.total_page_views),
          visits: num(g.total_visits),
          bounceRate: typeof g.avg_bounce_rate === 'number' ? g.avg_bounce_rate : null,
          trend: typeof g.visitors_trend_percentage === 'number' ? g.visitors_trend_percentage : null,
        }
      }, () => {}),
      r.client.pagePaths(s.project.id, w, 5).then((p) => {
        out.topPages = (p.page_paths ?? []).map((x) => ({ path: String(x.page_path ?? ''), views: num(x.page_view_count) })).filter((x) => x.path)
      }, () => {}),
      this.traffic(r.client, s.project.id, w, links.analytics).then((t) => {
        out.traffic = t
      }, () => {}),
      r.client.performanceMetrics(s.project.id, w).then((m) => {
        out.vitals = p75Vitals(m)
      }, () => {}),
      r.client.pageMetrics(s.project.id, w).then((p) => {
        out.slowPages = slowPages(p.groups ?? [], 5)
      }, () => {}),
      Promise.all([
        r.client.traceSummaries(s.project.id, { ...w, limit: 1, includeTotal: true }),
        r.client.traceSummaries(s.project.id, { ...w, status: 'error', limit: 5, includeTotal: true }),
        r.client.traceSummaries(s.project.id, { ...w, sortBy: 'duration', limit: 5 }),
      ]).then(([all, failed, slow]) => {
        const item = (t: TraceSummary): TempsTraceItem => ({
          id: t.trace_id,
          name: t.root_span_name,
          service: t.service_name,
          durationMs: t.duration_ms,
          spans: t.span_count,
          errors: t.error_count,
          startedAt: toMillis(t.start_time),
          url: `${base}/traces/${encodeURIComponent(t.trace_id)}`,
        })
        out.traces = {
          total: all.total ?? all.data.length,
          failing: failed.total ?? failed.data.length,
          failed: failed.data.map(item),
          slowest: slow.data.map(item),
        }
      }, () => {}),
    ])
    return out
  }

  /** Like the analytics page in Temps; null when its counts fail. Breakdowns that fail are left out. */
  private async traffic(client: TempsClient, projectId: number, w: InsightWindow, analytics: string): Promise<TempsTraffic | null> {
    const count = (m: 'visitors' | 'sessions' | 'paths' | 'returning_visitors') => client.uniqueCount(projectId, w, m).then((c) => c.count ?? 0)
    const cards: [TempsBreakdown['key'], string, string, string, string][] = [
      ['pages', 'Top pages', 'pathname', '/', 'pages'],
      ['referrers', 'Referrers', 'referrer_hostname', 'Direct', 'referrers'],
      ['channels', 'Channels', 'channel', 'Unknown', 'channels'],
      ['locations', 'Locations', 'country', 'Unknown', 'locations'],
      ['browsers', 'Browsers', 'browser', 'Unknown', 'browsers'],
      ['devices', 'Devices', 'device_type', 'Unknown', 'devices'],
    ]
    const [visitors, sessions, pages, returning, hourly, ...breakdowns] = await Promise.all([
      count('visitors'),
      count('sessions'),
      count('paths'),
      count('returning_visitors').catch(() => null),
      client.hourlyVisits(projectId, w).catch(() => [] as { date: string; count: number }[]),
      ...cards.map(([key, title, groupBy, empty, path]) =>
        client.propertyBreakdown(projectId, w, groupBy, 5).then(
          (b): TempsBreakdown => {
            const total = b.total || b.items.reduce((n, i) => n + i.count, 0)
            return {
              key,
              title,
              url: path === 'pages' ? `${analytics}/pages` : path === 'locations' ? analytics : `${analytics}/dimensions/${path}`,
              items: [...b.items]
                .sort((a, z) => z.count - a.count)
                .slice(0, 5)
                .map((i) => ({ value: i.value || empty, count: i.count, percentage: total > 0 ? Math.round((i.count / total) * 1000) / 10 : 0 })),
            }
          },
          () => null,
        ),
      ),
    ])
    return {
      visitors,
      sessions,
      pages,
      returning: returning === null ? null : visitors > 0 ? Math.round((returning / visitors) * 100) : 0,
      hourly: fillHours(hourly, Date.parse(w.start), Date.parse(w.end)),
      breakdowns: breakdowns.filter((b): b is TempsBreakdown => !!b && b.items.length > 0),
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

function errorItem(g: ErrorGroup): TempsErrorItem {
  return { id: g.id, title: errorHeading(g), errorType: g.error_type, count: g.total_count, lastSeen: g.last_seen }
}

function deploymentItem(
  d: { id: number; status: string; environment_id: number; branch?: string | null; commit_hash?: string | null; created_at: number; is_current: boolean },
  envs: { id: number; name: string }[],
  url: string,
): TempsDeploymentItem {
  const phase = phaseOf(d.status)
  return {
    id: d.id,
    phase,
    label: phaseLabel(phase),
    environment: envs.find((e) => e.id === d.environment_id)?.name ?? null,
    branch: d.branch ?? null,
    commit: d.commit_hash?.slice(0, 7) ?? null,
    createdAt: toMillis(d.created_at),
    current: d.is_current,
    url,
  }
}

function vitalsOf(m: Record<string, unknown>, suffix: string): TempsVital[] {
  const out: TempsVital[] = []
  for (const name of VITAL_NAMES) {
    const raw = m[`${name.toLowerCase()}${suffix}`] ?? (suffix ? m[name.toLowerCase()] : undefined)
    const value = typeof raw === 'number' ? raw : raw == null ? NaN : Number(raw)
    if (!Number.isFinite(value)) continue
    out.push({ name, value, display: showVital(name, value), rating: rateVital(name as VitalName, value) })
  }
  return out
}

/** Overall vitals at p75 (falls back to the average when a server has no percentiles). */
function p75Vitals(m: Record<string, unknown>): TempsVital[] {
  return vitalsOf(m, '_p75')
}

/** Pages by LCP, worst first. */
function slowPages(groups: Record<string, unknown>[], limit: number): { path: string; vitals: TempsVital[]; events: number }[] {
  return groups
    .map((g) => ({ path: String(g.group_key ?? ''), vitals: vitalsOf(g, ''), events: Number(g.events) || 0, lcp: Number(g.lcp) || 0 }))
    .filter((g) => g.path && g.vitals.length)
    .sort((a, b) => b.lcp - a.lcp)
    .slice(0, limit)
    .map(({ lcp: _lcp, ...g }) => g)
}

/** A trace's spans as indented lines ("name 120 ms ERROR: message"), capped for a prompt. */
function spanLines(trace: Record<string, unknown> | null, max = 40): string[] {
  const spans = Array.isArray(trace?.data) ? (trace!.data as Record<string, unknown>[]) : []
  const children = new Map<string, Record<string, unknown>[]>()
  for (const sp of spans) {
    const parent = String(sp.parent_span_id ?? '')
    children.set(parent, [...(children.get(parent) ?? []), sp])
  }
  const ids = new Set(spans.map((sp) => String(sp.span_id)))
  const roots = spans.filter((sp) => !sp.parent_span_id || !ids.has(String(sp.parent_span_id)))
  const out: string[] = []
  const walk = (sp: Record<string, unknown>, depth: number) => {
    if (out.length >= max) return
    const err = sp.status_code === 'ERROR' ? ` ERROR${sp.status_message ? `: ${String(sp.status_message).slice(0, 200)}` : ''}` : ''
    out.push(`${'  '.repeat(depth)}${String(sp.name)} ${Math.round(Number(sp.duration_ms) || 0)} ms${err}`)
    for (const c of children.get(String(sp.span_id)) ?? []) walk(c, depth + 1)
  }
  roots.forEach((sp) => walk(sp, 0))
  if (spans.length > out.length) out.push(`… ${spans.length - out.length} more spans`)
  return out
}
