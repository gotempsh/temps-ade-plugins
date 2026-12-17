// Contracts both sides import: settings and RPCs, validated by Paseo on each side.
import { defineRpc, defineSettings } from '@getpaseo/plugin'
import { z } from 'zod'

/** Host-scoped: shared by your clients for this daemon. The token is only used by the server side. */
export const tempsSettings = defineSettings({
  id: 'temps',
  scope: 'host',
  version: 1,
  schema: z.object({
    serverUrl: z.string().default(''),
    projectSlug: z.string().default(''),
    token: z.string().default(''),
  }),
})

/** Which checkout the panel is showing. The client reads it from the workspace snapshot. */
const workspaceInput = z.object({
  branch: z.string().nullable(),
  directory: z.string().nullable(),
})

const phase = z.enum(['building', 'ready', 'failed', 'inactive', 'none'])

export const statusView = z.object({
  configured: z.boolean(),
  problem: z.string().nullable(),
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
export const errorsRpc = defineRpc({ name: 'temps.errors', input: workspaceInput, output: z.object({ errors: z.array(errorItem) }) })
export const deployRpc = defineRpc({ name: 'temps.deploy', input: workspaceInput, output: message })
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
