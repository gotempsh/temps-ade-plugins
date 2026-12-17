// Right-sidebar panel. No build step: Orca strips the types and compiles the JSX when it loads.
// It never talks to Temps itself (panel frames have no network); every call goes to the worker.
import {
  atom,
  Badge,
  Button,
  EmptyState,
  Heading,
  Input,
  Link,
  List,
  ListItem,
  on,
  plugin,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  type PanelContext,
  type Tone,
} from 'orca'
import './protocol'
import type { TempsErrorItem, TempsPhase, TempsStatusView } from './temps-client/view'

const REFRESH_MS = 15_000

const status = atom<TempsStatusView | null>(null)
const errors = atom<TempsErrorItem[]>([])
/** Name of the action in flight, so its button shows progress and others wait. */
const busy = atom<string | null>(null)
const notice = atom<{ tone: Tone; text: string } | null>(null)
const tokenDraft = atom('')

const TONE: Record<TempsPhase, Tone> = {
  building: 'warning',
  ready: 'success',
  failed: 'danger',
  inactive: 'neutral',
  none: 'neutral',
}

function message(e: unknown): string {
  return (e as Error)?.message ?? String(e)
}

let refreshing = false
async function refresh(): Promise<void> {
  if (refreshing) return
  refreshing = true
  try {
    const s = await plugin.request('temps.status')
    set(status, s)
    set(errors, s.configured && !s.problem ? (await plugin.request('temps.errors')).errors : [])
  } catch (e) {
    set(notice, { tone: 'danger', text: message(e) })
  } finally {
    refreshing = false
  }
}

async function act(name: string, run: () => Promise<{ message: string } | unknown>): Promise<void> {
  if (read(busy)) return
  set(busy, name)
  set(notice, null)
  try {
    const out = await run()
    const text = (out as { message?: string })?.message
    if (text) set(notice, { tone: 'success', text })
  } catch (e) {
    set(notice, { tone: 'danger', text: message(e) })
  } finally {
    set(busy, null)
    void refresh()
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('temps.changed', () => void refresh()),
    // Switching worktrees changes the branch, so the panel follows the focused workspace.
    on('workspace.changed', () => void refresh()),
  )
  const timer = setInterval(() => {
    if (read(ctx.visible) && !read(busy)) void refresh()
  }, REFRESH_MS)
  ctx.signal.addEventListener('abort', () => clearInterval(timer))
  void refresh()
}

function TokenForm({ replacing }: { replacing: boolean }) {
  const draft = read(tokenDraft)
  return (
    <Stack gap="xs">
      <Input
        label={replacing ? 'New Temps API token' : 'Temps API token'}
        type="password"
        placeholder="tk_…"
        value={draft}
        onChange={(v) => set(tokenDraft, v)}
        onSubmit={() => void saveToken()}
      />
      <Text muted size="xs">
        Create one in Temps under Settings → API keys. It is kept in Orca's encrypted secrets and only the plugin's worker reads it.
      </Text>
      <Row>
        <Button disabled={!draft.trim() || read(busy) !== null} onPress={saveToken}>
          Save token
        </Button>
      </Row>
    </Stack>
  )
}

async function saveToken(): Promise<void> {
  const token = read(tokenDraft)
  await act('token', () => plugin.request('temps.saveToken', { token }))
  set(tokenDraft, '')
}

function Status({ s }: { s: TempsStatusView }) {
  const working = read(busy)
  const canSend = s.agentCount > 0
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Text weight="semibold" truncate>
          {s.branch}
        </Text>
        <Badge tone={TONE[s.phase]}>{s.label}</Badge>
      </Row>
      {s.environmentName ? (
        <Text muted size="xs">
          {s.projectSlug} · {s.environmentName}
          {s.commit ? ` · ${s.commit}` : ''}
          {s.commitMessage ? ` — ${s.commitMessage}` : ''}
        </Text>
      ) : (
        <Text muted size="sm">
          No Temps environment tracks this branch yet. Push it with preview environments enabled, or deploy it now.
        </Text>
      )}
      {s.url ? <Link href={s.url}>{s.url}</Link> : null}
      {s.phase === 'building' ? <Spinner label="Deploying…" /> : null}
      <Row gap="xs" wrap>
        <Button icon="rocket" disabled={working !== null} onPress={() => act('deploy', () => plugin.request('temps.deploy'))}>
          {working === 'deploy' ? 'Deploying…' : 'Deploy'}
        </Button>
        {s.previousDeploymentId !== null ? (
          <Button
            variant="outline"
            disabled={working !== null}
            tooltip={`Roll back to deployment #${s.previousDeploymentId}`}
            onPress={() => act('rollback', () => plugin.request('temps.rollback', { deploymentId: s.previousDeploymentId! }))}
          >
            Roll back
          </Button>
        ) : null}
        {s.dashboardUrl ? <Link href={s.dashboardUrl}>Open in Temps</Link> : null}
      </Row>
      {s.phase === 'failed' ? (
        <Button
          tone="danger"
          variant="outline"
          icon="agent"
          disabled={!canSend || working !== null}
          tooltip={canSend ? 'Paste the failed step and its log into the agent' : 'Start an agent in this workspace first'}
          onPress={() => act('build', () => plugin.request('temps.sendBuildFailure'))}
        >
          Send build failure to agent
        </Button>
      ) : null}
    </Stack>
  )
}

function Errors({ s }: { s: TempsStatusView }) {
  const list = read(errors)
  const canSend = s.agentCount > 0 && read(busy) === null
  if (!s.environmentName) return null
  if (list.length === 0) {
    return <Text muted size="sm">No open errors on this preview.</Text>
  }
  return (
    <List label="Open errors">
      {list.map((e) => (
        <ListItem
          key={e.id}
          icon="bug"
          title={e.title}
          description={`${e.count}× · last ${new Date(e.lastSeen).toLocaleString()}${canSend ? ' · click to send to agent' : ''}`}
          disabled={!canSend}
          onPress={() => act(`error-${e.id}`, () => plugin.request('temps.sendError', { groupId: e.id }))}
        />
      ))}
    </List>
  )
}

export default function Panel() {
  const s = read(status)
  const n = read(notice)
  if (!s) return <Spinner label="Checking Temps…" />

  const needsToken = !s.configured && s.problem?.includes('token')
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Temps</Heading>
        <Button variant="ghost" size="xs" icon="refresh" disabled={read(busy) !== null} onPress={refresh}>
          Refresh
        </Button>
      </Row>
      {n ? <Text tone={n.tone} size="sm">{n.text}</Text> : null}
      {s.problem ? (
        <EmptyState title={s.configured ? 'Temps could not answer' : 'Connect Temps'} description={s.problem} icon="cloud" />
      ) : null}
      {needsToken ? <TokenForm replacing={false} /> : null}
      {s.configured && !s.problem ? (
        <>
          <Status s={s} />
          <Separator />
          <Heading level={3}>Errors</Heading>
          <Errors s={s} />
        </>
      ) : null}
      {s.configured && s.problem?.includes('token') ? <TokenForm replacing /> : null}
      {s.configured ? (
        <Row>
          <Button variant="ghost" size="xs" onPress={() => act('clear', () => plugin.request('temps.clearToken'))}>
            Remove saved token
          </Button>
        </Row>
      ) : null}
      {!s.agentCount && s.configured && !s.problem ? (
        <Text muted size="xs">
          Start an agent in this workspace to send it build failures and errors.
        </Text>
      ) : null}
    </Stack>
  )
}
