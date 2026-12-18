// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { PanelAutofix, PanelLoginState } from './core'
import type { TempsErrorItem, TempsInstancesView, TempsOverview, TempsProjectPage, TempsScope, TempsStatusView, TempsTaskKind } from './temps-client/view'

declare module 'orca' {
  interface PluginRequests {
    'temps.status': { output: TempsStatusView }
    'temps.instances': { output: TempsInstancesView }
    'temps.addInstance': { input: { serverUrl: string; token: string; name?: string | null }; output: { message: string } }
    'temps.removeInstance': { input: { id: string }; output: { message: string } }
    'temps.projects': { input: { instanceId: string; page?: number; search?: string }; output: TempsProjectPage }
    'temps.bind': { input: { instanceId: string; projectSlug?: string | null }; output: { message: string } }
    'temps.login.start': { input: { serverUrl: string; name?: string | null }; output: { loginId: string; state: PanelLoginState } }
    'temps.login.poll': { input: { loginId: string }; output: PanelLoginState }
    'temps.login.cancel': { input: { loginId: string }; output: { ok: true } }
    'temps.deploy': { output: { message: string } }
    'temps.createEnvironment': { output: { message: string } }
    'temps.rollback': { input: { deploymentId: number }; output: { message: string } }
    'temps.errors': { input: { scope?: TempsScope }; output: { errors: TempsErrorItem[] } }
    'temps.overview': { input: { scope: TempsScope }; output: TempsOverview }
    /** Pastes a task built from Temps data (fix errors, speed up pages, look into traces, fix the build) into the agent. */
    'temps.sendTask': { input: { kind: TempsTaskKind; scope: TempsScope }; output: { message: string } }
    /** Starts a new agent (in a new worktree, or in this workspace) on a task built from Temps data. */
    'temps.autofix': { output: PanelAutofix }
    'temps.autofix.set': {
      input: { enabled: boolean; environment?: 'production' | 'all'; minEvents?: number; maxPerDay?: number }
      output: { message: string }
    }
    'temps.startTask': { input: { kind: TempsTaskKind; scope: TempsScope; worktree: boolean }; output: { message: string } }
    'temps.sendError': { input: { groupId: number }; output: { message: string } }
    'temps.sendBuildFailure': { output: { message: string } }
  }

  interface PluginPanelEvents {
    /** Posted after a deploy, rollback, sign-in or instance change so every open panel refreshes. */
    'temps.changed': { reason: string }
  }
}
