// Contracts both sides import: settings and RPCs, validated by Paseo on each side.
import { defineRpc, defineSettings } from '@getpaseo/plugin'
import { z } from 'zod'

export const instanceRecord = z.object({
  id: z.string(),
  name: z.string(),
  serverUrl: z.string(),
  email: z.string().nullable().default(null),
  /** Created by browser sign-in, so removing the instance revokes the key. */
  minted: z.boolean().default(false),
  /** Only the plugin's server side sends it, and only to that Temps server. */
  token: z.string().default(''),
})
export type InstanceRecord = z.infer<typeof instanceRecord>

export const projectBinding = z.object({ instanceId: z.string(), projectSlug: z.string().nullable() })

/** Auto-fix for one repository: start an agent when new errors come in. Off unless turned on here. */
export const autofixRule = z.object({
  instanceId: z.string(),
  projectSlug: z.string(),
  environment: z.enum(['production', 'all']).default('production'),
  minEvents: z.number().int().min(1).max(1000).default(3),
  maxPerDay: z.number().int().min(1).max(20).default(3),
  /** Only errors first seen after this (ms since the epoch). */
  since: z.number(),
  /** A checkout of the repository; new worktrees branch off the project's main branch from it. */
  cwd: z.string(),
  /** "provider" or "provider/model"; null picks an available one. */
  provider: z.string().nullable().default(null),
})
export type AutofixRuleValue = z.infer<typeof autofixRule>

/**
 * Host-scoped: shared by your clients for this daemon. Several Temps instances, and per repository
 * (keyed by its git remote) which instance and project it uses when that was chosen.
 */
export const tempsSettings = defineSettings({
  id: 'temps',
  scope: 'host',
  version: 2,
  schema: z.object({
    instances: z.array(instanceRecord).default([]),
    bindings: z.record(z.string(), projectBinding).default({}),
    autofix: z.record(z.string(), autofixRule).default({}),
  }),
  // Version 1 held one server URL and token: it becomes the first instance.
  migrate(values, fromVersion) {
    if (fromVersion !== 1 || !values || typeof values !== 'object') return values
    const v = values as { serverUrl?: string; token?: string }
    const serverUrl = v.serverUrl?.trim()
    if (!serverUrl || !v.token?.trim()) return { instances: [], bindings: {}, autofix: {} }
    let name = serverUrl
    try {
      name = new URL(serverUrl).host
    } catch {
      /* keep the URL as the name */
    }
    return { instances: [{ id: 'default', name, serverUrl, email: null, minted: false, token: v.token.trim() }], bindings: {}, autofix: {} }
  },
})
export type TempsSettingsValues = z.infer<typeof tempsSettings.schema>

/** Which checkout the panel is showing. The client reads it from the workspace snapshot. */
const workspaceInput = z.object({
  branch: z.string().nullable(),
  directory: z.string().nullable(),
})

const phase = z.enum(['building', 'ready', 'failed', 'inactive', 'none'])

export const statusView = z.object({
  configured: z.boolean(),
  problem: z.string().nullable(),
  setup: z.enum(['server', 'token', 'project', 'workspace']).nullable(),
  instanceId: z.string().nullable(),
  instanceName: z.string().nullable(),
  branch: z.string().nullable(),
  projectSlug: z.string().nullable(),
  phase,
  label: z.string(),
  summary: z.string(),
  environmentName: z.string().nullable(),
  url: z.string().nullable(),
  dashboardUrl: z.string().nullable(),
  commit: z.string().nullable(),
  commitMessage: z.string().nullable(),
  domains: z.array(z.object({ url: z.string(), custom: z.boolean(), status: z.string().nullable(), redirectTo: z.string().nullable() })),
  hasEnvironment: z.boolean(),
  previewsEnabled: z.boolean().nullable(),
  previewSettingsUrl: z.string().nullable(),
  previousDeploymentId: z.number().int().nullable(),
  agentCount: z.number().int(),
  checkedAt: z.number(),
})
export type StatusView = z.infer<typeof statusView>

export const errorItem = z.object({
  id: z.number().int(),
  title: z.string(),
  errorType: z.string(),
  count: z.number().int(),
  lastSeen: z.string(),
})
export type ErrorItem = z.infer<typeof errorItem>

const message = z.object({ message: z.string() })
const text = z.object({ text: z.string() })

