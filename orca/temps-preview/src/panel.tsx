// Right-sidebar panel. No build step: Orca strips the types and compiles the JSX when it loads.
// It never talks to Temps itself (panel frames have no network); every call goes to the worker,
// which also keeps the API tokens. Setup happens here: connect instances, sign in, pick a project.
import {
  atom,
  Badge,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Image,
  Input,
  Link,
  List,
  ListItem,
  on,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Skeleton,
  Spinner,
  Stack,
  Text,
  type PanelContext,
  type Tone,
} from 'orca'
import type { PanelLoginState } from './core'
import './protocol'
import type { TempsErrorItem, TempsInstancesView, TempsPhase, TempsProjectItem, TempsProjectPage, TempsStatusView } from './temps-client/view'

const REFRESH_MS = 15_000
const LOGIN_POLL_MS = 2_000

const status = atom<TempsStatusView | null>(null)
const errors = atom<TempsErrorItem[]>([])
const instances = atom<TempsInstancesView | null>(null)
/** Name of the action in flight, so its button shows progress and others wait. */
const busy = atom<string | null>(null)
const notice = atom<{ tone: Tone; text: string } | null>(null)
/** The instances screen, opened from the header; it also opens by itself when nothing is set up. */
const managing = atom(false)
const login = atom<{ loginId: string; serverUrl: string; state: PanelLoginState } | null>(null)

const urlDraft = atom('')
const nameDraft = atom('')
const tokenDraft = atom('')
const bindInstanceDraft = atom('')
/** The page of projects the picker shows; null while the first page loads. */
const projectPage = atom<TempsProjectPage | null>(null)
const projectError = atom<string | null>(null)
const projectSearch = atom('')
const bindSlugDraft = atom('')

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

/** Bundled framework logos (assets/presets), as Temps' own dashboard shows them. */
const PRESET_LOGOS: Record<string, string> = {
  angular: 'angular', astro: 'astro', autopack: 'autopack', custom: 'custom', dart: 'dart', deno: 'deno',
  django: 'django', docker: 'docker', dockercompose: 'docker', dockerfile: 'dockerfile', docusaurus: 'docusaurus',
  dotnet: 'dotnet', elixir: 'elixir', fastapi: 'fastapi', flask: 'flask', go: 'go', java: 'java', laravel: 'laravel',
  nextjs: 'nextjs', nixpacks: 'nixpacks', nixpacksnode: 'nodejs', nixpacksstatic: 'static', node: 'nodejs',
  nodejs: 'nodejs', nuxt: 'nuxt', php: 'php', python: 'python', rails: 'rails', react: 'react', remix: 'remix',
  rsbuild: 'rsbuild', ruby: 'ruby', rust: 'rust', solidstart: 'solidstart', static: 'static', sveltekit: 'sveltekit',
  vite: 'vite', vue: 'vue',
}
export function presetLogo(preset: string | null): string {
  return `assets/presets/${(preset && PRESET_LOGOS[preset]) || 'custom'}.png`
}

/** Only the latest request may fill the list, so fast typing never shows an older search. */
let projectRequest = 0
let searchTimer: ReturnType<typeof setTimeout> | null = null
async function loadProjects(instanceId: string, page = 1, search = read(projectSearch)): Promise<void> {
  if (!instanceId) return
  const id = ++projectRequest
  set(projectError, null)
  try {
    const result = await plugin.request('temps.projects', { instanceId, page, search })
    if (id === projectRequest) set(projectPage, result)
  } catch (e) {
    if (id === projectRequest) {
      set(projectPage, null)
      set(projectError, message(e))
    }
  }
}
/** Loads the first page unless the picker already shows this instance. */
function ensureProjects(instanceId: string): void {
  const p = read(projectPage)
  if (instanceId && (!p || p.instanceId !== instanceId) && !read(projectError)) void loadProjects(instanceId, 1)
}

