// Settings screen: server URL, optional project slug, and the API token.
import { useSettings, type PluginSurfaceProps } from '@getpaseo/plugin/client'
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection } from '@getpaseo/plugin/client/ui'
import { useEffect, useState } from 'react'
import { Text } from 'react-native'
import { tempsSettings } from '../shared/contracts'

type Values = { serverUrl: string; projectSlug: string; token: string }

export function TempsSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(tempsSettings)
  const [draft, setDraft] = useState<Values | null>(null)

  useEffect(() => {
    if (settings.status === 'ready') setDraft(settings.values)
  }, [settings.status, settings.status === 'ready' ? settings.revision : null])

  if (settings.status === 'loading' || !draft) return null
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

  const urlError = draft.serverUrl && !/^https?:\/\//.test(draft.serverUrl.trim()) ? 'Start with https:// or http://' : null
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.values)
  const set = (k: keyof Values) => (v: string) => setDraft((d) => (d ? { ...d, [k]: v } : d))

  return (
    <SettingsSection title="Temps">
      <SettingsCard>
        <SettingsInput
          label="Server URL"
          hint="Where your Temps dashboard runs."
          placeholder="https://temps.example.com"
          initialValue={draft.serverUrl}
          error={urlError}
          onChangeText={set('serverUrl')}
        />
        <SettingsInput
          label="API token"
          hint="Create one in Temps under Settings → API keys. Only this plugin's daemon side sends it, and only to your Temps server."
          placeholder="tk_…"
          secureTextEntry
          initialValue={draft.token}
          onChangeText={set('token')}
        />
        <SettingsInput
          label="Project slug"
          hint="Leave empty to guess it from each workspace's git remote."
          placeholder="my-app"
          initialValue={draft.projectSlug}
          onChangeText={set('projectSlug')}
        />
        <SettingsAction
          label={settings.saveError ? 'Could not save' : dirty ? 'Unsaved changes' : 'Saved'}
          error={settings.saveError}
          actionLabel={settings.saving ? 'Saving…' : 'Save'}
          disabled={!dirty || !!urlError || settings.saving}
          onPress={() => void settings.save({ ...draft, serverUrl: draft.serverUrl.trim(), token: draft.token.trim(), projectSlug: draft.projectSlug.trim() }, settings.revision)}
        />
      </SettingsCard>
      <SettingsRow label="The Temps panel opens from a workspace's panel menu." />
    </SettingsSection>
  )
}
