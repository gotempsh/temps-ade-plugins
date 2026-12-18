// Temps tools for Paseo agents. They use the instance the person signed in to in the plugin and the
// project linked to the agent's checkout, so the agent needs no CLI, context or key of its own.
import { defineAgentTool, type AgentToolDefinition, type AgentToolResult } from '@getpaseo/plugin/server'
import { z } from 'zod'
import type { ServiceContext, TempsService } from './temps-client/index'
import { UserError, describeApiError } from './temps-client/index'

export interface ToolDeps {
  service: TempsService
  gitBranch(path: string): Promise<string | null>
}

const days = z.number().min(0.04).max(90).optional().describe('How many days back to look (default 7)')
const branchOnly = z
  .boolean()
  .optional()
  .describe("Only the environment of the checkout's branch; default is the whole project")

function result(value: unknown): AgentToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return typeof value === 'string' ? { text } : { text, structuredContent: value }
}

/** The agent's checkout and branch, as the panel would see them. */
async function contextFor(deps: ToolDeps, cwd: string): Promise<ServiceContext> {
  const branch = await deps.gitBranch(cwd)
  if (!branch) throw new UserError(`${cwd} is not on a git branch, so there is no Temps environment to look at.`)
  return { branch, path: cwd }
}

function tool<I extends z.ZodType>(
  deps: ToolDeps,
  def: { name: string; title: string; description: string; input: I; run(ctx: ServiceContext, input: z.output<I>): Promise<unknown> },
): AgentToolDefinition {
  return defineAgentTool({
    name: def.name,
    title: def.title,
    description: def.description,
    input: def.input,
    async execute(input, { agent }) {
      try {
        return result(await def.run(await contextFor(deps, agent.cwd), input))
      } catch (e) {
        return { text: e instanceof UserError ? e.message : describeApiError(e, ''), isError: true }
      }
    },
  })
}

export function tempsAgentTools(deps: ToolDeps): AgentToolDefinition[] {
  const s = deps.service
  return [
    tool(deps, {
      name: 'temps_status',
      title: 'Temps: deployment status',
      description:
        "Deployment status of this checkout's branch on Temps: project, environment, phase, commit, URLs and every domain (custom first).",
      input: z.object({}),
      run: (ctx) => s.status(ctx),
    }),
    tool(deps, {
      name: 'temps_errors',
      title: 'Temps: open errors',
      description: "Open runtime error groups on the branch's Temps environment, newest first, with counts.",
      input: z.object({}),
      run: (ctx) => s.errors(ctx),
    }),
    tool(deps, {
      name: 'temps_error_details',
      title: 'Temps: one error',
      description: 'One error group with its latest stack trace, as Markdown. Get ids from temps_errors.',
      input: z.object({ error_id: z.number().int().describe('Error group id from temps_errors') }),
      run: (ctx, i) => s.errorMessage(ctx, i.error_id),
    }),
    tool(deps, {
      name: 'temps_build_failure',
      title: 'Temps: failed build log',
      description: "The failed step and log tail of the branch's latest Temps deployment, when it failed.",
      input: z.object({}),
      run: (ctx) => s.buildFailureMessage(ctx),
    }),
    tool(deps, {
      name: 'temps_analytics',
      title: 'Temps: web analytics',
      description: 'Visitors, page views, bounce and engagement (with trend vs the previous period), top pages and top events.',
      input: z.object({ days, branch_only: branchOnly }),
      run: (ctx, i) => s.analytics(ctx, { days: i.days, branchOnly: i.branch_only }),
    }),
    tool(deps, {
      name: 'temps_performance',
      title: 'Temps: Web Vitals',
      description: 'Core Web Vitals (LCP, INP, CLS, FCP, TTFB with percentiles) overall and per page, slowest LCP first.',
      input: z.object({ days, branch_only: branchOnly }),
      run: (ctx, i) => s.performance(ctx, { days: i.days, branchOnly: i.branch_only }),
    }),
    tool(deps, {
      name: 'temps_traces',
      title: 'Temps: traces',
      description:
        'Recent OpenTelemetry traces: filter to failing ones (status "error") or slow ones (min_duration_ms), sorted by time or duration.',
      input: z.object({
        hours: z.number().min(1).max(24 * 30).optional().describe('How many hours back (default 24)'),
        status: z.enum(['ok', 'error']).optional(),
        min_duration_ms: z.number().min(0).optional(),
        sort_by: z.enum(['start_time', 'duration']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        branch_only: branchOnly,
      }),
      run: (ctx, i) =>
        s.traces(ctx, { hours: i.hours, status: i.status, minDurationMs: i.min_duration_ms, sortBy: i.sort_by, limit: i.limit, branchOnly: i.branch_only }),
    }),
    tool(deps, {
      name: 'temps_trace',
      title: 'Temps: one trace',
      description: 'Every span of one trace, with timings and attributes. Get ids from temps_traces.',
      input: z.object({ trace_id: z.string().min(1) }),
      run: (ctx, i) => s.trace(ctx, i.trace_id),
    }),
  ]
}

export const TEMPS_TOOLS_PROMPT =
  'This workspace deploys with Temps. For its deployment status, runtime errors, failed builds, web analytics, ' +
  'Web Vitals and traces, use the temps_* tools: they are already signed in and know which project this checkout ' +
  'deploys. Prefer them over the Temps CLI.'
