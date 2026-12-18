// Workspace panel: deploy status for the workspace's branch, actions, and open errors.
// Sending to an agent puts the text in that agent's composer; the person reviews and sends it.
import { openExternalUrl, useAgents, useComposers, useRpc, useWorkspace, type PluginWorkspacePanelProps } from '@getpaseo/plugin/client'
import { useToast } from '@getpaseo/plugin/client/ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  buildFailureMessageRpc,
  createEnvironmentRpc,
  deployRpc,
  errorMessageRpc,
  errorsRpc,
  instancesRpc,
  rollbackRpc,
  statusRpc,
  type ErrorItem,
  type InstancesView,
  type StatusView,
} from '../shared/contracts'
import { BindCard, ConnectCard, SignInWaiting, useSignIn } from './connect'

const REFRESH_MS = 15_000

type Theme = PluginWorkspacePanelProps['theme']

function phaseColor(theme: Theme, phase: StatusView['phase']): string {
  const c = theme.colors
  if (phase === 'ready') return c.statusSuccess
  if (phase === 'building') return c.statusWarning
  if (phase === 'failed') return c.statusDanger
  return c.foregroundMuted
}

export function TempsPanel(props: PluginWorkspacePanelProps & { openSettings(): void }) {
  const { theme, workspaceId, openSettings } = props
  const c = theme.colors
  const toast = useToast()

  const ws = useWorkspace(workspaceId, (w) => ({ branch: w.branch, directory: w.directory }), sameWorkspace)
  const input = { branch: ws?.branch ?? null, directory: ws?.directory ?? null }

  // The agent to hand things to: the first foreground agent in this workspace.
  const agents = useAgents({ where: (a) => a.workspaceId === workspaceId && !a.background && a.status !== 'closed' })
  const agentId = agents[0]?.id ?? null
  const composers = useComposers(agentId ? { agentId } : { focused: true })
  const composer = agentId ? composers[0] ?? null : null

  const status = useRpc(statusRpc)
  const listInstances = useRpc(instancesRpc)
  const [instances, setInstances] = useState<InstancesView | null>(null)
  const { login, signIn, cancel } = useSignIn(() => void refresh())
  const listErrors = useRpc(errorsRpc)
  const deploy = useRpc(deployRpc)
  const createEnvironment = useRpc(createEnvironmentRpc)
  const rollback = useRpc(rollbackRpc)
  const errorMessage = useRpc(errorMessageRpc)
  const buildFailureMessage = useRpc(buildFailureMessageRpc)

  const [view, setView] = useState<StatusView | null>(null)
  const [errors, setErrors] = useState<ErrorItem[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const inFlight = useRef(false)

  const refresh = useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    try {
      const [v, list] = await Promise.all([status(input), listInstances(input)])
      setView(v)
      setInstances(list)
      setErrors(v.configured && !v.problem ? (await listErrors(input)).errors : [])
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      inFlight.current = false
    }
    // input is derived from ws; refresh when the branch or checkout changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws?.branch, ws?.directory])

  useEffect(() => {
    void refresh()
    const t = setInterval(() => void refresh(), REFRESH_MS)
    return () => clearInterval(t)
  }, [refresh])

  async function act(name: string, run: () => Promise<{ message: string }>) {
    if (busy) return
    setBusy(name)
    try {
      toast.show((await run()).message, { variant: 'success' })
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
      void refresh()
    }
  }

  async function sendToAgent(name: string, getText: () => Promise<{ text: string }>) {
    if (!composer) return toast.error('No agent is running in this workspace. Start one, then try again.')
    await act(name, async () => {
      const { text } = await getText()
      composer.insertText(text)
      await composer.focus().catch(() => {})
      return { message: 'Added to the agent’s prompt. Review it and send.' }
    })
  }

  if (!view) {
    return (
      <View style={[styles.center, { backgroundColor: c.surface0 }]}>
        <ActivityIndicator color={c.foregroundMuted} />
      </View>
    )
  }

  const t = (style: object = {}) => [{ color: c.foreground }, style]
  const muted = { color: c.foregroundMuted }

  return (
    <ScrollView style={{ backgroundColor: c.surface0 }} contentContainerStyle={styles.body}>
      <View style={styles.row}>
        <Text style={t(styles.heading)}>Temps</Text>
        <Btn theme={theme} label="Refresh" disabled={!!busy} onPress={() => void refresh()} subtle />
      </View>

      {view.instanceName && (instances?.instances.length ?? 0) > 1 ? <Text style={[muted, styles.small]}>{view.instanceName}</Text> : null}

      {login ? <SignInWaiting state={login.state} onCancel={cancel} /> : null}

      {!login && view.setup === 'server' ? (
        <>
          <Text style={muted}>See this branch's preview, deploy or roll back, and send build failures and runtime errors to your agent.</Text>
          <ConnectCard title="Connect Temps" onConnected={() => void refresh()} />
        </>
      ) : null}

      {!login && view.setup === 'token' ? (
        <View style={[styles.card, { borderColor: c.border, backgroundColor: c.surface1 }]}>
          <Text style={t()}>{view.problem}</Text>
          {view.instanceId ? (
            <Btn
              theme={theme}
              label="Sign in with browser"
              primary
              onPress={() => {
                const i = instances?.instances.find((x) => x.id === view.instanceId)
                if (i) void signIn(i.serverUrl, i.name)
              }}
            />
          ) : null}
        </View>
      ) : null}

      {!login && view.setup === 'project' && instances ? (
        <>
          <Text style={t()}>{view.problem}</Text>
          <BindCard view={instances} workspace={input} onBound={() => void refresh()} />
        </>
      ) : null}

      {!login && view.problem && (view.setup === null || view.setup === 'workspace') ? (
        <View style={[styles.card, { borderColor: c.border, backgroundColor: c.surface1 }]}>
          <Text style={t()}>{view.problem}</Text>
          <Btn theme={theme} label="Temps settings" onPress={openSettings} subtle />
        </View>
      ) : null}

      {view.configured && !view.problem ? (
        <>
          <View style={styles.row}>
            <Text style={t(styles.branch)} numberOfLines={1}>
              {view.branch}
            </Text>
            <View style={[styles.badge, { borderColor: phaseColor(theme, view.phase) }]}>
              <Text style={{ color: phaseColor(theme, view.phase), fontSize: 12 }}>{view.label}</Text>
            </View>
          </View>

          {view.environmentName ? (
            <Text style={[muted, styles.small]}>
              {view.projectSlug} · {view.environmentName}
              {view.commit ? ` · ${view.commit}` : ''}
              {view.commitMessage ? ` — ${view.commitMessage}` : ''}
            </Text>
          ) : (
            <Text style={muted}>
              {view.previewsEnabled === false
                ? `Preview environments are off for ${view.projectSlug}, so pushing this branch will not deploy it.`
                : 'No preview yet. Push this branch and Temps creates its preview environment.'}
            </Text>
          )}

          {view.url ? (
            <Pressable accessibilityRole="link" onPress={() => void openExternalUrl(view.url!)}>
              <Text style={{ color: c.accent }}>{view.url}</Text>
            </Pressable>
          ) : null}

          <View style={[styles.row, styles.wrap]}>
            {view.hasEnvironment ? (
              <Btn theme={theme} label={busy === 'deploy' ? 'Deploying…' : 'Deploy'} disabled={!!busy} onPress={() => act('deploy', () => deploy(input))} primary />
            ) : (
              <Btn
                theme={theme}
                label={busy === 'environment' ? 'Creating…' : 'Create environment and deploy'}
                disabled={!!busy}
                onPress={() => act('environment', () => createEnvironment(input))}
                primary={view.previewsEnabled === false}
              />
            )}
            {!view.hasEnvironment && view.previewsEnabled === false && view.previewSettingsUrl ? (
              <Btn theme={theme} label="Turn on previews" onPress={() => void openExternalUrl(view.previewSettingsUrl!)} subtle />
            ) : null}
            {view.previousDeploymentId !== null ? (
              <Btn
                theme={theme}
                label="Roll back"
                disabled={!!busy}
                onPress={() => act('rollback', () => rollback({ ...input, deploymentId: view.previousDeploymentId! }))}
              />
            ) : null}
            {view.dashboardUrl ? <Btn theme={theme} label="Open in Temps" onPress={() => void openExternalUrl(view.dashboardUrl!)} subtle /> : null}
          </View>

          {view.phase === 'failed' ? (
            <Btn
              theme={theme}
              label="Send build failure to agent"
              disabled={!!busy || !composer}
              onPress={() => sendToAgent('build', () => buildFailureMessage(input))}
              danger
            />
          ) : null}

          <View style={[styles.sep, { backgroundColor: c.border }]} />
          <Text style={t(styles.subheading)}>Errors</Text>
          {view.environmentName && errors.length === 0 ? <Text style={muted}>No open errors on this preview.</Text> : null}
          {errors.map((e) => (
            <Pressable
              key={e.id}
              disabled={!!busy || !composer}
              onPress={() => sendToAgent(`error-${e.id}`, () => errorMessage({ ...input, groupId: e.id }))}
              style={({ pressed }) => [styles.errorRow, { borderColor: c.border, backgroundColor: pressed ? c.surface2 : c.surface1 }]}
            >
              <Text style={t()} numberOfLines={2}>
                {e.title}
              </Text>
              <Text style={[muted, styles.small]}>
                {e.count}× · last {new Date(e.lastSeen).toLocaleString()}
                {composer ? ' · tap to send to agent' : ''}
              </Text>
            </Pressable>
          ))}
          {!composer ? <Text style={[muted, styles.small]}>Start an agent in this workspace to send it build failures and errors.</Text> : null}
        </>
      ) : null}
    </ScrollView>
  )
}

function sameWorkspace(a: { branch: string | null; directory: string } | null, b: { branch: string | null; directory: string } | null): boolean {
  return a?.branch === b?.branch && a?.directory === b?.directory
}

function Btn(p: { theme: Theme; label: string; onPress(): void; disabled?: boolean; primary?: boolean; danger?: boolean; subtle?: boolean }) {
  const c = p.theme.colors
  const bg = p.primary ? c.accent : p.subtle ? 'transparent' : c.surface2
  const fg = p.primary ? c.accentForeground : p.danger ? c.statusDanger : c.foreground
  return (
    <Pressable
      accessibilityRole="button"
      disabled={p.disabled}
      onPress={p.onPress}
      style={({ pressed }) => [styles.btn, { backgroundColor: bg, borderColor: c.border, opacity: p.disabled ? 0.5 : pressed ? 0.8 : 1 }]}
    >
      <Text style={{ color: fg }}>{p.label}</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  body: { padding: 16, gap: 10 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  wrap: { flexWrap: 'wrap', justifyContent: 'flex-start' },
  heading: { fontSize: 18, fontWeight: '600' },
  subheading: { fontSize: 15, fontWeight: '600' },
  branch: { fontWeight: '600', flexShrink: 1 },
  small: { fontSize: 12 },
  badge: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 },
  card: { borderWidth: 1, borderRadius: 8, padding: 12, gap: 8 },
  btn: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 12, paddingVertical: 6, alignSelf: 'flex-start' },
  sep: { height: StyleSheet.hairlineWidth, marginVertical: 4 },
  errorRow: { borderWidth: 1, borderRadius: 6, padding: 10, gap: 2 },
})
