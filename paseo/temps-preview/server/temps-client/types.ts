// Subset of the Temps REST API (see temps/packages/api/openapi.json).
// Only the fields the ADE plugins use are typed; everything else is passed through.

export interface Project {
  id: number;
  slug: string;
  name: string;
  main_branch: string;
  enable_preview_environments: boolean;
  repo_owner?: string | null;
  repo_name?: string | null;
  /** Clone URL of the repository the project deploys, when it deploys from git. */
  git_url?: string | null;
  /** Folder inside the repository the project builds, for monorepos. */
  directory?: string | null;
  /** Framework preset, e.g. "nextjs" or "dockerfile". */
  preset?: string | null;
  /** Last deployment time, milliseconds since the epoch. */
  /** Documented as epoch ms; some servers send an ISO string. */
  last_deployment?: number | string | null;
}

export interface CustomDomain {
  id: number;
  domain: string;
  /** "active", "pending", "failed", ... */
  status: string;
  redirect_to?: string | null;
  branch?: string | null;
  environment?: { id: number; name: string; slug: string } | null;
}

export interface EnvironmentDomain {
  id: number;
  environment_id: number;
  domain: string;
  url: string;
}

export interface TraceSummary {
  trace_id: string;
  root_span_name: string;
  service_name: string;
  duration_ms: number;
  error_count: number;
  span_count: number;
  start_time: string;
  status_code?: string | null;
  deployment_environment?: string | null;
}

export interface Environment {
  id: number;
  project_id: number;
  name: string;
  slug: string;
  main_url: string;
  subdomain: string;
  branch?: string | null;
  is_preview: boolean;
  protected: boolean;
  sleeping: boolean;
  current_deployment_id?: number | null;
  created_at: number;
  updated_at: number;
}

export interface Deployment {
  id: number;
  project_id: number;
  environment_id: number;
  status: string;
  url: string;
  is_current: boolean;
  branch?: string | null;
  commit_hash?: string | null;
  commit_message?: string | null;
  commit_author?: string | null;
  cancelled_reason?: string | null;
  created_at: number;
  started_at?: number | null;
  finished_at?: number | null;
}

export interface DeploymentList {
  deployments: Deployment[];
  total: number;
  page: number;
  per_page: number;
}

export interface DeploymentJob {
  id: number;
  deployment_id: number;
  job_id: string;
  job_type: string;
  name: string;
  status: string;
  log_id: string;
  error_message?: string | null;
  execution_order?: number | null;
}

export interface ErrorGroup {
  id: number;
  project_id: number;
  title: string;
  error_type: string;
  status: string;
  total_count: number;
  first_seen: string;
  last_seen: string;
  environment_id?: number | null;
  deployment_id?: number | null;
  message_template?: string | null;
  affected_users?: number | null;
}

export interface Paginated<T> {
  data: T[];
  pagination: { page: number; page_size: number; total_count: number; total_pages: number };
}

export interface ErrorEvent {
  id: number;
  error_group_id: number;
  timestamp: string;
  created_at: string;
  source?: string | null;
  data?: unknown;
}

export interface TriggerPipelineResponse {
  message: string;
  project_id: number;
  environment_id: number;
  branch?: string | null;
  commit?: string | null;
}

/** Normalized phase used by every UI in this repo. */
export type DeployPhase = "building" | "ready" | "failed" | "inactive" | "none";

export interface BranchStatus {
  project: Project;
  branch: string;
  environment: Environment | null;
  latest: Deployment | null;
  phase: DeployPhase;
  /** URL to open in the browser: the environment URL once something is live. */
  url: string | null;
  /** Link to this deployment in the Temps dashboard. */
  dashboardUrl: string | null;
}