let refreshing = false
async function refresh(): Promise<void> {
  if (refreshing) return
  refreshing = true
  try {
    if (read(login)) await pollLogin()
    const [s, list] = await Promise.all([plugin.request('temps.status'), plugin.request('temps.instances')])
    set(status, s)
    set(instances, list)
    if (!read(bindInstanceDraft) || !list.instances.some((i) => i.id === read(bindInstanceDraft))) {
      set(bindInstanceDraft, list.activeInstanceId ?? list.instances[0]?.id ?? '')
    }
    if (list.instances.length > 0 && (s.setup === 'project' || read(managing))) ensureProjects(read(bindInstanceDraft))
    set(errors, s.configured && !s.problem ? (await plugin.request('temps.errors')).errors : [])
  } catch (e) {
    set(notice, { tone: 'danger', text: message(e) })
  } finally {
    refreshing = false
  }
}

async function act(name: string, run: () => Promise<{ message: string } | unknown>): Promise<boolean> {
  if (read(busy)) return false
  set(busy, name)
  set(notice, null)
  let ok = false
  try {
    const out = await run()
    const text = (out as { message?: string })?.message
    if (text) set(notice, { tone: 'success', text })
    ok = true
  } catch (e) {
    set(notice, { tone: 'danger', text: message(e) })
  } finally {
    set(busy, null)
    void refresh()
  }
  return ok
}

async function openSignInPage(): Promise<void> {
  const l = read(login)
  if (l?.state.status !== 'pending') return
  try {
    const r = await shell.openExternal(l.state.verificationUrl)
    if (!r.opened) set(notice, { tone: 'warning', text: 'The browser did not open. Copy the address below into it.' })
  } catch {
    set(notice, { tone: 'warning', text: 'The browser did not open. Copy the address below into it.' })
  }
}

async function signIn(serverUrl: string, name?: string | null): Promise<void> {
  if (read(busy)) return
  set(busy, 'login')
  set(notice, null)
  try {
    const { loginId, state } = await plugin.request('temps.login.start', { serverUrl, name: name || null })
    set(login, { loginId, serverUrl, state })
    await openSignInPage()
  } catch (e) {
    set(notice, { tone: 'danger', text: message(e) })
  } finally {
    set(busy, null)
  }
}

/** True once the sign-in finished (either way). */
async function pollLogin(): Promise<boolean> {
  const l = read(login)
  if (!l || l.state.status !== 'pending') return false
  try {
    const state = await plugin.request('temps.login.poll', { loginId: l.loginId })
    if (state.status === 'pending') return false
    set(login, null)
    if (state.status === 'approved') {
      set(notice, { tone: 'success', text: `Signed in to ${state.instanceName}.` })
      set(urlDraft, '')
      set(nameDraft, '')
      set(managing, false)
    } else {
      set(notice, { tone: 'danger', text: state.message })
    }
  } catch (e) {
    set(login, null)
    set(notice, { tone: 'danger', text: message(e) })
  }
  return true
}

async function cancelLogin(): Promise<void> {
  const l = read(login)
  set(login, null)
  if (l) await plugin.request('temps.login.cancel', { loginId: l.loginId }).catch(() => {})
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('temps.changed', () => void refresh()),
    // Switching worktrees changes the branch, so the panel follows the focused workspace.
    on('workspace.changed', () => void refresh()),
  )
  const timer = setInterval(() => {
    if (read(ctx.visible) && !read(busy) && !read(login)) void refresh()
  }, REFRESH_MS)
  const loginTimer = setInterval(() => void pollLogin().then((done) => (done ? refresh() : undefined)), LOGIN_POLL_MS)
  ctx.signal.addEventListener('abort', () => {
    clearInterval(timer)
    clearInterval(loginTimer)
  })
  void refresh()
}

// ---- setup ------------------------------------------------------------------

