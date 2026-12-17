// Server-side handlers, separate from index.server.ts so tests can drive them without Paseo.
import { execFile } from 'node:child_process'
import { TempsService, describeApiError, UserError, type ServiceContext } from './temps-client/index'

export interface TempsSettingsValues {
  serverUrl: string
  projectSlug: string
  token: string
}

export interface HandlerDeps {
  /** Current settings, or null while they are invalid. */
  readSettings(): Promise<TempsSettingsValues | null>
  gitRemote?(path: string): Promise<string | null>
  fetch?: typeof fetch
  now?: () => number
}

type WorkspaceInput = { branch: string | null; directory: string | null }

const SETTINGS_HINT = 'Settings → Plugins → Temps'

export function gitRemote(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', path, 'remote', 'get-url', 'origin'], { timeout: 3000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim() || null),
    )
  })
}

function toContext(input: WorkspaceInput): ServiceContext | null {
  return input.branch ? { branch: input.branch, path: input.directory } : null
}

/** Paseo shows a thrown error's message; keep it readable and never include the token. */
async function readable<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof UserError) throw new Error(e.message)
    throw new Error(describeApiError(e, '', SETTINGS_HINT))
  }
}

export function createHandlers(deps: HandlerDeps) {
  const service = new TempsService({
    async config() {
      const s = await deps.readSettings()
      return s ? { serverUrl: s.serverUrl, projectSlug: s.projectSlug, token: s.token || null } : {}
    },
    gitRemote: deps.gitRemote ?? gitRemote,
    fetch: deps.fetch,
    now: deps.now,
    settingsHint: SETTINGS_HINT,
  })

  return {
    status: (i: WorkspaceInput) => readable(() => service.status(toContext(i))),
    errors: (i: WorkspaceInput) => readable(async () => ({ errors: await service.errors(toContext(i)) })),
    deploy: (i: WorkspaceInput) => readable(async () => ({ message: await service.deploy(toContext(i)) })),
    rollback: (i: WorkspaceInput & { deploymentId: number }) =>
      readable(async () => ({ message: await service.rollback(toContext(i), i.deploymentId) })),
    errorMessage: (i: WorkspaceInput & { groupId: number }) =>
      readable(async () => ({ text: await service.errorMessage(toContext(i), i.groupId) })),
    buildFailureMessage: (i: WorkspaceInput) => readable(async () => ({ text: await service.buildFailureMessage(toContext(i)) })),
  }
}
