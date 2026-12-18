// JSON-only shapes a plugin's server side sends its panel. Type-only, so panels can import them.

export type TempsPhase = 'building' | 'ready' | 'failed' | 'inactive' | 'none'

/** What the person has to fix before the panel can show anything; the panel opens its setup form for it. */
export type TempsSetupNeed = 'server' | 'token' | 'project' | 'workspace' | null

export interface TempsStatusView {
  /** False until a server URL and token are set; `problem` then says what is missing. */
  configured: boolean
  problem: string | null
  /** Which setting `problem` is about, or null when it is not a setup problem. */
  setup: TempsSetupNeed
  /** The Temps instance this workspace resolved to, when there is one. */
  instanceId: string | null
  instanceName: string | null
  branch: string | null
  projectSlug: string | null
  phase: TempsPhase
  label: string
  summary: string
  environmentName: string | null
  url: string | null
  dashboardUrl: string | null
  commit: string | null
  commitMessage: string | null
  /** Every address of the branch's environment: custom domains first, then the ones Temps gives it. */
  domains: TempsDomain[]
  /** False when no Temps environment tracks the branch, so there is nothing to deploy to yet. */
  hasEnvironment: boolean
  /** Whether pushing a branch makes Temps create its preview environment; null when unknown. */
  previewsEnabled: boolean | null
  /** The project's preview settings page in Temps, or null. */
  previewSettingsUrl: string | null
  /** Last successful deployment before the latest one, for "Roll back". */
  previousDeploymentId: number | null
  /** Agents in this workspace that can receive a message. */
  agentCount: number
  checkedAt: number
}

export interface TempsDomain {
  url: string
  /** A domain someone added (not one Temps generated). */
  custom: boolean
  /** Custom domains: "active", "pending", "failed"...; null for Temps' own. */
  status: string | null
  /** Where it redirects, when it is a redirect. */
  redirectTo: string | null
}

export interface TempsErrorItem {
  id: number
  title: string
  errorType: string
  count: number
  lastSeen: string
}

export interface TempsInstanceItem {
  id: string
  name: string
  serverUrl: string
  email: string | null
  minted: boolean
  /** False when its token is missing; the person has to sign in again. */
  signedIn: boolean
}

/** A project as a picker shows it. */
export interface TempsProjectItem {
  slug: string
  name: string
  /** Normalized framework preset ("nextjs", "dockerfile"), or null. */
  preset: string | null
  /** "owner/repo" when the project deploys from a git repository. */
  repo: string | null
  lastDeployedAt: number | null
}

/** One page of an instance's projects, for a picker. */
export interface TempsProjectPage {
  instanceId: string
  search: string
  page: number
  perPage: number
  total: number
  projects: TempsProjectItem[]
}

/** What a setup form shows: every instance, and what this workspace's repository uses. */
export interface TempsInstancesView {
  instances: TempsInstanceItem[]
  /** The repository key bindings are stored under, or null without a workspace. */
  repo: string | null
  /** Projects on any instance that deploy this workspace's git repository (empty without a remote). */
  matches: { instanceId: string; instanceName: string; project: TempsProjectItem }[]
  /** What the plugin found for this workspace, shown so a wrong guess is visible. */
  checkout: string | null
  /** The git remote, without credentials, or null when there is none. */
  remote: string | null
  detectedSlug: string | null
  binding: { instanceId: string; projectSlug: string | null } | null
  activeInstanceId: string | null
  activeProjectSlug: string | null
}

/** Whole project, or only the environment of the workspace's branch. */
export type TempsScope = 'project' | 'branch'

/** A Core Web Vital at p75, rated with Google's thresholds. */
export interface TempsVital {
  name: 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB'
  value: number
  /** "2.1 s", "180 ms", "0.04". */
  display: string
  rating: 'good' | 'fair' | 'poor'
}

export interface TempsDeploymentItem {
  id: number
  phase: TempsPhase
  label: string
  environment: string | null
  branch: string | null
  commit: string | null
  createdAt: number | null
  current: boolean
  url: string
}

/** A trace as a list shows it. */
export interface TempsTraceItem {
  id: string
  name: string
  service: string
  durationMs: number
  spans: number
  errors: number
  startedAt: number | null
  url: string
}

/** One breakdown card on the Temps analytics page: visitors per page, referrer, country... */
export interface TempsBreakdown {
  key: 'pages' | 'referrers' | 'channels' | 'locations' | 'browsers' | 'devices'
  title: string
  items: { value: string; count: number; percentage: number }[]
  url: string
}

/** The analytics page in Temps: unique visitors, sessions and pages, visitors per hour, breakdowns. */
export interface TempsTraffic {
  visitors: number
  sessions: number
  pages: number
  /** Share of visitors seen before the window, in percent. */
  returning: number | null
  hourly: { at: number; count: number }[]
  breakdowns: TempsBreakdown[]
}

/** The project at a glance over the last day, like the overview page in Temps. Each part is null when Temps could not give it. */
export interface TempsOverview {
  scope: TempsScope
  hours: number
  projectSlug: string
  projectName: string
  /** Normalized framework preset, for a logo. */
  projectPreset: string | null
  environmentName: string | null
  links: { project: string; analytics: string; speed: string; traces: string; errors: string; deployments: string }
  visitors: { visitors: number; pageViews: number; visits: number; bounceRate: number | null; trend: number | null } | null
  topPages: { path: string; views: number }[]
  /** The analytics page; null when Temps could not give it. */
  traffic: TempsTraffic | null
  vitals: TempsVital[] | null
  /** The slowest pages by LCP, worst first. */
  slowPages: { path: string; vitals: TempsVital[]; events: number }[]
  errors: { open: number; events: number; top: TempsErrorItem[] } | null
  traces: { total: number; failing: number; slowest: TempsTraceItem[]; failed: TempsTraceItem[] } | null
  deployments: TempsDeploymentItem[]
}

/** What a quick action hands an agent. */
export type TempsTaskKind = 'errors' | 'speed' | 'traces' | 'build'
