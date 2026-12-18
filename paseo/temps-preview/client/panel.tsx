// Workspace panel: deploy status for the workspace's branch, actions, and open errors.
// Sending to an agent puts the text in that agent's composer; the person reviews and sends it.
import { openExternalUrl, useAgent, useAgents, useComposers, useRpc, useWorkspace, type PluginWorkspacePanelProps } from '@getpaseo/plugin/client'
import { useToast } from '@getpaseo/plugin/client/ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  buildFailureMessageRpc,
  createEnvironmentRpc,
  deployRpc,
  errorMessageRpc,
  errorsRpc,
  fixErrorsRpc,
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
  // A new fixing agent uses the provider and model of the workspace's most recently active agent.
  const latest = useAgents({ where: (a) => a.workspaceId === workspaceId && !a.background, orderBy: ['lastActivityAt', 'desc'] })[0]
  const provider = useAgent(latest ?? '', (a) => (a.model ? `${a.provider}/${a.model}` : a.provider)) ?? null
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
  const fixErrors = useRpc(fixErrorsRpc)
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set())
  const [inWorktree, setInWorktree] = useState(true)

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
      const open = v.configured && !v.problem ? (await listErrors(input)).errors : []
      setErrors(open)
      // Keep only selections that are still open.
      setSelected((s) => new Set([...s].filter((id) => open.some((e) => e.id === id))))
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

  function toggle(id: number) {
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function fixSelected() {
    const groupIds = errors.filter((e) => selected.has(e.id)).map((e) => e.id)
    await act('fix', async () => {
      const r = await fixErrors({ ...input, groupIds, provider, worktree: inWorktree })
      setSelected(new Set())
      return r
    })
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

          {view.domains.length > 0 ? (
            <View style={styles.domains}>
              {view.domains.map((d) => (
                <Pressable key={d.url} accessibilityRole="link" onPress={() => void openExternalUrl(d.url)} style={styles.domainRow}>
                  <Text style={{ color: d.status && d.status !== 'active' ? c.foregroundMuted : c.accent }} numberOfLines={1}>
                    {d.url.replace(/^https?:\/\//, '')}
                  </Text>
                  <Text style={[muted, styles.small]} numberOfLines={1}>
                    {[d.custom ? 'custom' : 'temps', d.status && d.status !== 'active' ? d.status : null, d.redirectTo ? `→ ${d.redirectTo}` : null]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : view.url ? (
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
          <View style={styles.row}>
            <Text style={t(styles.subheading)}>Errors</Text>
            {errors.length > 0 ? (
              <Btn
                theme={theme}
                label={selected.size === errors.length ? 'Clear selection' : 'Select all'}
                onPress={() => setSelected(selected.size === errors.length ? new Set() : new Set(errors.map((e) => e.id)))}
                subtle
              />
            ) : null}
          </View>
          {view.environmentName && errors.length === 0 ? <Text style={muted}>No open errors on this preview.</Text> : null}

          {selected.size > 0 ? (
            <View style={[styles.card, { borderColor: c.accent, backgroundColor: c.surface1 }]}>
              <Text style={t()}>
                {selected.size === 1 ? '1 error selected' : `${selected.size} errors selected`}
              </Text>
              <Check theme={theme} checked={inWorktree} onPress={() => setInWorktree(!inWorktree)} label="Work in a new worktree (keeps this checkout untouched)" />
              <View style={[styles.row, styles.wrap]}>
                <Btn
                  theme={theme}
                  label={busy === 'fix' ? 'Starting…' : 'Fix with agent'}
                  disabled={!!busy}
                  onPress={() => void fixSelected()}
                  primary
                />
                <Btn theme={theme} label="Cancel" onPress={() => setSelected(new Set())} subtle />
              </View>
              <Text style={[muted, styles.small]}>
                {`A new ${provider ? provider.split('/')[0] : 'Paseo'} agent gets each error's stack trace and the Temps tools, and fixes them one commit per cause.`}
              </Text>
            </View>
          ) : null}

          {errors.map((e) => (
            <View key={e.id} style={[styles.errorRow, { borderColor: selected.has(e.id) ? c.accent : c.border, backgroundColor: c.surface1 }]}>
              <Check theme={theme} checked={selected.has(e.id)} onPress={() => toggle(e.id)} label={`Select ${e.title}`} hideLabel />
              <Pressable
                style={styles.errorBody}
                disabled={!!busy}
                onPress={() => (composer && selected.size === 0 ? sendToAgent(`error-${e.id}`, () => errorMessage({ ...input, groupId: e.id })) : toggle(e.id))}
              >
                <Text style={t()} numberOfLines={2}>
                  {e.title}
                </Text>
                <Text style={[muted, styles.small]}>
                  {e.count}× · last {new Date(e.lastSeen).toLocaleString()}
                  {composer && selected.size === 0 ? ' · tap to send to agent' : ''}
                </Text>
              </Pressable>
            </View>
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

function Check(p: { theme: Theme; checked: boolean; onPress(): void; label: string; hideLabel?: boolean }) {
  const c = p.theme.colors
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: p.checked }}
      accessibilityLabel={p.label}
      onPress={p.onPress}
      hitSlop={8}
      style={styles.checkRow}
    >
      <View style={[styles.box, { borderColor: p.checked ? c.accent : c.border, backgroundColor: p.checked ? c.accent : 'transparent' }]}>
        {p.checked ? <Text style={{ color: c.accentForeground, fontSize: 11, lineHeight: 13 }}>✓</Text> : null}
      </View>
      {p.hideLabel ? null : <Text style={{ color: c.foreground, flexShrink: 1 }}>{p.label}</Text>}
    </Pressable>
  )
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
  errorRow: { borderWidth: 1, borderRadius: 6, padding: 10, gap: 10, flexDirection: 'row', alignItems: 'flex-start' },
  errorBody: { flex: 1, gap: 2 },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 2 },
  box: { width: 16, height: 16, borderWidth: 1, borderRadius: 4, alignItems: 'center', justifyContent: 'center' },
  domains: { gap: 4 },
  domainRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
})
