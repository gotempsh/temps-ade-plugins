// JSON-only shapes a plugin's server side sends its panel. Type-only, so panels can import them.

export type TempsPhase = 'building' | 'ready' | 'failed' | 'inactive' | 'none'

export interface TempsStatusView {
  /** False until a server URL and token are set; `problem` then says what is missing. */
  configured: boolean
  problem: string | null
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
  /** Last successful deployment before the latest one, for "Roll back". */
  previousDeploymentId: number | null
  /** Agents in this workspace that can receive a message. */
  agentCount: number
  checkedAt: number
}

export interface TempsErrorItem {
  id: number
  title: string
  errorType: string
  count: number
  lastSeen: string
}
