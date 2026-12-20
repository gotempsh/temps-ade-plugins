// Runs in a daemon subprocess. Owns the Temps token and every network call.
import type { PluginServerContribution } from '@getpaseo/plugin/server'
import { TEMPS_TOOLS_PROMPT, tempsAgentTools } from './server/agent-tools'
import {
  bindRpc,
  buildFailureMessageRpc,
  checkInstanceRpc,
  createEnvironmentRpc,
  deployRpc,
  instancesRpc,
  loginCancelRpc,
  loginPollRpc,
  loginStartRpc,
  projectsRpc,
  revokeInstanceRpc,
  errorMessageRpc,
  errorsRpc,
  fixErrorsRpc,
  agentTaskRpc,
  overviewRpc,
  autofixRpc,
  rollbackRpc,
  statusRpc,
  tempsSettings,
} from './shared/contracts'
import { createHandlers, gitBranch, type AgentLauncher } from './server/handlers'
import { createAutofix } from './server/autofix'
import { AUTOFIX_INTERVAL_MS } from './server/temps-client/index'

const contribute: PluginServerContribution = (server) => {
  const settings = server.registerSettings(tempsSettings)
  const h = createHandlers({
    async readSettings() {
      const state = await settings.read()
      return state.status === 'ready' ? { values: state.values, revision: state.revision } : null
    },
  })

  // Paseo hands its API only to requests and hooks; auto-fix runs on a timer, so keep the latest.
  let paseo: AgentLauncher | null = null
  const remember = (c: { paseo: unknown }) => {
    paseo = c.paseo as AgentLauncher
  }

  const autofix = createAutofix({
    service: h.service,
    async readSettings() {
      const state = await settings.read()
      return state.status === 'ready' ? { values: state.values } : null
    },
    paseo: () => paseo,
    async notify(run, workspaceId) {
      await server.notifications
        .send({
          title: run.ok ? `Temps auto-fix: ${run.project}` : `Temps auto-fix could not run for ${run.project}`,
          body: run.ok ? `${run.title}. Started an agent in ${run.message}.` : run.message,
          key: `temps-autofix:${run.project}:${run.errors.join(',')}:${run.ok}`,
          ...(workspaceId ? { open: { type: 'workspace' as const, workspaceId } } : {}),
        })
        .catch(() => {})
    },
  })
  const firstTick = setTimeout(() => void autofix.tick(), 30_000)
  const timer = setInterval(() => void autofix.tick(), AUTOFIX_INTERVAL_MS)

  server.handle(autofixRpc, async (input, c) => {
    remember(c)
    const { repo } = await h.instances(input)
    return autofix.view(repo)
  })
  server.handle(statusRpc, (input, c) => (remember(c), h.status(input)))
  server.handle(instancesRpc, (input) => h.instances(input))
  server.handle(checkInstanceRpc, (input) => h.checkInstance(input))
  server.handle(bindRpc, (input) => h.bind(input))
  server.handle(projectsRpc, (input) => h.projects(input))
  server.handle(revokeInstanceRpc, (input) => h.revokeInstance(input))
  server.handle(loginStartRpc, (input) => h.loginStart(input))
  server.handle(loginPollRpc, (input) => h.loginPoll(input))
  server.handle(loginCancelRpc, (input) => h.loginCancel(input))
  server.handle(errorsRpc, (input) => h.errors(input))
  server.handle(deployRpc, (input) => h.deploy(input))
  server.handle(createEnvironmentRpc, (input) => h.createEnvironment(input))
  server.handle(rollbackRpc, (input) => h.rollback(input))
  server.handle(errorMessageRpc, (input) => h.errorMessage(input))
  server.handle(buildFailureMessageRpc, (input) => h.buildFailureMessage(input))
  server.handle(fixErrorsRpc, (input, c) => (remember(c), h.fixErrors(input, c.paseo as unknown as AgentLauncher)))
  server.handle(agentTaskRpc, (input, c) => (remember(c), h.agentTask(input, c.paseo as unknown as AgentLauncher)))
  server.handle(overviewRpc, (input) => h.overview(input))

  // Every interactive agent gets the Temps tools, scoped to its own checkout.
  const tools = tempsAgentTools({ service: h.service, gitBranch })
  const removeHook = server.addHook('agent.open.before', async ({ request }, c) => {
    if (c) remember(c)
    if (request.purpose !== 'interactive' || !request.capabilities.tools) return
    if (!(await h.service.hasInstances())) return
    return {
      ...request,
      tools: [...request.tools, ...tools],
      appendSystemPrompt: request.capabilities.appendSystemPrompt
        ? [...(request.appendSystemPrompt ?? []), TEMPS_TOOLS_PROMPT]
        : request.appendSystemPrompt,
    }
  })

  return () => {
    removeHook()
    clearTimeout(firstTick)
    clearInterval(timer)
  }
}

export default contribute
