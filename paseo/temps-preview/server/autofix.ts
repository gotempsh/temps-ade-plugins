// Auto-fix in Paseo: every two minutes, check each repository that has it on and start an agent,
// in a new worktree off the project's main branch, for errors that are new since it was turned on.
// The rules live in the plugin's settings (the panel writes them); what it did lives in a file.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AutofixRuleValue, AutofixView, TempsSettingsValues } from '../shared/contracts'
import { AutoFixer, emptyAutoFixState, type AutoFixRule, type AutoFixRun, type AutoFixState, type TempsService } from './temps-client/index'
import type { AgentLauncher } from './handlers'
import { slugify } from './handlers'

type Rule = AutoFixRule & AutofixRuleValue

export interface AutofixDeps {
  service: TempsService
  readSettings(): Promise<{ values: TempsSettingsValues } | null>
  /** The Paseo API, once the plugin has seen it (any RPC or agent hook hands it over). */
  paseo(): AgentLauncher | null
  notify?(run: AutoFixRun, workspaceId: string | null): Promise<void>
  stateFile?: string
  now?: () => number
}

export const DEFAULT_STATE_FILE = join(homedir(), '.config', 'temps-ade', 'paseo-autofix.json')

export function fileState(path: string) {
  return {
    async load(): Promise<AutoFixState> {
      try {
        return { ...emptyAutoFixState(), ...JSON.parse(await readFile(path, 'utf8')) }
      } catch {
        return emptyAutoFixState()
      }
    },
    async save(state: AutoFixState): Promise<void> {
      await mkdir(dirname(path), { recursive: true })
      const tmp = `${path}.tmp`
      await writeFile(tmp, JSON.stringify(state), { mode: 0o600 })
      await rename(tmp, path)
    },
  }
}

export function createAutofix(deps: AutofixDeps) {
  const state = fileState(deps.stateFile ?? DEFAULT_STATE_FILE)
  const started = new Map<string, string | null>()
  const fixer = new AutoFixer<Rule>({
    service: deps.service,
    load: state.load,
    save: state.save,
    tools: true,
    now: deps.now,
    async launch(rule, task) {
      const paseo = deps.paseo()
      if (!paseo) throw new Error('Paseo is not reachable from the plugin yet; open the Temps panel once')
      let provider = rule.provider
      if (!provider) {
        const { providers } = await paseo.providers.listAvailable()
        provider = providers.find((p) => p.available)?.provider ?? null
      }
      if (!provider) throw new Error('no agent provider is available in Paseo')
      const branchName = `temps-autofix/${slugify(task.title.replace(/^Auto-fix:?\s*/, ''))}-${(deps.now?.() ?? Date.now()).toString(36).slice(-4)}`
      const ws = await paseo.workspaces.create({
        source: { kind: 'worktree', cwd: rule.cwd, action: 'branch-off', baseBranch: task.baseBranch, branchName },
        agent: {
          config: { provider },
          prompt: task.prompt,
          title: task.title,
          labels: { 'temps.project': task.project, 'temps.autofix': 'true', 'temps.errors': task.errors.join(',') },
          metadata: { 'temps.fix': { project: task.project, branch: task.baseBranch, errors: task.errors, auto: true } },
        },
      })
      started.set(`${rule.key}:${task.errors.join(',')}`, ws.id)
      return `a new worktree on ${branchName}`
    },
    async notify(run, rule) {
      await deps.notify?.(run, started.get(`${rule.key}:${run.errors.join(',')}`) ?? null)
    },
  })

  async function rules(): Promise<Rule[]> {
    const s = await deps.readSettings()
    return Object.entries(s?.values.autofix ?? {}).map(([key, r]) => ({ ...r, key }))
  }

  return {
    /** One pass; never throws. */
    tick: async () => fixer.tick(await rules()),
    async view(repo: string | null): Promise<AutofixView> {
      const s = await deps.readSettings()
      const rule = repo ? s?.values.autofix?.[repo] ?? null : null
      const summary = repo ? await fixer.summary(repo) : { startedToday: 0, handled: 0, runs: [] }
      return { repo, rule, ...summary, ready: deps.paseo() !== null }
    },
  }
}
