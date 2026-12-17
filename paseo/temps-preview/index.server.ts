// Runs in a daemon subprocess. Owns the Temps token and every network call.
import type { PluginServerContribution } from '@getpaseo/plugin/server'
import {
  buildFailureMessageRpc,
  deployRpc,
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
      return state.status === 'ready' ? state.values : null
    },
  })

  server.handle(statusRpc, (input) => h.status(input))
  server.handle(errorsRpc, (input) => h.errors(input))
  server.handle(deployRpc, (input) => h.deploy(input))
  server.handle(rollbackRpc, (input) => h.rollback(input))
  server.handle(errorMessageRpc, (input) => h.errorMessage(input))
  server.handle(buildFailureMessageRpc, (input) => h.buildFailureMessage(input))

  return () => {}
}

export default contribute
