// Runs in a daemon subprocess. Owns the Temps token and every network call.
import type { PluginServerContribution } from '@getpaseo/plugin/server'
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
  rollbackRpc,
  statusRpc,
  tempsSettings,
} from './shared/contracts'
import { createHandlers } from './server/handlers'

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

  return () => {}
}

export default contribute
