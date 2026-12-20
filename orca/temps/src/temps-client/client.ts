import type {
  BranchStatus,
  CustomDomain,
  DeployPhase,
  Deployment,
  DeploymentJob,
  DeploymentList,
  Environment,
  EnvironmentDomain,
  ErrorEvent,
  ErrorGroup,
  Paginated,
  Project,
  TraceSummary,
  TriggerPipelineResponse,
} from "./types";

export interface TempsClientOptions {
  /** Temps server root, e.g. https://temps.example.com (with or without /api). */
  baseUrl: string;
  /** API key (tk_...) or CLI token. */
  token: string;
  /** Injected for hosts that provide their own fetch, and for tests. */
  fetch?: typeof fetch;
}

/** A time window for analytics, performance and traces; ISO 8601 times. */
export interface InsightWindow {
  start: string;
  end: string;
  environmentId?: number;
}

export class TempsApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`Temps API ${status} on ${path}: ${body.slice(0, 200)}`);
    this.name = "TempsApiError";
  }
}

const BUILDING = new Set(["pending", "queued", "running", "building", "built"]);
const READY = new Set(["completed", "deployed"]);
const FAILED = new Set(["failed"]);

export function phaseOf(status: string | undefined | null): DeployPhase {
  if (!status) return "none";
  const s = status.toLowerCase();
  if (BUILDING.has(s)) return "building";
  if (READY.has(s)) return "ready";
  if (FAILED.has(s)) return "failed";
  return "inactive"; // cancelled, stopped, paused, unknown
}

function isFailedJob(status: string | undefined | null): boolean {
  const s = (status ?? "").toLowerCase();
  return s === "failure" || s === "failed" || s === "error";
}

/**
 * Temps stores job logs as JSON lines ({level, message, timestamp, line}).
 * Turn them into plain text; leave non-JSON lines untouched.
 */
export function renderJobLog(raw: string): string {
  return raw
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      if (!l.startsWith("{")) return l;
      try {
        const e = JSON.parse(l);
        if (typeof e?.message !== "string") return l;
        return e.level && e.level !== "info" ? `[${e.level}] ${e.message}` : e.message;
      } catch {
        return l;
      }
    })
    .join("\n");
}

/** Normalize "https://x/" and "https://x/api" to "https://x". */
export function normalizeBaseUrl(url: string): string {
  let u = url.trim().replace(/\/+$/, "");
  if (u.endsWith("/api")) u = u.slice(0, -4);
  if (!/^https?:\/\//.test(u)) throw new Error(`Temps server URL must start with http(s)://, got "${url}"`);
  return u;
}

export class TempsClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: TempsClientOptions) {
    if (!opts.token) throw new Error("Temps API token is required");
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.token = opts.token;
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private async send(method: string, path: string, accept: string, body?: unknown): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new TempsApiError(res.status, path, text);
    return text;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const text = await this.send(method, path, "application/json", body);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  // ---- raw endpoints -------------------------------------------------------

  /** Cheapest call that proves the URL is a Temps server and the token is accepted. */
  async checkAccess(): Promise<void> {
    await this.request("GET", "/projects?page=1&per_page=1");
  }

  /** Revoke this API key (only keys created by browser sign-in can do this). */
  async revokeKey(): Promise<void> {
    await this.send("POST", "/auth/cli/logout", "application/json");
  }

  /** One page of projects, newest Temps allows is 100 per page. */
  listProjects(opts: { page?: number; perPage?: number; search?: string } = {}): Promise<{ projects: Project[]; total: number }> {
    const q = new URLSearchParams({ page: String(opts.page ?? 1), per_page: String(opts.perPage ?? 100) });
    if (opts.search) q.set("search", opts.search);
    return this.request("GET", `/projects?${q}`);
  }

  getProjectBySlug(slug: string): Promise<Project> {
    return this.request("GET", `/projects/by-slug/${encodeURIComponent(slug)}`);
  }

  listCustomDomains(projectId: number): Promise<{ domains: CustomDomain[]; total: number }> {
    return this.request("GET", `/projects/${projectId}/custom-domains`);
  }

  listEnvironmentDomains(projectId: number, envId: number): Promise<EnvironmentDomain[]> {
    return this.request("GET", `/projects/${projectId}/environments/${envId}/domains`);
  }

  // ---- insights (read-only; used by agent tools) ----------------------------

  private query(params: Record<string, string | number | boolean | undefined | null>): string {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
    return q.toString();
  }

  generalStats(projectId: number, w: InsightWindow): Promise<Record<string, unknown>> {
    return this.request("GET", `/analytics/general-stats?${this.query({ start_date: w.start, end_date: w.end, project_ids: projectId, environment_id: w.environmentId })}`);
  }

