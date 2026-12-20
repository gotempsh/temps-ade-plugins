// Settings screen: the Temps instances, and connecting another one.
import type { PluginSurfaceProps } from '@getpaseo/plugin/client'
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection } from '@getpaseo/plugin/client/ui'
import { Text } from 'react-native'
import { ConnectCard, InstancesCard, useTempsSettings } from './connect'

export function TempsSettingsScreen({ theme }: PluginSurfaceProps) {
  const { settings } = useTempsSettings()

  if (settings.status === 'loading') return null
  if (settings.status === 'error') return <Text style={{ color: theme.colors.statusDanger }}>{settings.error}</Text>
  if (settings.status === 'invalid') {
    return (
      <SettingsSection title="Temps">
        <SettingsCard>
          <SettingsAction label="Saved settings are invalid" hint={settings.error} actionLabel="Reset" onPress={() => void settings.reset()} />
        </SettingsCard>
      </SettingsSection>
    )
  }

  const first = settings.values.instances.length === 0
  return (
    <>
      <InstancesCard values={settings.values} />
      <ConnectCard title={first ? 'Connect Temps' : 'Add another instance'} />
      <SettingsSection title="Where it shows">
        <SettingsRow
          label="The Temps panel opens from a workspace's panel menu."
          hint="Each repository uses the instance that has its project; choose one in the panel when several do."
        />
      </SettingsSection>
    </>
  )
}
