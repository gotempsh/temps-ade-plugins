// Runs in the Paseo app on each client.
import type { PluginClientContribution, PluginWorkspacePanelProps } from '@getpaseo/plugin/client'
import { TempsPanel } from './client/panel'
import { TempsSettingsScreen } from './client/settings'

const contribute: PluginClientContribution = (client) => {
  const openSettings = () => client.openSettings('temps-settings')
  const Panel = (props: PluginWorkspacePanelProps) => <TempsPanel {...props} openSettings={openSettings} />

  const cleanups = [
    client.addSettingsScreen({ id: 'temps-settings', title: 'Temps', icon: 'Rocket', Component: TempsSettingsScreen }),
    client.addWorkspacePanel({ id: 'temps', title: 'Temps', icon: 'Rocket', locations: ['workspace'], Component: Panel }),
    client.addCommandCenterItem({
      id: 'open-temps',
      title: 'Temps: show preview status',
      icon: 'Rocket',
      context: 'workspace',
      onSelect: ({ workspaceLayout }) => {
        workspaceLayout.open({ panelId: 'temps' })
      },
    }),
  ]
  return () => {
    for (const c of cleanups) c()
  }
}

export default contribute