  pagePaths(projectId: number, w: InsightWindow, limit = 10): Promise<{ page_paths: Record<string, unknown>[]; total_count: number }> {
    return this.request("GET", `/analytics/page-paths?${this.query({ project_id: projectId, start_date: w.start, end_date: w.end, environment_id: w.environmentId, limit })}`);
  }

  /** Distinct visitors, sessions, paths or returning visitors in the window. */
  uniqueCount(projectId: number, w: InsightWindow, metric: "visitors" | "sessions" | "paths" | "returning_visitors"): Promise<{ count: number }> {
    return this.request("GET", `/projects/${projectId}/unique-counts?${this.query({ start_date: w.start, end_date: w.end, environment_id: w.environmentId, metric })}`);
  }

  hourlyVisits(projectId: number, w: InsightWindow): Promise<{ date: string; count: number }[]> {
    return this.request("GET", `/projects/${projectId}/hourly-visits?${this.query({ start_date: w.start, end_date: w.end, environment_id: w.environmentId, aggregation_level: "visitors" })}`);
  }

  /** Visitors grouped by one column (pathname, referrer_hostname, channel, country, browser, device_type...). */
  propertyBreakdown(projectId: number, w: InsightWindow, groupBy: string, limit = 5): Promise<{ items: { value: string; count: number; percentage: number }[]; total: number }> {
    return this.request("GET", `/projects/${projectId}/events/properties/breakdown?${this.query({ start_date: w.start, end_date: w.end, environment_id: w.environmentId, group_by: groupBy, aggregation_level: "visitors", limit })}`);
  }

  analyticsEvents(projectId: number, w: InsightWindow, limit = 10): Promise<Record<string, unknown>[]> {
    return this.request("GET", `/analytics/events?${this.query({ project_id: projectId, start_date: w.start, end_date: w.end, environment_id: w.environmentId, limit })}`);
  }

  performanceMetrics(projectId: number, w: InsightWindow): Promise<Record<string, unknown>> {
    return this.request("GET", `/performance/metrics?${this.query({ project_id: projectId, start_date: w.start, end_date: w.end, environment_id: w.environmentId })}`);
  }

  pageMetrics(projectId: number, w: InsightWindow): Promise<{ groups: Record<string, unknown>[]; total_events: number }> {
    return this.request("GET", `/performance/page-metrics?${this.query({ project_id: projectId, start_date: w.start, end_date: w.end, environment_id: w.environmentId, group_by: "path" })}`);
  }

  traceSummaries(
    projectId: number,
    w: InsightWindow & { status?: "ok" | "error"; minDurationMs?: number; sortBy?: "start_time" | "duration"; limit?: number; includeTotal?: boolean },
  ): Promise<{ data: TraceSummary[]; total?: number | null }> {
    return this.request("GET", `/otel/trace-summaries?${this.query({
      project_id: projectId,
      start_time: w.start,
      end_time: w.end,
      environment_id: w.environmentId,
      status: w.status,
      min_duration_ms: w.minDurationMs,
      sort_by: w.sortBy,
      sort_order: "desc",
      limit: w.limit ?? 20,
      include_total: w.includeTotal,
    })}`);
  }

  trace(projectId: number, traceId: string): Promise<Record<string, unknown>> {
    return this.request("GET", `/otel/traces/${projectId}/${encodeURIComponent(traceId)}`);
  }

  /** A regular (not preview) environment tracking `branch`; Temps keeps it until it is deleted. */
  createEnvironment(projectId: number, input: { name: string; branch: string }): Promise<Environment> {
    return this.request("POST", `/projects/${projectId}/environments`, { name: input.name, branch: input.branch });
  }

  listEnvironments(projectId: number): Promise<Environment[]> {
    return this.request("GET", `/projects/${projectId}/environments`);
  }

  listDeployments(projectId: number, opts: { environmentId?: number; perPage?: number } = {}): Promise<DeploymentList> {
    const q = new URLSearchParams({ page: "1", per_page: String(opts.perPage ?? 10) });
    if (opts.environmentId !== undefined) q.set("environment_id", String(opts.environmentId));
    return this.request("GET", `/projects/${projectId}/deployments?${q}`);
  }

  getDeploymentJobs(projectId: number, deploymentId: number): Promise<{ jobs: DeploymentJob[]; total: number }> {
    return this.request("GET", `/projects/${projectId}/deployments/${deploymentId}/jobs`);
  }

