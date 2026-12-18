// Runs in the Paseo app on each client.
import type { PluginClientContribution, PluginWorkspacePanelProps } from '@getpaseo/plugin/client'
import { TempsPanel } from './client/panel'
import { tempsIcon } from './client/icon'
import { TempsSettingsScreen } from './client/settings'

const contribute: PluginClientContribution = (client) => {
  const openSettings = () => client.openSettings('temps-settings')
  const Panel = (props: PluginWorkspacePanelProps) => <TempsPanel {...props} openSettings={openSettings} />

  const cleanups = [
    client.addSettingsScreen({ id: 'temps-settings', title: 'Temps', icon: tempsIcon, Component: TempsSettingsScreen }),
    client.addWorkspacePanel({ id: 'temps', title: 'Temps', icon: tempsIcon, locations: ['workspace'], Component: Panel }),
    client.addCommandCenterItem({
      id: 'open-temps',
      title: 'Temps: show preview status',
      icon: tempsIcon,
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
