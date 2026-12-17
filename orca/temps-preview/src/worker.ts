// The plugin's worker: Orca runs it in Node on the Orca host. It owns the network calls and the
// API token, which never reaches the panel. Bundled to dist/worker.mjs (see package.json).
import { execFile } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import { TOKEN_SECRET, TempsCore, UserError, describeApiError, type CoreHost } from './core'
import './protocol'

function gitRemote(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', path, 'remote', 'get-url', 'origin'], { timeout: 3000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim() || null),
    )
  })
}

export function orcaHost(orca: OrcaWorkerApi): CoreHost {
  return {
    settings: () => orca.settings.get(),
    getToken: () => orca.secrets.get(TOKEN_SECRET),
    setToken: (t) => orca.secrets.set(TOKEN_SECRET, t),
    deleteToken: () => orca.secrets.delete(TOKEN_SECRET),
    readContext: () => orca.host.call('workspace.readContext'),
    async workspacePath(workspaceId) {
      if (!workspaceId) return null
      const { workspaces } = await orca.host.call('workspace.list')
      return workspaces.find((w) => w.id === workspaceId)?.path ?? null
    },
    gitRemote,
    async listAgents(workspaceId) {
      const { agents } = await orca.host.call('agents.list', workspaceId ? { workspaceId } : {})
      return agents
    },
    async sendText(terminalId, text) {
      const { accepted } = await orca.host.call('terminal.sendText', { terminalId, text, enter: false })
      return accepted
    },
  }
}

/** Errors a panel should show as-is carry Orca's `action_failed` code. */
function guard<T>(orca: OrcaWorkerApi, fn: () => Promise<T>): Promise<T> {
  return fn().catch((e) => {
    if (e instanceof UserError) throw e
    orca.log(`temps-preview: ${(e as Error)?.stack ?? e}`)
    throw Object.assign(new Error(describeApiError(e, '', 'Settings → Plugins → Temps Preview')), { code: 'action_failed' })
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  const core = new TempsCore(orcaHost(orca))
  const changed = (reason: string) => orca.panels.post('temps.changed', { reason })

  orca.panels.handle('temps.status', () => guard(orca, () => core.status()))
  orca.panels.handle('temps.errors', () => guard(orca, async () => ({ errors: await core.errors() })))
  orca.panels.handle('temps.saveToken', ({ token }) =>
    guard(orca, async () => {
      await core.saveToken(token)
      changed('token')
      return { ok: true as const }
    }),
  )
  orca.panels.handle('temps.clearToken', () =>
    guard(orca, async () => {
      await core.clearToken()
      changed('token')
      return { ok: true as const }
    }),
  )
  orca.panels.handle('temps.deploy', () =>
    guard(orca, async () => {
      const message = await core.deploy()
      changed('deploy')
      return { message }
    }),
  )
  orca.panels.handle('temps.rollback', ({ deploymentId }) =>
    guard(orca, async () => {
      const message = await core.rollback(deploymentId)
      changed('rollback')
      return { message }
    }),
  )
  orca.panels.handle('temps.sendError', ({ groupId }) => guard(orca, async () => ({ message: await core.sendError(groupId) })))
  orca.panels.handle('temps.sendBuildFailure', () => guard(orca, async () => ({ message: await core.sendBuildFailure() })))
}