function LoginWaiting({ l }: { l: { serverUrl: string; state: PanelLoginState } }) {
  if (l.state.status !== 'pending') return null
  return (
    <Stack gap="sm">
      <Callout tone="accent" icon="link" title="Approve the sign-in in your browser">
        Temps opens a page asking to approve this computer. Check it shows this code:
      </Callout>
      <Code block>{l.state.userCode}</Code>
      <Spinner label="Waiting for approval…" />
      <Row gap="xs" wrap>
        <Button icon="open-external" onPress={openSignInPage}>
          Open sign-in page
        </Button>
        <Button variant="ghost" onPress={cancelLogin}>
          Cancel
        </Button>
      </Row>
      <Text muted size="xs">
        If the browser did not open, go to this address:
      </Text>
      <Code block>{l.state.verificationUrl}</Code>
      <Link href={l.state.verificationUrl}>Open it from here</Link>
    </Stack>
  )
}

function ConnectForm({ first }: { first: boolean }) {
  const url = read(urlDraft)
  const token = read(tokenDraft)
  const working = read(busy)
  const validUrl = /^https?:\/\/\S+/.test(url.trim())
  return (
    <Stack gap="sm">
      {first ? (
        <Text muted size="sm">
          See this branch's preview, deploy or roll back, and send build failures and runtime errors to your agent.
        </Text>
      ) : null}
      <Input
        label="Temps server URL"
        placeholder="https://temps.example.com"
        value={url}
        invalid={!!url.trim() && !validUrl}
        onChange={(v) => set(urlDraft, v)}
        onSubmit={() => (validUrl ? void signIn(url.trim(), read(nameDraft)) : undefined)}
      />
      <Input label="Name (optional)" placeholder="Shown when you have several instances" value={read(nameDraft)} onChange={(v) => set(nameDraft, v)} />
      <Row gap="xs" wrap>
        <Button icon="link" disabled={!validUrl || working !== null} onPress={() => signIn(url.trim(), read(nameDraft))}>
          {working === 'login' ? 'Starting…' : 'Sign in with browser'}
        </Button>
      </Row>
      <Collapsible title="Use an API token instead" description="For servers without browser sign-in, or a key you already have.">
        <Stack gap="xs">
          <Input label="API token" type="password" placeholder="tk_…" value={token} onChange={(v) => set(tokenDraft, v)} />
          <Text muted size="xs">Create one in Temps under Settings → API keys. It is kept in Orca's encrypted secrets.</Text>
          <Row>
            <Button
              variant="outline"
              disabled={!validUrl || !token.trim() || working !== null}
              onPress={async () => {
                const ok = await act('add', () =>
                  plugin.request('temps.addInstance', { serverUrl: url.trim(), token, name: read(nameDraft) || null }),
                )
                if (ok) {
                  set(tokenDraft, '')
                  set(urlDraft, '')
                  set(nameDraft, '')
                  set(managing, false)
                }
              }}
            >
              {working === 'add' ? 'Checking…' : 'Add with token'}
            </Button>
          </Row>
        </Stack>
      </Collapsible>
    </Stack>
  )
}

function InstanceList({ v }: { v: TempsInstancesView }) {
  const working = read(busy)
  if (v.instances.length === 0) return null
  return (
    <Stack gap="xs">
      <Heading level={3}>Instances</Heading>
      {v.instances.map((i) => (
        <Row key={i.id} justify="between" align="center" gap="xs">
          <Stack gap="none">
            <Row gap="xs" align="center">
              <Text weight="semibold" truncate>
                {i.name}
              </Text>
              {i.id === v.activeInstanceId ? <Badge tone="accent">this repo</Badge> : null}
              {!i.signedIn ? <Badge tone="warning">signed out</Badge> : null}
            </Row>
            <Text muted size="xs" truncate>
              {i.serverUrl}
              {i.email ? ` · ${i.email}` : ''}
            </Text>
          </Stack>
          <Row gap="none">
            {!i.signedIn ? (
              <IconButton icon="link" label={`Sign in to ${i.name}`} disabled={working !== null} onPress={() => signIn(i.serverUrl, i.name)} />
            ) : null}
            <IconButton
              icon="delete"
              label={`Remove ${i.name}`}
              tooltip={i.minted ? 'Remove, and revoke the key sign-in created' : 'Remove from this plugin'}
              disabled={working !== null}
              onPress={() => act(`remove-${i.id}`, () => plugin.request('temps.removeInstance', { id: i.id }))}
            />
          </Row>
        </Row>
      ))}
    </Stack>
  )
}

