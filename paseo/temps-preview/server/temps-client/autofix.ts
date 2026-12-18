// Auto-fix: watch Temps for new errors and start an agent on them, with limits so it never runs away.
// Hosts (Orca, Paseo) supply where rules and state live, and how an agent is started.
import { UserError, describeApiError, type TempsService } from './service'

export interface AutoFixRule {
  /** The repository key the rule belongs to (as bindings use). */
  key: string
  instanceId: string
  projectSlug: string
  /** Production only (the environment of the main branch), or every environment. */
  environment: 'production' | 'all'
  /** An error must have happened this many times before an agent is started for it. */
  minEvents: number
  /** At most this many agents a day for this rule. */
  maxPerDay: number
  /** Only errors first seen after this (ms): the rule never picks up the old backlog. */
  since: number
}

export interface AutoFixTask {
  prompt: string
  title: string
  project: string
  baseBranch: string
  errors: number[]
}

export interface AutoFixRun {
  at: number
  key: string
  project: string
  errors: number[]
  title: string
  ok: boolean
  message: string
}

export interface AutoFixState {
  /** Error group ids already given to an agent, per rule. */
  handled: Record<string, number[]>
  daily: Record<string, { day: string; count: number }>
  /** After a failure, the rule waits until then. */
  retryAt: Record<string, number>
  runs: AutoFixRun[]
}

export const emptyAutoFixState = (): AutoFixState => ({ handled: {}, daily: {}, retryAt: {}, runs: [] })

export interface AutoFixDeps<R extends AutoFixRule> {
  service: TempsService
  load(): Promise<AutoFixState>
  save(state: AutoFixState): Promise<void>
  /** Starts the agent; resolves to a sentence saying where. */
  launch(rule: R, task: AutoFixTask): Promise<string>
  /** Told after each start or failure, e.g. to show a notification. */
  notify?(run: AutoFixRun, rule: R): void | Promise<void>
  now?: () => number
  /** Agents get the temps_* tools (Paseo) or not (Orca). */
  tools?: boolean
  /** Longest first prompt the agent accepts (Orca: 4096). */
  maxChars?: number
}

export const AUTOFIX_INTERVAL_MS = 2 * 60_000
const RETRY_MS = 15 * 60_000
const BATCH = 5
const KEEP_HANDLED = 500
const KEEP_RUNS = 30

export class AutoFixer<R extends AutoFixRule> {
  private running = false
  constructor(private readonly deps: AutoFixDeps<R>) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** One pass over the rules; returns what it started (or failed to). Never throws. */
  async tick(rules: R[]): Promise<AutoFixRun[]> {
    if (this.running || rules.length === 0) return []
    this.running = true
    const runs: AutoFixRun[] = []
    try {
      const state = { ...emptyAutoFixState(), ...(await this.deps.load().catch(() => emptyAutoFixState())) }
      const now = this.now()
      const day = new Date(now).toISOString().slice(0, 10)
      for (const rule of rules) {
        if ((state.retryAt[rule.key] ?? 0) > now) continue
        const used = state.daily[rule.key]?.day === day ? state.daily[rule.key]!.count : 0
        if (used >= rule.maxPerDay) continue
        const record = (run: Omit<AutoFixRun, 'at' | 'key' | 'project'>) => {
          const full = { at: now, key: rule.key, project: rule.projectSlug, ...run }
          runs.push(full)
          state.runs = [full, ...state.runs].slice(0, KEEP_RUNS)
          return full
        }
        let task: AutoFixTask | null
        try {
          task = await this.deps.service.autofixBatch(rule, new Set(state.handled[rule.key] ?? []), { limit: BATCH, tools: this.deps.tools, maxChars: this.deps.maxChars })
        } catch (e) {
          state.retryAt[rule.key] = now + RETRY_MS
          const run = record({ errors: [], title: 'Could not check Temps', ok: false, message: e instanceof UserError ? e.message : describeApiError(e, rule.projectSlug) })
          await this.deps.notify?.(run, rule)
          continue
        }
        if (!task) continue
        try {
          const where = await this.deps.launch(rule, task)
          state.handled[rule.key] = [...task.errors, ...(state.handled[rule.key] ?? [])].slice(0, KEEP_HANDLED)
          state.daily[rule.key] = { day, count: used + 1 }
          delete state.retryAt[rule.key]
          const run = record({ errors: task.errors, title: task.title, ok: true, message: where })
          await this.deps.notify?.(run, rule)
        } catch (e) {
          state.retryAt[rule.key] = now + RETRY_MS
          const run = record({ errors: task.errors, title: task.title, ok: false, message: `Could not start an agent: ${(e as Error).message}` })
          await this.deps.notify?.(run, rule)
        }
      }
      await this.deps.save(state).catch(() => {})
    } finally {
      this.running = false
    }
    return runs
  }

  /** What a panel shows for one rule. */
  async summary(key: string): Promise<{ startedToday: number; handled: number; runs: AutoFixRun[] }> {
    const state = { ...emptyAutoFixState(), ...(await this.deps.load().catch(() => emptyAutoFixState())) }
    const day = new Date(this.now()).toISOString().slice(0, 10)
    return {
      startedToday: state.daily[key]?.day === day ? state.daily[key]!.count : 0,
      handled: state.handled[key]?.length ?? 0,
      runs: state.runs.filter((r) => r.key === key).slice(0, 5),
    }
  }
}