export const statusRpc = defineRpc({ name: 'temps.status', input: workspaceInput, output: statusView })
export const scope = z.enum(['project', 'branch'])
export const errorsRpc = defineRpc({
  name: 'temps.errors',
  input: workspaceInput.extend({ scope: scope.optional() }),
  output: z.object({ errors: z.array(errorItem) }),
})

const vital = z.object({
  name: z.enum(['LCP', 'INP', 'CLS', 'FCP', 'TTFB']),
  value: z.number(),
  display: z.string(),
  rating: z.enum(['good', 'fair', 'poor']),
})
const traceItem = z.object({
  id: z.string(),
  name: z.string(),
  service: z.string(),
  durationMs: z.number(),
  spans: z.number(),
  errors: z.number(),
  startedAt: z.number().nullable(),
  url: z.string(),
})
export const overviewView = z.object({
  scope,
  hours: z.number(),
  projectSlug: z.string(),
  projectName: z.string(),
  projectPreset: z.string().nullable(),
  environmentName: z.string().nullable(),
  links: z.object({ project: z.string(), analytics: z.string(), speed: z.string(), traces: z.string(), errors: z.string(), deployments: z.string() }),
  visitors: z
    .object({ visitors: z.number(), pageViews: z.number(), visits: z.number(), bounceRate: z.number().nullable(), trend: z.number().nullable() })
    .nullable(),
  topPages: z.array(z.object({ path: z.string(), views: z.number() })),
  traffic: z
    .object({
      visitors: z.number(),
      sessions: z.number(),
      pages: z.number(),
      returning: z.number().nullable(),
      hourly: z.array(z.object({ at: z.number(), count: z.number() })),
      breakdowns: z.array(
        z.object({
          key: z.enum(['pages', 'referrers', 'channels', 'locations', 'browsers', 'devices']),
          title: z.string(),
          items: z.array(z.object({ value: z.string(), count: z.number(), percentage: z.number() })),
          url: z.string(),
        }),
      ),
    })
    .nullable(),
  vitals: z.array(vital).nullable(),
  slowPages: z.array(z.object({ path: z.string(), vitals: z.array(vital), events: z.number() })),
  errors: z.object({ open: z.number(), events: z.number(), top: z.array(errorItem) }).nullable(),
  traces: z.object({ total: z.number(), failing: z.number(), slowest: z.array(traceItem), failed: z.array(traceItem) }).nullable(),
  deployments: z.array(
    z.object({
      id: z.number(),
      phase,
      label: z.string(),
      environment: z.string().nullable(),
      branch: z.string().nullable(),
      commit: z.string().nullable(),
      createdAt: z.number().nullable(),
      current: z.boolean(),
      url: z.string(),
    }),
  ),
})
export type OverviewView = z.infer<typeof overviewView>

/** The project over the last day: traffic, page speed, errors, traces and deployments. */
export const overviewRpc = defineRpc({ name: 'temps.overview', input: workspaceInput.extend({ scope }), output: overviewView })

/**
 * A quick action: starts a new agent on a task built from Temps data (fix the open errors, speed up
 * the slowest pages, investigate failing or slow traces, fix the failed build).
 */
export const agentTaskRpc = defineRpc({
  name: 'temps.agent-task',
  input: workspaceInput.extend({
    kind: z.enum(['errors', 'speed', 'traces', 'build']),
    scope,
    provider: z.string().nullable(),
    worktree: z.boolean(),
  }),
  output: z.object({ message: z.string(), workspaceId: z.string().nullable() }),
})
export const deployRpc = defineRpc({ name: 'temps.deploy', input: workspaceInput, output: message })
/**
 * Starts a new agent to fix the chosen errors. `provider` is "provider" or "provider/model" (the
 * workspace's latest agent's, from the client); null lets the server pick an available one.
 */
export const fixErrorsRpc = defineRpc({
  name: 'temps.fix-errors',
  input: workspaceInput.extend({
    groupIds: z.array(z.number().int()).min(1).max(20),
    scope: scope.optional(),
    provider: z.string().nullable(),
    worktree: z.boolean(),
  }),
  output: z.object({ message: z.string(), workspaceId: z.string().nullable() }),
})

/** Creates a regular environment tracking the branch, then deploys it. */
export const createEnvironmentRpc = defineRpc({ name: 'temps.create-environment', input: workspaceInput, output: message })
export const rollbackRpc = defineRpc({
  name: 'temps.rollback',
  input: workspaceInput.extend({ deploymentId: z.number().int() }),
  output: message,
})
/** Text for the agent; the client puts it in the agent's composer. */
export const errorMessageRpc = defineRpc({
  name: 'temps.error-message',
  input: workspaceInput.extend({ groupId: z.number().int() }),
  output: text,
})
export const buildFailureMessageRpc = defineRpc({ name: 'temps.build-failure-message', input: workspaceInput, output: text })