async function bindProject(instanceId: string, projectSlug: string | null): Promise<void> {
  const ok = await act(`bind:${projectSlug ?? ''}`, () => plugin.request('temps.bind', { instanceId, projectSlug }))
  if (ok) {
    set(bindSlugDraft, '')
    set(managing, false)
  }
}

/** "just now", "5m ago", "3h ago", "2d ago", "4mo ago": Orca builds without RelativeTime show this. */
export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24)
  if (d < 30) return `${d}d ago`
  const mo = Math.round(d / 30)
  return mo < 12 ? `${mo}mo ago` : `${Math.round(mo / 12)}y ago`
}

/** A whole-row press target: Orca's ListItem may hold any content as long as nothing inside it is pressable. */
function ProjectRow({ p, instanceId, v, where }: { p: TempsProjectItem; instanceId: string; v: TempsInstancesView; where?: string }) {
  const working = read(busy)
  const current = v.binding?.instanceId === instanceId && (v.binding.projectSlug ?? v.detectedSlug) === p.slug
  const detected = p.slug === v.detectedSlug
  const checking = working === `bind:${p.slug}`
  const note = checking
    ? 'Checking…'
    : [current ? 'In use here' : detected ? 'Matches the git remote' : null, where ?? null, p.lastDeployedAt ? `deployed ${ago(p.lastDeployedAt)}` : 'never deployed']
        .filter(Boolean)
        .join(' · ')
  return (
    <ListItem current={current} disabled={working !== null && !checking} onPress={current ? undefined : () => bindProject(instanceId, p.slug)}>
      <Row gap="sm" align="center">
        <Image src={presetLogo(p.preset)} alt={p.preset ? `${p.preset} logo` : ''} size="sm" rounded />
        <Stack gap="none">
          <Text weight="semibold" truncate>
            {p.name}
          </Text>
          {p.repo && p.repo !== p.name ? (
            <Text muted size="xs" truncate>
              {p.repo}
            </Text>
          ) : null}
          <Text size="xs" tone={current || detected ? 'accent' : undefined} muted={!current && !detected} truncate>
            {note.charAt(0).toUpperCase() + note.slice(1)}
          </Text>
        </Stack>
      </Row>
    </ListItem>
  )
}

function BindForm({ v }: { v: TempsInstancesView }) {
  const working = read(busy)
  const instanceId = read(bindInstanceDraft)
  const page = read(projectPage)
  const shown = page?.instanceId === instanceId ? page : null
  const listError = read(projectError)
  const search = read(projectSearch)
  if (v.instances.length === 0) return null
  const pages = shown ? Math.max(1, Math.ceil(shown.total / shown.perPage)) : 1
  const typed = read(bindSlugDraft).trim()
  const manyInstances = new Set(v.matches.map((m) => m.instanceId)).size > 1
  const all = (
    <AllProjects v={v} instanceId={instanceId} shown={shown} listError={listError} search={search} pages={pages} typed={typed} working={working} />
  )
  return (
    <Stack gap="sm">
      <Heading level={3}>Choose the project</Heading>
      <Text muted size="xs" truncate>
        {v.remote ?? v.checkout ?? 'No git checkout found for this workspace; the choice is kept for this workspace.'}
      </Text>
      {v.matches.length > 0 ? (
        <>
          <Text size="sm">{`${v.matches.length === 1 ? 'This project deploys' : 'These projects deploy'} this repository:`}</Text>
          <List label="Projects that deploy this repository">
            {v.matches.map((m) => (
              <ProjectRow key={`${m.instanceId}:${m.project.slug}`} p={m.project} instanceId={m.instanceId} v={v} where={manyInstances ? m.instanceName : undefined} />
            ))}
          </List>
          <Collapsible title="Another project">{all}</Collapsible>
        </>
      ) : (
        all
      )}
    </Stack>
  )
}

