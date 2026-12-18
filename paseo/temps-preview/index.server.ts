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
  rollbackRpc,
  statusRpc,
  tempsSettings,
} from './shared/contracts'
import { createHandlers, gitBranch, type AgentLauncher } from './server/handlers'

const contribute: PluginServerContribution = (server) => {
  const settings = server.registerSettings(tempsSettings)
  const h = createHandlers({
    async readSettings() {
      const state = await settings.read()
      return state.status === 'ready' ? { values: state.values, revision: state.revision } : null
    },
  })

  server.handle(statusRpc, (input) => h.status(input))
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
  server.handle(fixErrorsRpc, (input, { paseo }) => h.fixErrors(input, paseo as unknown as AgentLauncher))
  server.handle(agentTaskRpc, (input, { paseo }) => h.agentTask(input, paseo as unknown as AgentLauncher))
  server.handle(overviewRpc, (input) => h.overview(input))

  // Every interactive agent gets the Temps tools, scoped to its own checkout.
  const tools = tempsAgentTools({ service: h.service, gitBranch })
  const removeHook = server.addHook('agent.open.before', async ({ request }) => {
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

  return () => removeHook()
}

export default contribute