// ---- instances and sign-in -------------------------------------------------------
// Paseo's server side cannot write settings, so it checks (token, project, sign-in) and returns
// what the client then saves with useSettings.

export const instancesView = z.object({
  instances: z.array(
    z.object({ id: z.string(), name: z.string(), serverUrl: z.string(), email: z.string().nullable(), minted: z.boolean(), signedIn: z.boolean() }),
  ),
  matches: z.array(
    z.object({
      instanceId: z.string(),
      instanceName: z.string(),
      project: z.object({ slug: z.string(), name: z.string(), preset: z.string().nullable(), repo: z.string().nullable(), lastDeployedAt: z.number().nullable() }),
    }),
  ),
  repo: z.string().nullable(),
  checkout: z.string().nullable(),
  remote: z.string().nullable(),
  detectedSlug: z.string().nullable(),
  binding: projectBinding.nullable(),
  activeInstanceId: z.string().nullable(),
  activeProjectSlug: z.string().nullable(),
})
export type InstancesView = z.infer<typeof instancesView>

export const instancesRpc = defineRpc({ name: 'temps.instances', input: workspaceInput, output: instancesView })

/** Checks a pasted token; returns the record to save. */
export const checkInstanceRpc = defineRpc({
  name: 'temps.check-instance',
  input: z.object({ serverUrl: z.string(), token: z.string(), name: z.string().nullable() }),
  output: z.object({ instance: instanceRecord }),
})

/** Checks the project on that instance; returns the binding to save under `repo`. */
export const bindRpc = defineRpc({
  name: 'temps.bind',
  input: workspaceInput.extend({ instanceId: z.string(), projectSlug: z.string().nullable() }),
  output: z.object({ message: z.string(), repo: z.string(), binding: projectBinding }),
})

/** Projects on one instance, for the picker. */
export const projectsRpc = defineRpc({
  name: 'temps.projects',
  input: z.object({ instanceId: z.string(), page: z.number().int().optional(), perPage: z.number().int().optional(), search: z.string().optional() }),
  output: z.object({
    instanceId: z.string(),
    search: z.string(),
    page: z.number(),
    perPage: z.number(),
    total: z.number(),
    projects: z.array(
      z.object({ slug: z.string(), name: z.string(), preset: z.string().nullable(), repo: z.string().nullable(), lastDeployedAt: z.number().nullable() }),
    ),
  }),
})

/** Revokes a key sign-in created. The client then drops the instance from settings. */
export const revokeInstanceRpc = defineRpc({ name: 'temps.revoke-instance', input: z.object({ id: z.string() }), output: z.object({ ok: z.literal(true) }) })

export const loginState = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending'), userCode: z.string(), verificationUrl: z.string(), expiresAt: z.number() }),
  z.object({ status: z.literal('approved'), instance: instanceRecord }),
  z.object({ status: z.enum(['denied', 'expired', 'failed']), message: z.string() }),
])
export type LoginStateView = z.infer<typeof loginState>

export const loginStartRpc = defineRpc({
  name: 'temps.login-start',
  input: z.object({ serverUrl: z.string(), name: z.string().nullable() }),
  output: z.object({ loginId: z.string(), state: loginState }),
})
export const loginPollRpc = defineRpc({ name: 'temps.login-poll', input: z.object({ loginId: z.string() }), output: loginState })
export const loginCancelRpc = defineRpc({ name: 'temps.login-cancel', input: z.object({ loginId: z.string() }), output: z.object({ ok: z.literal(true) }) })

const autofixRun = z.object({
  at: z.number(),
  key: z.string(),
  project: z.string(),
  errors: z.array(z.number()),
  title: z.string(),
  ok: z.boolean(),
  message: z.string(),
})

/** Auto-fix for the workspace's repository: its rule, and what it did lately. */
export const autofixRpc = defineRpc({
  name: 'temps.autofix',
  input: workspaceInput,
  output: z.object({
    repo: z.string().nullable(),
    rule: autofixRule.nullable(),
    startedToday: z.number(),
    handled: z.number(),
    runs: z.array(autofixRun),
    /** False until Paseo has been reachable from the plugin once (any panel or agent open does it). */
    ready: z.boolean(),
  }),
})
export type AutofixView = z.output<typeof autofixRpc.output>
