// Workspace panel: the project at a glance, like its overview page in Temps, with quick actions that hand
// work to Paseo agents. Detail tabs show traffic, page speed, errors and traces. Text sent to an existing
// agent goes into its composer; the person reviews and sends it.
import { openExternalUrl, useAgent, useAgents, useComposers, useRpc, useWorkspace, type PluginWorkspacePanelProps } from '@getpaseo/plugin/client'
import { Icon, useToast } from '@getpaseo/plugin/client/ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  buildFailureMessageRpc,
  createEnvironmentRpc,
  deployRpc,
  errorMessageRpc,
  errorsRpc,
  agentTaskRpc,
  autofixRpc,
  fixErrorsRpc,
  overviewRpc,
  instancesRpc,
  rollbackRpc,
  statusRpc,
  type ErrorItem,
  type InstancesView,
  type OverviewView,
  type StatusView,
} from '../shared/contracts'
import { BindCard, ConnectCard, SignInWaiting, useSignIn, useTempsSettings } from './connect'

const REFRESH_MS = 15_000
const OVERVIEW_MS = 60_000

type Tab = 'overview' | 'traffic' | 'speed' | 'errors' | 'traces'
type Scope = 'project' | 'branch'
type TaskKind = 'errors' | 'speed' | 'traces' | 'build'
const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'traffic', label: 'Traffic' },
  { id: 'speed', label: 'Speed' },
  { id: 'errors', label: 'Errors' },
  { id: 'traces', label: 'Traces' },
]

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
  const agentTask = useRpc(agentTaskRpc)
  const loadOverview = useRpc(overviewRpc)
  const [tab, setTab] = useState<Tab>('overview')
  const [scope, setScope] = useState<Scope>('project')
  const [overview, setOverview] = useState<OverviewView | null>(null)
  const [overviewError, setOverviewError] = useState<string | null>(null)
  const overviewFlight = useRef(0)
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
      const open = v.configured && !v.problem ? (await listErrors({ ...input, scope })).errors : []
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
  }, [ws?.branch, ws?.directory, scope])

  useEffect(() => {
    void refresh()
    const t = setInterval(() => void refresh(), REFRESH_MS)
    return () => clearInterval(t)
  }, [refresh])

  const ready = !!view?.configured && !view.problem
  const refreshOverview = useCallback(async () => {
    if (!ready) return
    const n = ++overviewFlight.current
    try {
      const o = await loadOverview({ ...input, scope })
      if (n === overviewFlight.current) {
        setOverview(o)
        setOverviewError(null)
      }
    } catch (e) {
      if (n === overviewFlight.current) setOverviewError((e as Error).message)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, ws?.branch, ws?.directory, scope])

  useEffect(() => {
    void refreshOverview()
    const t = setInterval(() => void refreshOverview(), OVERVIEW_MS)
    return () => clearInterval(t)
  }, [refreshOverview])

  async function startTask(kind: TaskKind) {
    await act(`task-${kind}`, () => agentTask({ ...input, kind, scope: kind === 'build' ? 'branch' : scope, provider, worktree: inWorktree }))
  }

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
      const r = await fixErrors({ ...input, groupIds, scope, provider, worktree: inWorktree })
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
  const card = [styles.card, { borderColor: c.border, backgroundColor: c.surface1 }]
  const o = overview
  const agentName = provider ? provider.split('/')[0] : 'Paseo'
  const where = scope === 'branch' ? 'this branch' : 'all environments'

  return (
    <ScrollView style={{ backgroundColor: c.surface0 }} contentContainerStyle={styles.body}>
      <View style={styles.row}>
        <Text style={t(styles.heading)} numberOfLines={1}>
          {ready && view.projectSlug ? o?.projectName ?? view.projectSlug : 'Temps'}
        </Text>
        <Btn
          theme={theme}
          label="Refresh"
          disabled={!!busy}
          onPress={() => {
            void refresh()
            void refreshOverview()
          }}
          subtle
        />
      </View>

      {view.instanceName && (instances?.instances.length ?? 0) > 1 ? <Text style={[muted, styles.small]}>{view.instanceName}</Text> : null}

      {login ? <SignInWaiting state={login.state} onCancel={cancel} /> : null}

      {!login && view.setup === 'server' ? (
        <>
          <Text style={muted}>See your project's traffic, page speed, errors and deployments, and hand fixes to Paseo agents.</Text>
          <ConnectCard title="Connect Temps" onConnected={() => void refresh()} />
        </>
      ) : null}

      {!login && view.setup === 'token' ? (
        <View style={card}>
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
        <View style={card}>
          <Text style={t()}>{view.problem}</Text>
          <Btn theme={theme} label="Temps settings" onPress={openSettings} subtle />
        </View>
      ) : null}

      {ready ? (
        <>
          {/* This branch: badges and icon actions, then the domains as link chips. */}
          <View style={card}>
            <View style={styles.row}>
              <View style={[styles.row, styles.wrap, styles.flex]}>
                <Icon name="git-branch" size={14} color={c.foregroundMuted} />
                <Text style={t(styles.branch)} numberOfLines={1}>
                  {view.branch}
                </Text>
                <Pill theme={theme} color={phaseColor(theme, view.phase)} label={view.label} />
                {view.environmentName ? <Pill theme={theme} color={c.foregroundMuted} label={view.environmentName} /> : null}
                {view.commit ? <Pill theme={theme} color={c.foregroundMuted} label={view.commit} /> : null}
              </View>
              <View style={styles.iconRow}>
                {view.hasEnvironment ? (
                  <IconBtn theme={theme} icon="rocket" label={busy === 'deploy' ? 'Deploying…' : 'Deploy this branch'} disabled={!!busy} onPress={() => act('deploy', () => deploy(input))} />
                ) : null}
                {view.hasEnvironment && view.previousDeploymentId !== null ? (
                  <IconBtn
                    theme={theme}
                    icon="undo-2"
                    label={`Roll back to deployment #${view.previousDeploymentId}`}
                    disabled={!!busy}
                    onPress={() => act('rollback', () => rollback({ ...input, deploymentId: view.previousDeploymentId! }))}
                  />
                ) : null}
                {view.dashboardUrl || o ? (
                  <IconBtn theme={theme} icon="external-link" label="Open in Temps" onPress={() => void openExternalUrl(view.dashboardUrl ?? o!.links.project)} />
                ) : null}
              </View>
            </View>
            {view.commitMessage ? (
              <Text style={[muted, styles.small]} numberOfLines={1}>
                {view.commitMessage}
              </Text>
            ) : null}
            <Domains theme={theme} domains={view.domains} fallback={view.url} />
            {view.hasEnvironment ? null : (
              <>
                <Text style={[muted, styles.small]}>
                  {view.previewsEnabled === false
                    ? `Preview environments are off for ${view.projectSlug}, so pushing this branch will not deploy it.`
                    : 'No preview yet. Push this branch and Temps creates its preview environment.'}
                </Text>
                <View style={[styles.row, styles.wrap]}>
                  <Btn
                    theme={theme}
                    label={busy === 'environment' ? 'Creating…' : 'Create environment and deploy'}
                    disabled={!!busy}
                    onPress={() => act('environment', () => createEnvironment(input))}
                    primary={view.previewsEnabled === false}
                  />
                  {view.previewsEnabled === false && view.previewSettingsUrl ? (
                    <Btn theme={theme} label="Turn on previews" onPress={() => void openExternalUrl(view.previewSettingsUrl!)} subtle />
                  ) : null}
                </View>
              </>
            )}
          </View>

          {view.phase === 'failed' ? (
            <View style={[styles.card, { borderColor: c.statusDanger, backgroundColor: c.surface1 }]}>
              <Text style={t(styles.subheading)}>The latest deployment failed</Text>
              <View style={[styles.row, styles.wrap]}>
                <Btn theme={theme} label={busy === 'task-build' ? 'Starting…' : 'Fix the build with an agent'} disabled={!!busy} onPress={() => void startTask('build')} primary />
                {composer ? (
                  <Btn theme={theme} label="Send log to current agent" disabled={!!busy} onPress={() => sendToAgent('build', () => buildFailureMessage(input))} subtle />
                ) : null}
                {view.dashboardUrl ? <Btn theme={theme} label="Logs" onPress={() => void openExternalUrl(view.dashboardUrl!)} subtle /> : null}
              </View>
            </View>
          ) : null}

          <Segmented theme={theme} value={tab} options={TABS} onChange={(v) => setTab(v as Tab)} />
          <View style={styles.row}>
            <Text style={[muted, styles.small]}>Last 24 hours · {where}</Text>
            <Segmented
              theme={theme}
              small
              value={scope}
              options={[
                { id: 'project', label: 'Project' },
                { id: 'branch', label: 'Branch' },
              ]}
              onChange={(v) => setScope(v as Scope)}
            />
          </View>

          {overviewError && !o ? <Text style={[muted, styles.small]}>{overviewError}</Text> : null}
          {!o && !overviewError ? <ActivityIndicator color={c.foregroundMuted} /> : null}
          {o && scope === 'branch' && !view.hasEnvironment ? <Text style={muted}>This branch has no environment yet, so there is nothing to measure.</Text> : null}

          {o && tab === 'overview' ? (
            <>
              <View style={styles.grid}>
                <Tile
                  theme={theme}
                  title="Visitors"
                  value={o.visitors ? fmt(o.visitors.visitors) : '—'}
                  detail={o.visitors ? `${fmt(o.visitors.pageViews)} page views${trend(o.visitors.trend)}` : 'No analytics yet'}
                  onPress={() => setTab('traffic')}
                />
                <Tile
                  theme={theme}
                  title="Page speed"
                  value={vital(o, 'LCP')?.display ?? '—'}
                  valueColor={vital(o, 'LCP') ? ratingColor(theme, vital(o, 'LCP')!.rating) : undefined}
                  detail={vital(o, 'LCP') ? `LCP p75${vital(o, 'INP') ? ` · INP ${vital(o, 'INP')!.display}` : ''}` : 'No speed data yet'}
                  onPress={() => setTab('speed')}
                />
                <Tile
                  theme={theme}
                  title="Open errors"
                  value={o.errors ? fmt(o.errors.open) : '—'}
                  valueColor={o.errors && o.errors.open > 0 ? c.statusDanger : undefined}
                  detail={o.errors ? (o.errors.open ? `${fmt(o.errors.events)} events in the newest` : 'All clear') : 'Not available'}
                  onPress={() => setTab('errors')}
                />
                <Tile
                  theme={theme}
                  title="Traces"
                  value={o.traces ? fmt(o.traces.total) : '—'}
                  detail={o.traces ? (o.traces.failing ? `${fmt(o.traces.failing)} failing` : 'None failing') : 'No traces yet'}
                  detailColor={o.traces?.failing ? c.statusDanger : undefined}
                  onPress={() => setTab('traces')}
                />
              </View>

              <View style={card}>
                <Text style={t(styles.subheading)}>Hand off to an agent</Text>
                <QuickAction
                  theme={theme}
                  title={o.errors?.open ? `Fix ${o.errors.open > 10 ? 'the 10 newest' : o.errors.open === 1 ? 'the open error' : `${o.errors.open} open errors`}` : 'Fix open errors'}
                  detail={o.errors?.open ? (o.errors.top[0]?.title ?? '') : 'No open errors'}
                  busy={busy === 'task-errors'}
                  disabled={!!busy || !o.errors?.open}
                  onPress={() => void startTask('errors')}
                />
                <QuickAction
                  theme={theme}
                  title="Speed up the slowest pages"
                  detail={
                    o.slowPages.length
                      ? `${o.slowPages[0]!.path} · ${o.slowPages[0]!.vitals.map((v) => `${v.name} ${v.display}`).slice(0, 2).join(' · ')}`
                      : 'No page speed data'
                  }
                  busy={busy === 'task-speed'}
                  disabled={!!busy || (!o.vitals?.length && !o.slowPages.length)}
                  onPress={() => void startTask('speed')}
                />
                <QuickAction
                  theme={theme}
                  title={o.traces?.failing ? `Investigate ${o.traces.failing} failing traces` : 'Investigate slow requests'}
                  detail={
                    o.traces?.failed[0]
                      ? `${o.traces.failed[0].name} · ${ms(o.traces.failed[0].durationMs)}`
                      : o.traces?.slowest[0]
                        ? `Slowest: ${o.traces.slowest[0].name} · ${ms(o.traces.slowest[0].durationMs)}`
                        : 'No traces'
                  }
                  busy={busy === 'task-traces'}
                  disabled={!!busy || !o.traces?.total}
                  onPress={() => void startTask('traces')}
                />
                <Check theme={theme} checked={inWorktree} onPress={() => setInWorktree(!inWorktree)} label="Work in a new worktree" />
                <Text style={[muted, styles.small]}>
                  {`Starts a new ${agentName} agent with the Temps data and the temps_* tools. ${inWorktree ? 'It branches off this checkout, so your work here stays untouched.' : 'It works in this checkout.'}`}
                </Text>
              </View>

              <AutofixCard theme={theme} input={input} view={view} provider={provider} compact onOpen={() => setTab('errors')} />

              {o.deployments.length ? (
                <View style={card}>
                  <View style={styles.row}>
                    <Text style={t(styles.subheading)}>Recent deployments</Text>
                    <Btn theme={theme} label="All" onPress={() => void openExternalUrl(o.links.deployments)} subtle />
                  </View>
                  {o.deployments.slice(0, 4).map((d) => (
                    <Pressable key={d.id} accessibilityRole="link" onPress={() => void openExternalUrl(d.url)} style={styles.listRow}>
                      <View style={[styles.dot, { backgroundColor: phaseColor(theme, d.phase) }]} />
                      <View style={styles.flex}>
                        <Text style={t()} numberOfLines={1}>
                          {d.environment ?? `#${d.id}`}
                          {d.branch ? ` · ${d.branch}` : ''}
                        </Text>
                        <Text style={[muted, styles.small]} numberOfLines={1}>
                          {[d.label, d.commit, d.createdAt ? ago(d.createdAt) : null, d.current ? 'live' : null].filter(Boolean).join(' · ')}
                        </Text>
                      </View>
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </>
          ) : null}

          {o && tab === 'traffic' ? (
            o.traffic ? (
              <>
                <Summary
                  theme={theme}
                  items={[
                    { label: 'Visitors', value: fmt(o.traffic.visitors), hint: o.traffic.returning != null ? `${o.traffic.returning}% returning` : '' },
                    { label: 'Sessions', value: fmt(o.traffic.sessions), hint: '' },
                    { label: 'Pages', value: fmt(o.traffic.pages), hint: '' },
                  ]}
                />
                <VisitorsChart theme={theme} hourly={o.traffic.hourly} />
                {o.traffic.breakdowns.length ? (
                  o.traffic.breakdowns.map((b) => <Breakdown key={b.key} theme={theme} b={b} />)
                ) : (
                  <Text style={muted}>No visitors recorded. Add Temps analytics to the site to see traffic here.</Text>
                )}
                <Btn theme={theme} label="Open analytics in Temps" onPress={() => void openExternalUrl(o.links.analytics)} subtle />
              </>
            ) : (
              <>
                <Summary
                  theme={theme}
                  items={[
                    { label: 'Visitors', value: o.visitors ? fmt(o.visitors.visitors) : '—', hint: o.visitors ? trend(o.visitors.trend).replace(/^ · /, '') : 'No analytics yet' },
                    { label: 'Page views', value: o.visitors ? fmt(o.visitors.pageViews) : '—', hint: o.visitors ? `${fmt(o.visitors.visits)} visits` : '' },
                    { label: 'Bounce rate', value: o.visitors?.bounceRate != null ? `${Math.round(o.visitors.bounceRate)}%` : '—', hint: '' },
                  ]}
                />
                {o.topPages.length ? (
                  <Breakdown
                    theme={theme}
                    b={{
                      key: 'pages',
                      title: 'Top pages',
                      url: `${o.links.analytics}/pages`,
                      items: o.topPages.map((p) => ({ value: p.path, count: p.views, percentage: (p.views / Math.max(1, o.topPages.reduce((n, x) => n + x.views, 0))) * 100 })),
                    }}
                  />
                ) : (
                  <Text style={muted}>No page views recorded. Add Temps analytics to the site to see traffic here.</Text>
                )}
                <Btn theme={theme} label="Open analytics in Temps" onPress={() => void openExternalUrl(o.links.analytics)} subtle />
              </>
            )
          ) : null}

          {o && tab === 'speed' ? (
            <>
              <View style={card}>
                <Text style={t(styles.subheading)}>Core Web Vitals (p75)</Text>
                {o.vitals?.length ? <Vitals theme={theme} vitals={o.vitals} /> : <Text style={muted}>No speed data yet.</Text>}
              </View>
              <View style={card}>
                <Text style={t(styles.subheading)}>Slowest pages</Text>
                {o.slowPages.length ? (
                  o.slowPages.map((p) => (
                    <View key={p.path} style={styles.stack}>
                      <Text style={t()} numberOfLines={1}>
                        {p.path} <Text style={[muted, styles.small]}>{fmt(p.events)} samples</Text>
                      </Text>
                      <Vitals theme={theme} vitals={p.vitals} />
                    </View>
                  ))
                ) : (
                  <Text style={muted}>No per-page data yet.</Text>
                )}
              </View>
              <View style={[styles.row, styles.wrap]}>
                <Btn
                  theme={theme}
                  label={busy === 'task-speed' ? 'Starting…' : 'Speed them up with an agent'}
                  disabled={!!busy || (!o.vitals?.length && !o.slowPages.length)}
                  onPress={() => void startTask('speed')}
                  primary
                />
                <Btn theme={theme} label="Open in Temps" onPress={() => void openExternalUrl(o.links.speed)} subtle />
              </View>
            </>
          ) : null}

          {tab === 'errors' ? (
            <>
              <AutofixCard theme={theme} input={input} view={view} provider={provider} />
              <View style={styles.row}>
                <Text style={t(styles.subheading)}>{errors.length ? `${errors.length} open` : 'Open errors'}</Text>
                {errors.length > 0 ? (
                  <Btn
                    theme={theme}
                    label={selected.size === errors.length ? 'Clear selection' : 'Select all'}
                    onPress={() => setSelected(selected.size === errors.length ? new Set() : new Set(errors.map((e) => e.id)))}
                    subtle
                  />
                ) : null}
              </View>
              {errors.length === 0 ? <Text style={muted}>No open errors on {where}.</Text> : null}

              {selected.size > 0 ? (
                <View style={[styles.card, { borderColor: c.accent, backgroundColor: c.surface1 }]}>
                  <Text style={t()}>{selected.size === 1 ? '1 error selected' : `${selected.size} errors selected`}</Text>
                  <Check theme={theme} checked={inWorktree} onPress={() => setInWorktree(!inWorktree)} label="Work in a new worktree" />
                  <View style={[styles.row, styles.wrap]}>
                    <Btn theme={theme} label={busy === 'fix' ? 'Starting…' : 'Fix with agent'} disabled={!!busy} onPress={() => void fixSelected()} primary />
                    <Btn theme={theme} label="Cancel" onPress={() => setSelected(new Set())} subtle />
                  </View>
                  <Text style={[muted, styles.small]}>
                    {`A new ${agentName} agent gets each error's stack trace and the Temps tools, and fixes them one commit per cause.`}
                  </Text>
                </View>
              ) : null}

              {errors.map((e) => (
                <View key={e.id} style={[styles.errorRow, { borderColor: selected.has(e.id) ? c.accent : c.border, backgroundColor: c.surface1 }]}>
                  <Check theme={theme} checked={selected.has(e.id)} onPress={() => toggle(e.id)} label={`Select ${e.title}`} hideLabel />
                  <Pressable style={styles.flex} disabled={!!busy} onPress={() => toggle(e.id)}>
                    <Text style={t()} numberOfLines={2}>
                      {e.title}
                    </Text>
                    <Text style={[muted, styles.small]}>
                      {e.count}× · {ago(Date.parse(e.lastSeen))}
                    </Text>
                  </Pressable>
                  <View style={styles.rowActions}>
                    {composer ? (
                      <Btn theme={theme} label="To agent" disabled={!!busy} onPress={() => sendToAgent(`error-${e.id}`, () => errorMessage({ ...input, groupId: e.id }))} subtle />
                    ) : null}
                    {o ? <Btn theme={theme} label="Open" onPress={() => void openExternalUrl(`${o.links.errors}/${e.id}`)} subtle /> : null}
                  </View>
                </View>
              ))}
              {errors.length > 0 && selected.size === 0 ? (
                <Text style={[muted, styles.small]}>Select errors to fix them with a new agent{composer ? ', or send one to the current agent' : ''}.</Text>
              ) : null}
            </>
          ) : null}

          {o && tab === 'traces' ? (
            <>
              <View style={styles.grid}>
                <Tile theme={theme} title="Traces" value={o.traces ? fmt(o.traces.total) : '—'} detail="last 24 hours" />
                <Tile
                  theme={theme}
                  title="Failing"
                  value={o.traces ? fmt(o.traces.failing) : '—'}
                  valueColor={o.traces?.failing ? c.statusDanger : undefined}
                  detail={o.traces && o.traces.total ? `${((o.traces.failing / Math.max(o.traces.total, 1)) * 100).toFixed(1)}% of traces` : ''}
                />
              </View>
              <TraceList theme={theme} title="Failing" traces={o.traces?.failed ?? []} empty="No failing traces." />
              <TraceList theme={theme} title="Slowest" traces={o.traces?.slowest ?? []} empty="No traces recorded. Send OpenTelemetry data to Temps to see them here." />
              <View style={[styles.row, styles.wrap]}>
                <Btn
                  theme={theme}
                  label={busy === 'task-traces' ? 'Starting…' : 'Investigate with an agent'}
                  disabled={!!busy || !o.traces?.total}
                  onPress={() => void startTask('traces')}
                  primary
                />
                <Btn theme={theme} label="Open in Temps" onPress={() => void openExternalUrl(o.links.traces)} subtle />
              </View>
            </>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  )
}

function vital(o: OverviewView, name: string) {
  return o.vitals?.find((v) => v.name === name) ?? null
}

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

function ms(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`
}

function trend(pct: number | null): string {
  if (pct == null || !Number.isFinite(pct)) return ''
  return ` · ${pct >= 0 ? '+' : ''}${Math.round(pct)}% vs previous day`
}

export function ago(at: number, now = Date.now()): string {
  if (!Number.isFinite(at)) return ''
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

function ratingColor(theme: Theme, rating: 'good' | 'fair' | 'poor'): string {
  const c = theme.colors
  return rating === 'good' ? c.statusSuccess : rating === 'fair' ? c.statusWarning : c.statusDanger
}

function Pill(p: { theme: Theme; color: string; label: string }) {
  return (
    <View style={[styles.badge, { borderColor: p.color }]}>
      <Text style={{ color: p.color, fontSize: 12 }}>{p.label}</Text>
    </View>
  )
}

function Segmented<T extends string>(p: { theme: Theme; value: T; options: { id: T; label: string }[]; onChange(v: T): void; small?: boolean }) {
  const c = p.theme.colors
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={[styles.segment, { borderColor: c.border, backgroundColor: c.surface1 }]}>
      {p.options.map((o) => {
        const on = o.id === p.value
        return (
          <Pressable
            key={o.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            onPress={() => p.onChange(o.id)}
            style={[p.small ? styles.segSmall : styles.seg, on ? { backgroundColor: c.surface2 } : null]}
          >
            <Text style={{ color: on ? c.foreground : c.foregroundMuted, fontSize: p.small ? 12 : 13, fontWeight: on ? '600' : '400' }}>{o.label}</Text>
          </Pressable>
        )
      })}
    </ScrollView>
  )
}

function Tile(p: { theme: Theme; title: string; value: string; detail: string; valueColor?: string; detailColor?: string; onPress?(): void }) {
  const c = p.theme.colors
  return (
    <Pressable
      accessibilityRole={p.onPress ? 'button' : undefined}
      disabled={!p.onPress}
      onPress={p.onPress}
      style={({ pressed }) => [styles.tile, { borderColor: c.border, backgroundColor: c.surface1, opacity: pressed ? 0.8 : 1 }]}
    >
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{p.title}</Text>
      <Text style={{ color: p.valueColor ?? c.foreground, fontSize: 22, fontWeight: '600' }} numberOfLines={1}>
        {p.value}
      </Text>
      <Text style={{ color: p.detailColor ?? c.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
        {p.detail}
      </Text>
    </Pressable>
  )
}

function QuickAction(p: { theme: Theme; title: string; detail: string; busy: boolean; disabled: boolean; onPress(): void }) {
  const c = p.theme.colors
  return (
    <Pressable
      accessibilityRole="button"
      disabled={p.disabled}
      onPress={p.onPress}
      style={({ pressed }) => [styles.quick, { borderColor: c.border, backgroundColor: c.surface0, opacity: p.disabled ? 0.5 : pressed ? 0.8 : 1 }]}
    >
      <View style={styles.flex}>
        <Text style={{ color: c.foreground, fontWeight: '600' }} numberOfLines={1}>
          {p.title}
        </Text>
        {p.detail ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
            {p.detail}
          </Text>
        ) : null}
      </View>
      {p.busy ? <ActivityIndicator color={c.foregroundMuted} /> : <Text style={{ color: c.accent }}>Start →</Text>}
    </Pressable>
  )
}

function Vitals(p: { theme: Theme; vitals: OverviewView['slowPages'][number]['vitals'] }) {
  const c = p.theme.colors
  return (
    <View style={[styles.row, styles.wrap]}>
      {p.vitals.map((v) => (
        <View key={v.name} style={[styles.vital, { borderColor: ratingColor(p.theme, v.rating) }]}>
          <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{v.name}</Text>
          <Text style={{ color: ratingColor(p.theme, v.rating), fontSize: 13, fontWeight: '600' }}>{v.display}</Text>
        </View>
      ))}
    </View>
  )
}

/** Labelled figures in one bordered strip, split by dividers, like the summary on Temps' analytics page. */
function Summary(p: { theme: Theme; items: { label: string; value: string; hint: string }[] }) {
  const c = p.theme.colors
  return (
    <View style={[styles.summary, { borderColor: c.border, backgroundColor: c.surface1 }]}>
      {p.items.map((it, i) => (
        <View key={it.label} style={[styles.summaryCell, i > 0 ? { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: c.border } : null]}>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
            {it.label}
          </Text>
          <Text style={{ color: c.foreground, fontSize: 22, fontWeight: '600', fontVariant: ['tabular-nums'] }} numberOfLines={1}>
            {it.value}
          </Text>
          {it.hint ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
              {it.hint}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  )
}

function hourLabel(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: 'numeric' })
}

/** Visitors per hour as columns, like the chart on Temps' analytics page. */
function VisitorsChart(p: { theme: Theme; hourly: { at: number; count: number }[] }) {
  const c = p.theme.colors
  if (p.hourly.length < 2) return null
  const max = Math.max(1, ...p.hourly.map((h) => h.count))
  const peak = p.hourly.reduce((a, h) => (h.count > a.count ? h : a))
  return (
    <View style={[styles.card, { borderColor: c.border, backgroundColor: c.surface1 }]}>
      <View style={styles.row}>
        <Text style={{ color: c.foreground, fontSize: 15, fontWeight: '600' }}>Visitors</Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{`Peak ${fmt(peak.count)} at ${hourLabel(peak.at)}`}</Text>
      </View>
      <View style={styles.chart}>
        {p.hourly.map((h) => (
          <View
            key={h.at}
            accessibilityLabel={`${hourLabel(h.at)}: ${h.count} visitors`}
            style={[styles.column, { height: `${Math.max(2, (h.count / max) * 100)}%`, backgroundColor: h.count ? c.accent : c.surface2 }]}
          />
        ))}
      </View>
      <View style={styles.row}>
        <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{hourLabel(p.hourly[0]!.at)}</Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{hourLabel(p.hourly[p.hourly.length - 1]!.at)}</Text>
      </View>
    </View>
  )
}

/** A breakdown card: name, share and visitors over a thin bar per row, with "View all" in Temps. */
function Breakdown(p: { theme: Theme; b: NonNullable<OverviewView['traffic']>['breakdowns'][number] }) {
  const c = p.theme.colors
  return (
    <View style={[styles.card, { borderColor: c.border, backgroundColor: c.surface1 }]}>
      <View style={styles.row}>
        <Text style={{ color: c.foreground, fontSize: 15, fontWeight: '600' }}>{p.b.title}</Text>
        <Pressable accessibilityRole="link" onPress={() => void openExternalUrl(p.b.url)}>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>View all ↗</Text>
        </Pressable>
      </View>
      {p.b.items.map((i) => (
        <View key={i.value} style={styles.stack}>
          <View style={styles.row}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: '500', flexShrink: 1 }} numberOfLines={1}>
              {i.value}
            </Text>
            <Text style={{ color: c.foregroundMuted, fontSize: 13, fontVariant: ['tabular-nums'] }}>{`${i.percentage.toFixed(1)}%   ${fmt(i.count)}`}</Text>
          </View>
          <View style={[styles.thinTrack, { backgroundColor: c.surface2 }]}>
            <View style={[styles.fill, { width: `${Math.max(0, Math.min(100, i.percentage))}%`, backgroundColor: c.accent }]} />
          </View>
        </View>
      ))}
    </View>
  )
}

function TraceList(p: { theme: Theme; title: string; traces: NonNullable<OverviewView['traces']>['failed']; empty: string }) {
  const c = p.theme.colors
  return (
    <View style={[styles.card, { borderColor: c.border, backgroundColor: c.surface1 }]}>
      <Text style={{ color: c.foreground, fontSize: 15, fontWeight: '600' }}>{p.title}</Text>
      {p.traces.length === 0 ? <Text style={{ color: c.foregroundMuted }}>{p.empty}</Text> : null}
      {p.traces.map((tr) => (
        <Pressable key={tr.id} accessibilityRole="link" onPress={() => void openExternalUrl(tr.url)} style={styles.listRow}>
          <View style={[styles.dot, { backgroundColor: tr.errors ? c.statusDanger : c.statusSuccess }]} />
          <View style={styles.flex}>
            <Text style={{ color: c.foreground }} numberOfLines={1}>
              {tr.name}
            </Text>
            <Text style={{ color: c.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
              {[tr.service, ms(tr.durationMs), `${tr.spans} spans`, tr.errors ? `${tr.errors} errors` : null, tr.startedAt ? ago(tr.startedAt) : null]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  )
}

/** Domains as small link chips: custom first, pending ones in amber. */
function Domains(p: { theme: Theme; domains: StatusView['domains']; fallback: string | null }) {
  const c = p.theme.colors
  const list = p.domains.length ? p.domains : p.fallback ? [{ url: p.fallback, custom: false, status: null, redirectTo: null }] : []
  if (list.length === 0) return null
  return (
    <View style={[styles.row, styles.wrap]}>
      {list.map((d) => {
        const pending = !!d.status && d.status !== 'active'
        const color = pending ? c.statusWarning : c.foreground
        return (
          <Pressable
            key={d.url}
            accessibilityRole="link"
            accessibilityLabel={[d.url, d.custom ? 'custom domain' : 'Temps domain', d.status, d.redirectTo ? `redirects to ${d.redirectTo}` : null].filter(Boolean).join(', ')}
            onPress={() => void openExternalUrl(d.url)}
            style={({ pressed }) => [styles.chip, { borderColor: pending ? c.statusWarning : c.border, opacity: pressed ? 0.7 : 1 }]}
          >
            <Icon name={d.redirectTo ? 'corner-up-right' : 'link'} size={12} color={pending ? c.statusWarning : c.foregroundMuted} />
            <Text style={{ color, fontSize: 12 }} numberOfLines={1}>
              {d.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

function IconBtn(p: { theme: Theme; icon: string; label: string; onPress(): void; disabled?: boolean }) {
  const c = p.theme.colors
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={p.label}
      disabled={p.disabled}
      onPress={p.onPress}
      hitSlop={6}
      style={({ pressed }) => [styles.iconBtn, { opacity: p.disabled ? 0.4 : pressed ? 0.6 : 1 }]}
    >
      <Icon name={p.icon} size={16} color={c.foreground} />
    </Pressable>
  )
}

/** Auto-fix for this repository: off by default; when on, new errors start an agent by themselves. */
function AutofixCard(p: {
  theme: Theme
  input: { branch: string | null; directory: string | null }
  view: StatusView
  provider: string | null
  compact?: boolean
  onOpen?(): void
}) {
  const c = p.theme.colors
  const toast = useToast()
  const load = useRpc(autofixRpc)
  const { update } = useTempsSettings()
  const [a, setA] = useState<Awaited<ReturnType<typeof load>> | null>(null)
  const [saving, setSaving] = useState(false)
  const reload = useCallback(async () => {
    try {
      setA(await load(p.input))
    } catch {
      setA(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.input.branch, p.input.directory])
  useEffect(() => {
    void reload()
    const t = setInterval(() => void reload(), 30_000)
    return () => clearInterval(t)
  }, [reload])

  if (!a?.repo || !p.view.projectSlug || !p.view.instanceId) return null
  const repo = a.repo
  const rule = a.rule
  const muted = { color: c.foregroundMuted, fontSize: 12 }

  async function save(change: (r: typeof rule) => typeof rule, done: string) {
    setSaving(true)
    const ok = await update((v) => {
      const next = { ...v.autofix }
      const r = change(next[repo] ?? null)
      if (r) next[repo] = r
      else delete next[repo]
      return { ...v, autofix: next }
    })
    setSaving(false)
    if (ok) toast.show(done, { variant: 'success' })
    else toast.error('The setting could not be saved. Try again.')
    void reload()
  }

  const turnOn = () =>
    save(
      () => ({
        instanceId: p.view.instanceId!,
        projectSlug: p.view.projectSlug!,
        environment: 'production',
        minEvents: 3,
        maxPerDay: 3,
        since: Date.now(),
        cwd: p.input.directory ?? '',
        provider: p.provider,
      }),
      'Auto-fix is on. New errors from now on start an agent.',
    )

  const summary = rule
    ? `${rule.environment === 'production' ? 'Production' : 'All environments'} · errors seen ${rule.minEvents}+ times · up to ${rule.maxPerDay} agents a day`
    : 'Start an agent automatically when a new error shows up in Temps.'

  if (p.compact) {
    return (
      <Pressable
        accessibilityRole="button"
        onPress={p.onOpen}
        style={[styles.quick, { borderColor: rule ? c.accent : c.border, backgroundColor: c.surface1 }]}
      >
        <View style={styles.flex}>
          <Text style={{ color: c.foreground, fontWeight: '600' }}>{rule ? 'Auto-fix is on' : 'Auto-fix new errors'}</Text>
          <Text style={muted} numberOfLines={2}>
            {rule ? `${summary} · ${a.startedToday} today` : summary}
          </Text>
        </View>
        <Text style={{ color: c.accent }}>{rule ? 'Settings →' : 'Set up →'}</Text>
      </Pressable>
    )
  }

  return (
    <View style={[styles.card, { borderColor: rule ? c.accent : c.border, backgroundColor: c.surface1 }]}>
      <View style={styles.row}>
        <Text style={{ color: c.foreground, fontSize: 15, fontWeight: '600' }}>Auto-fix new errors</Text>
        <Pill theme={p.theme} color={rule ? c.statusSuccess : c.foregroundMuted} label={rule ? 'On' : 'Off'} />
      </View>
      <Text style={muted}>{summary}</Text>
      {rule ? (
        <>
          <View style={styles.row}>
            <Text style={muted}>Watch</Text>
            <Segmented
              theme={p.theme}
              small
              value={rule.environment}
              options={[
                { id: 'production', label: 'Production' },
                { id: 'all', label: 'All' },
              ]}
              onChange={(v) => void save((r) => r && { ...r, environment: v as 'production' | 'all' }, 'Saved.')}
            />
          </View>
          <View style={styles.row}>
            <Text style={muted}>After</Text>
            <Segmented
              theme={p.theme}
              small
              value={String(rule.minEvents)}
              options={[
                { id: '1', label: '1 event' },
                { id: '3', label: '3' },
                { id: '10', label: '10' },
              ]}
              onChange={(v) => void save((r) => r && { ...r, minEvents: Number(v) }, 'Saved.')}
            />
          </View>
          <View style={styles.row}>
            <Text style={muted}>Agents a day</Text>
            <Segmented
              theme={p.theme}
              small
              value={String(rule.maxPerDay)}
              options={[
                { id: '1', label: '1' },
                { id: '3', label: '3' },
                { id: '10', label: '10' },
              ]}
              onChange={(v) => void save((r) => r && { ...r, maxPerDay: Number(v) }, 'Saved.')}
            />
          </View>
          <Text style={muted}>
            {`Each agent works in a new worktree off the project's main branch, gets the errors' stack traces and the Temps tools, and you get a notification. Errors from before you turned it on are left alone. ${a.startedToday} started today.`}
          </Text>
          {!a.ready ? <Text style={muted}>Waiting for Paseo to connect to the plugin; it starts on the next check.</Text> : null}
          {a.runs.map((r) => (
            <View key={`${r.at}-${r.errors.join(',')}`} style={styles.listRow}>
              <View style={[styles.dot, { backgroundColor: r.ok ? c.statusSuccess : c.statusDanger }]} />
              <View style={styles.flex}>
                <Text style={{ color: c.foreground }} numberOfLines={1}>
                  {r.title}
                </Text>
                <Text style={muted} numberOfLines={2}>
                  {`${ago(r.at)} · ${r.ok ? `started in ${r.message}` : r.message}`}
                </Text>
              </View>
            </View>
          ))}
          <Btn theme={p.theme} label={saving ? 'Saving…' : 'Turn off'} disabled={saving} onPress={() => void save(() => null, 'Auto-fix is off.')} subtle />
        </>
      ) : (
        <>
          <Text style={muted}>
            Watches production for errors first seen from now on, seen 3+ times, and starts at most 3 agents a day, each in a new worktree off the main branch. You can change these after.
          </Text>
          <Btn theme={p.theme} label={saving ? 'Turning on…' : 'Turn on auto-fix'} disabled={saving || !p.input.directory} onPress={() => void turnOn()} primary />
        </>
      )}
    </View>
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
  rowActions: { gap: 4, alignItems: 'flex-end' },
  flex: { flex: 1, gap: 2 },
  stack: { gap: 4 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tile: { flexGrow: 1, flexBasis: 130, borderWidth: 1, borderRadius: 8, padding: 10, gap: 2 },
  quick: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 8 },
  segment: { flexDirection: 'row', borderWidth: 1, borderRadius: 8, padding: 2, gap: 2 },
  seg: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6 },
  segSmall: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  vital: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3, alignItems: 'center' },
  listRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  fill: { height: 4, borderRadius: 2 },
  thinTrack: { height: 4, borderRadius: 2, overflow: 'hidden' },
  summary: { flexDirection: 'row', borderWidth: 1, borderRadius: 8, overflow: 'hidden' },
  summaryCell: { flex: 1, minWidth: 0, padding: 12, gap: 2 },
  chart: { flexDirection: 'row', alignItems: 'flex-end', height: 72, gap: 2 },
  column: { flex: 1, borderTopLeftRadius: 2, borderTopRightRadius: 2 },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 2 },
  box: { width: 16, height: 16, borderWidth: 1, borderRadius: 4, alignItems: 'center', justifyContent: 'center' },
  domains: { gap: 4 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 4, borderWidth: 1, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, maxWidth: '100%' },
  iconRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  iconBtn: { padding: 4, borderRadius: 6 },
  domainRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
})
