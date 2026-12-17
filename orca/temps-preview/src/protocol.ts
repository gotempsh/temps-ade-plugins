// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { TempsErrorItem, TempsStatusView } from './temps-client/view'

declare module 'orca' {
  interface PluginRequests {
    'temps.status': { output: TempsStatusView }
    'temps.saveToken': { input: { token: string }; output: { ok: true } }
    'temps.clearToken': { output: { ok: true } }
    'temps.deploy': { output: { message: string } }
    'temps.rollback': { input: { deploymentId: number }; output: { message: string } }
    'temps.errors': { output: { errors: TempsErrorItem[] } }
    'temps.sendError': { input: { groupId: number }; output: { message: string } }
    'temps.sendBuildFailure': { output: { message: string } }
  }

  interface PluginPanelEvents {
    /** Posted after a deploy, rollback or token change so every open panel refreshes. */
    'temps.changed': { reason: string }
  }
}