  /** Raw log text for one job of a deployment. */
  getJobLogs(projectId: number, deploymentId: number, jobId: string): Promise<string> {
    return this.send("GET", `/projects/${projectId}/deployments/${deploymentId}/jobs/${encodeURIComponent(jobId)}/logs`, "text/plain");
  }

  triggerDeploy(projectId: number, opts: { branch?: string; environmentId?: number; commit?: string }): Promise<TriggerPipelineResponse> {
    return this.request("POST", `/projects/${projectId}/trigger-pipeline`, {
      branch: opts.branch ?? null,
      environment_id: opts.environmentId ?? null,
      commit: opts.commit ?? null,
    });
  }

  rollback(projectId: number, deploymentId: number): Promise<Deployment> {
    return this.request("POST", `/projects/${projectId}/deployments/${deploymentId}/rollback`);
  }

  wakeEnvironment(projectId: number, envId: number): Promise<unknown> {
    return this.request("POST", `/projects/${projectId}/environments/${envId}/wake`);
  }

  listErrorGroups(projectId: number, opts: { environmentId?: number; status?: string; pageSize?: number } = {}): Promise<Paginated<ErrorGroup>> {
    const q = new URLSearchParams({
      page: "1",
      page_size: String(opts.pageSize ?? 20),
      sort_by: "last_seen",
      sort_order: "desc",
    });
    if (opts.environmentId !== undefined) q.set("environment_id", String(opts.environmentId));
    if (opts.status) q.set("status", opts.status);
    return this.request("GET", `/projects/${projectId}/error-groups?${q}`);
  }

  listErrorEvents(projectId: number, groupId: number, pageSize = 1): Promise<Paginated<ErrorEvent>> {
    return this.request("GET", `/projects/${projectId}/error-groups/${groupId}/events?page=1&page_size=${pageSize}`);
  }

  // ---- composed helpers ----------------------------------------------------

  /** Environment that tracks `branch`: an exact branch match, else production for the main branch. */
  static pickEnvironment(project: Project, envs: Environment[], branch: string): Environment | null {
    const exact = envs.find((e) => e.branch === branch);
    if (exact) return exact;
    if (branch === project.main_branch) {
      return envs.find((e) => !e.is_preview && (e.slug === "production" || e.name.toLowerCase() === "production"))
        ?? envs.find((e) => !e.is_preview)
        ?? null;
    }
    return null;
  }

  async getBranchStatus(projectSlug: string, branch: string): Promise<BranchStatus> {
    const project = await this.getProjectBySlug(projectSlug);
    const envs = await this.listEnvironments(project.id);
    const environment = TempsClient.pickEnvironment(project, envs, branch);

    let latest: Deployment | null = null;
    if (environment) {
      const list = await this.listDeployments(project.id, { environmentId: environment.id, perPage: 5 });
      latest = list.deployments.find((d) => !d.branch || d.branch === branch) ?? list.deployments[0] ?? null;
    }
    const phase = phaseOf(latest?.status);
    const url = environment && (phase === "ready" || environment.current_deployment_id) ? environment.main_url : null;
    return {
      project,
      branch,
      environment,
      latest,
      phase: environment ? phase : "none",
      url,
      dashboardUrl: latest ? `${this.baseUrl}/projects/${project.slug}/deployments/${latest.id}` : null,
    };
  }

  /** Error groups for the branch's environment, newest first. */
  async getBranchErrors(status: BranchStatus, limit = 20): Promise<ErrorGroup[]> {
    if (!status.environment) return [];
    const page = await this.listErrorGroups(status.project.id, {
      environmentId: status.environment.id,
      status: "unresolved",
      pageSize: limit,
    });
    return page.data;
  }

  /** Log text of the first failed job, for "send build failure to agent". */
  async getFailedBuildLog(status: BranchStatus, maxChars = 8000): Promise<{ job: DeploymentJob; log: string } | null> {
    if (!status.latest || status.phase !== "failed") return null;
    const { jobs } = await this.getDeploymentJobs(status.project.id, status.latest.id);
    // Job statuses are pending|waiting|running|success|failure|cancelled. Jobs
    // downstream of the failing one are cancelled with empty logs, so prefer
    // the job that actually failed, then any with an error message.
    const ordered = [...jobs].sort((a, b) => (a.execution_order ?? 0) - (b.execution_order ?? 0));
    const job =
      ordered.find((j) => isFailedJob(j.status)) ??
      ordered.find((j) => j.error_message) ??
      ordered[ordered.length - 1];
    if (!job) return null;
    const log = renderJobLog(await this.getJobLogs(status.project.id, status.latest.id, job.job_id));
    return { job, log: log.length > maxChars ? "…" + log.slice(-maxChars) : log };
  }
}