function AllProjects({
  v,
  instanceId,
  shown,
  listError,
  search,
  pages,
  typed,
  working,
}: {
  v: TempsInstancesView
  instanceId: string
  shown: TempsProjectPage | null
  listError: string | null
  search: string
  pages: number
  typed: string
  working: string | null
}) {
  return (
    <Stack gap="sm">
      {v.instances.length > 1 ? (
        <Select
          label="Temps instance"
          value={instanceId}
          options={v.instances.map((i) => ({ value: i.id, label: i.name }))}
          onChange={(id) => {
            set(bindInstanceDraft, id)
            set(projectPage, null)
            set(projectError, null)
            void loadProjects(id, 1)
          }}
        />
      ) : null}
      <Input
        label="Search projects"
        labelHidden
        type="search"
        placeholder="Search projects"
        value={search}
        onChange={(q) => {
          set(projectSearch, q)
          if (searchTimer) clearTimeout(searchTimer)
          searchTimer = setTimeout(() => void loadProjects(instanceId, 1, q), 300)
        }}
        onSubmit={(q) => void loadProjects(instanceId, 1, q)}
      />
      {listError ? (
        <Callout tone="warning" title="Could not list projects">
          <Stack gap="xs">
            <Text size="sm">{listError}</Text>
            <Row>
              <Button variant="outline" size="sm" onPress={() => void loadProjects(instanceId, 1)}>
                Retry
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : !shown ? (
        <Skeleton shape="block" lines={3} label="Loading projects" />
      ) : shown.projects.length === 0 ? (
        <Text muted size="sm">
          {shown.search ? `No project matches "${shown.search}".` : 'No projects on this instance yet.'}
        </Text>
      ) : (
        <List label="Projects">
          {shown.projects.map((p) => (
            <ProjectRow key={p.slug} p={p} instanceId={instanceId} v={v} />
          ))}
        </List>
      )}
      {shown && pages > 1 ? (
        <Row justify="between" align="center">
          <Button variant="ghost" size="sm" disabled={shown.page <= 1} onPress={() => void loadProjects(instanceId, shown.page - 1, shown.search)}>
            Previous
          </Button>
          <Text muted size="xs">{`Page ${shown.page} of ${pages} · ${shown.total} projects`}</Text>
          <Button variant="ghost" size="sm" disabled={shown.page >= pages} onPress={() => void loadProjects(instanceId, shown.page + 1, shown.search)}>
            Next
          </Button>
        </Row>
      ) : null}
      <Collapsible title="Type a project slug instead" defaultOpen={listError !== null}>
        <Stack gap="xs">
          <Input
            label="Project slug"
            placeholder={v.detectedSlug ? `${v.detectedSlug} (from the git remote)` : 'my-app'}
            value={read(bindSlugDraft)}
            onChange={(s) => set(bindSlugDraft, s)}
          />
          <Row>
            <Button
              variant="outline"
              disabled={!instanceId || (!typed && !v.detectedSlug) || working !== null}
              onPress={() => bindProject(instanceId, typed || null)}
            >
              {working === `bind:${typed}` ? 'Checking…' : 'Use this slug'}
            </Button>
          </Row>
        </Stack>
      </Collapsible>
    </Stack>
  )
}

function Manage({ v, first }: { v: TempsInstancesView; first: boolean }) {
  return (
    <Stack gap="md">
      <InstanceList v={v} />
      <BindForm v={v} />
      {v.instances.length > 0 ? <Separator /> : null}
      <Heading level={3}>{first ? 'Connect Temps' : 'Add an instance'}</Heading>
      <ConnectForm first={first} />
    </Stack>
  )
}

// ---- status ------------------------------------------------------------------

/** Nothing tracks this branch: say what pushing will do, and offer an environment for it. */
function NoEnvironment({ s }: { s: TempsStatusView }) {
  const working = read(busy)
  return (
    <Stack gap="sm">
      <Text muted size="sm">
        {s.previewsEnabled === false
          ? `Preview environments are off for ${s.projectSlug}, so pushing this branch will not deploy it.`
          : `No preview yet. Push this branch and Temps creates its preview environment.`}
      </Text>
      <Row gap="xs" wrap align="center">
        <Button
          variant={s.previewsEnabled === false ? 'solid' : 'outline'}
          icon="add"
          disabled={working !== null}
          tooltip="A regular environment: it deploys every push to this branch and stays until you delete it in Temps"
          onPress={() => act('environment', () => plugin.request('temps.createEnvironment'))}
        >
          {working === 'environment' ? 'Creating…' : 'Create environment and deploy'}
        </Button>
        {s.previewsEnabled === false && s.previewSettingsUrl ? <Link href={s.previewSettingsUrl}>Turn on previews</Link> : null}
      </Row>
    </Stack>
  )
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
      ) : null}
      {s.domains.length > 0 ? (
        <Stack gap="xs">
          {s.domains.map((d) => (
            <Row key={d.url} gap="xs" align="center">
              <Link href={d.url}>{d.url.replace(/^https?:\/\//, '')}</Link>
              <Text muted size="xs" truncate>
                {[d.custom ? 'custom' : null, d.status && d.status !== 'active' ? d.status : null, d.redirectTo ? `→ ${d.redirectTo}` : null]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </Row>
          ))}
        </Stack>
      ) : s.url ? (
        <Link href={s.url}>{s.url}</Link>
      ) : null}
      {s.phase === 'building' ? <Spinner label="Deploying…" /> : null}
      {s.hasEnvironment ? (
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
      ) : (
        <NoEnvironment s={s} />
      )}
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

function Body({ s, v }: { s: TempsStatusView; v: TempsInstancesView }) {
  const l = read(login)
  if (l) return <LoginWaiting l={l} />
  if (s.setup === 'server' || read(managing)) return <Manage v={v} first={v.instances.length === 0} />
  if (s.setup === 'workspace') return <EmptyState title="No workspace" description={s.problem ?? undefined} icon="folder" />
  if (s.setup === 'token') {
    const inst = v.instances.find((i) => i.id === s.instanceId)
    return (
      <Stack gap="sm">
        <Callout tone="warning" title={inst ? `Sign in to ${inst.name}` : 'Sign in again'}>
          {s.problem}
        </Callout>
        {inst ? (
          <Row>
            <Button icon="link" disabled={read(busy) !== null} onPress={() => signIn(inst.serverUrl, inst.name)}>
              Sign in with browser
            </Button>
          </Row>
        ) : null}
      </Stack>
    )
  }
  if (s.setup === 'project') {
    return (
      <Stack gap="sm">
        <Callout tone="accent" title="Which project is this?">
          {s.problem}
        </Callout>
        <BindForm v={v} />
      </Stack>
    )
  }
  if (s.problem) {
    return <Callout tone="danger" title="Temps could not answer">{s.problem}</Callout>
  }
  return (
    <>
      <Status s={s} />
      <Separator />
      <Heading level={3}>Errors</Heading>
      <Errors s={s} />
      {!s.agentCount ? (
        <Text muted size="xs">
          Start an agent in this workspace to send it build failures and errors.
        </Text>
      ) : null}
    </>
  )
}

export default function Panel() {
  const s = read(status)
  const v = read(instances)
  const n = read(notice)
  if (!s || !v) return <Spinner label="Checking Temps…" />
  const canManage = v.instances.length > 0 && s.setup !== 'server'
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading>Temps</Heading>
          {s.instanceName && v.instances.length > 1 ? <Badge>{s.instanceName}</Badge> : null}
        </Row>
        <Row gap="none">
          {canManage ? (
            <IconButton
              icon={read(managing) ? 'close' : 'settings'}
              label={read(managing) ? 'Close instances' : 'Instances and sign-in'}
              onPress={() => {
                set(managing, !read(managing))
                if (read(managing)) ensureProjects(read(bindInstanceDraft))
              }}
            />
          ) : null}
          <IconButton icon="refresh" label="Refresh" disabled={read(busy) !== null} onPress={refresh} />
        </Row>
      </Row>
      {n ? <Text tone={n.tone} size="sm">{n.text}</Text> : null}
      <Body s={s} v={v} />
    </Stack>
  )
}
