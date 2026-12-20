// Right-sidebar panel. No build step: Orca strips the types and compiles the JSX when it loads.
// It never talks to Temps itself (panel frames have no network); every call goes to the worker,
// which also keeps the API tokens. Setup happens here: connect instances, sign in, pick a project.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Grid,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Image,
  Input,
  Link,
  Progress,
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
  Switch,
  Stack,
  Text,
  ui,
  type PanelContext,
  type Tone,
} from 'orca'
import type { PanelAutofix, PanelLoginState } from './core'
import './protocol'
import type { TempsBreakdown, TempsErrorItem, TempsInstancesView, TempsOverview, TempsTraffic, TempsPhase, TempsProjectItem, TempsProjectPage, TempsScope, TempsStatusView, TempsTaskKind, TempsTraceItem, TempsVital } from './temps-client/view'

const REFRESH_MS = 15_000
const OVERVIEW_MS = 60_000
/** A success message goes away by itself; errors stay until the next action. */
const NOTICE_MS = 6_000
const LOGIN_POLL_MS = 2_000

const status = atom<TempsStatusView | null>(null)
const errors = atom<TempsErrorItem[]>([])
type Tab = 'overview' | 'traffic' | 'speed' | 'errors' | 'traces'
const tab = atom<Tab>('overview')
const scope = atom<TempsScope>('project')
const overview = atom<TempsOverview | null>(null)
const overviewError = atom<string | null>(null)
const autofix = atom<PanelAutofix | null>(null)
/** Quick actions start their agent in a new worktree unless switched off. */
const inWorktree = atom(true)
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
    const ready = s.configured && !s.problem
    set(errors, ready ? (await plugin.request('temps.errors', { scope: read(scope) })).errors : [])
    if (!ready) set(overview, null)
    else if (!read(overview) || read(overview)!.scope !== read(scope)) void loadOverview()
  } catch (e) {
    set(notice, { tone: 'danger', text: message(e) })
  } finally {
    refreshing = false
  }
}

/** Only the latest request may fill the overview, so switching scope never shows an older answer. */
let overviewRequest = 0
async function loadAutofix(): Promise<void> {
  try {
    set(autofix, await plugin.request('temps.autofix'))
  } catch {
    set(autofix, null)
  }
}

async function loadOverview(): Promise<void> {
  void loadAutofix()
  const id = ++overviewRequest
  try {
    const o = await plugin.request('temps.overview', { scope: read(scope) })
    if (id === overviewRequest) {
      set(overview, o)
      set(overviewError, null)
    }
  } catch (e) {
    if (id === overviewRequest) set(overviewError, message(e))
  }
}

function setScope(next: TempsScope): void {
  if (next === read(scope)) return
  set(scope, next)
  set(overview, null)
  void loadOverview()
  void plugin.request('temps.errors', { scope: next }).then((r) => set(errors, r.errors), () => {})
}

async function act(name: string, run: () => Promise<{ message: string } | unknown>): Promise<boolean> {
  if (read(busy)) return false
  set(busy, name)
  set(notice, null)
  let ok = false
  try {
    const out = await run()
    const text = (out as { message?: string })?.message
    if (text) {
      const shown = { tone: 'success' as Tone, text }
      set(notice, shown)
      setTimeout(() => {
        if (read(notice) === shown) set(notice, null)
      }, NOTICE_MS)
    }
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
  const overviewTimer = setInterval(() => {
    if (read(ctx.visible) && read(overview)) void loadOverview()
  }, OVERVIEW_MS)
  const loginTimer = setInterval(() => void pollLogin().then((done) => (done ? refresh() : undefined)), LOGIN_POLL_MS)
  ctx.signal.addEventListener('abort', () => {
    clearInterval(timer)
    clearInterval(loginTimer)
    clearInterval(overviewTimer)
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
        <Image src={presetLogo(p.preset)} alt={p.preset ? `${p.preset} logo` : ''} size="xs" rounded />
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

/** Domains as small link chips: custom first; pending ones in amber; details on hover. */
function Domains({ s }: { s: TempsStatusView }) {
  const list = s.domains.length ? s.domains : s.url ? [{ url: s.url, custom: false, status: null, redirectTo: null }] : []
  if (list.length === 0) return null
  return (
    <Row gap="xs" wrap>
      {list.map((d) => (
        <Button
          key={d.url}
          size="xs"
          variant="outline"
          icon="link"
          tone={d.status && d.status !== 'active' ? 'warning' : undefined}
          tooltip={[d.url, d.custom ? 'custom domain' : 'Temps domain', d.status ?? null, d.redirectTo ? `redirects to ${d.redirectTo}` : null].filter(Boolean).join(' · ')}
          onPress={() => shell.openExternal(d.url)}
        >
          {d.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}
        </Button>
      ))}
    </Row>
  )
}

/** This branch in two lines: badges and icon actions, then the domains. */
function Status({ s }: { s: TempsStatusView }) {
  const working = read(busy)
  const o = read(overview)
  return (
    <Card>
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Row gap="xs" align="center" wrap>
            <Text weight="semibold" truncate>
              {s.branch}
            </Text>
            <Badge tone={TONE[s.phase]}>{s.label}</Badge>
            {s.environmentName ? <Badge>{s.environmentName}</Badge> : null}
            {s.commit ? <Badge>{s.commit}</Badge> : null}
          </Row>
          <Row gap="none" align="center">
            {s.hasEnvironment ? (
              <IconButton
                icon="rocket"
                size="sm"
                label={working === 'deploy' ? 'Deploying…' : 'Deploy this branch'}
                disabled={working !== null}
                onPress={() => act('deploy', () => plugin.request('temps.deploy'))}
              />
            ) : null}
            {s.hasEnvironment && s.previousDeploymentId !== null ? (
              <IconButton
                icon="layers"
                size="sm"
                label={`Roll back to deployment #${s.previousDeploymentId}`}
                disabled={working !== null}
                onPress={() => act('rollback', () => plugin.request('temps.rollback', { deploymentId: s.previousDeploymentId! }))}
              />
            ) : null}
            {o || s.dashboardUrl ? (
              <IconButton icon="open-external" size="sm" label="Open in Temps" onPress={() => shell.openExternal(s.dashboardUrl ?? o!.links.project)} />
            ) : null}
          </Row>
        </Row>
        {s.commitMessage ? (
          <Text muted size="xs" truncate>
            {s.commitMessage}
          </Text>
        ) : null}
        <Domains s={s} />
        {s.phase === 'building' ? <Spinner label="Deploying…" /> : null}
        {s.hasEnvironment ? null : <NoEnvironment s={s} />}
      </Stack>
    </Card>
  )
}

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'traffic', label: 'Traffic' },
  { id: 'speed', label: 'Speed' },
  { id: 'errors', label: 'Errors' },
  { id: 'traces', label: 'Traces' },
]

const RATING: Record<TempsVital['rating'], Tone> = { good: 'success', fair: 'warning', poor: 'danger' }

export function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

function ms(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`
}

/** Switches tabs; plain buttons so it works on every Orca this plugin supports. */
function TabBar() {
  const current = read(tab)
  return (
    <Row gap="xs" wrap>
      {TABS.map((t) => (
        <Button key={t.id} size="sm" variant={t.id === current ? 'solid' : 'ghost'} onPress={() => set(tab, t.id)}>
          {t.label}
        </Button>
      ))}
    </Row>
  )
}

function ScopeBar({ s }: { s: TempsStatusView }) {
  const current = read(scope)
  return (
    <Row justify="between" align="center">
      <Text muted size="xs">{`Last 24 hours · ${current === 'branch' ? 'this branch' : 'all environments'}`}</Text>
      <Row gap="none">
        <Button size="xs" variant={current === 'project' ? 'outline' : 'ghost'} onPress={() => setScope('project')}>
          Project
        </Button>
        <Button size="xs" variant={current === 'branch' ? 'outline' : 'ghost'} disabled={!s.hasEnvironment} onPress={() => setScope('branch')}>
          Branch
        </Button>
      </Row>
    </Row>
  )
}

/** One figure of the at-a-glance card: label, value, detail, all left-aligned. */
function Stat({ title, value, detail, tone }: { title: string; value: string; detail?: string; tone?: Tone; open?: Tab }) {
  return (
    <Stack gap="none">
      <Text muted size="xs" truncate>
        {title}
      </Text>
      <Heading level={2}>
        <Text tone={tone} weight="semibold">
          {value}
        </Text>
      </Heading>
      {detail ? (
        <Text muted size="xs" truncate>
          {detail}
        </Text>
      ) : null}
    </Stack>
  )
}

/** Figures in as many equal columns as the panel fits (one column on Orca without Grid). */
function Stats({ items }: { items: Parameters<typeof Stat>[0][] }) {
  const cells = items.map((it) => <Stat key={it.title} {...it} />)
  return <Card>{ui.has('Grid') ? <Grid minItemWidth="xs" gap="md">{cells}</Grid> : <Stack gap="md">{cells}</Stack>}</Card>
}

function Vitals({ vitals }: { vitals: TempsVital[] }) {
  return (
    <Row gap="xs" wrap>
      {vitals.map((v) => (
        <Badge key={v.name} tone={RATING[v.rating]}>{`${v.name} ${v.display}`}</Badge>
      ))}
    </Row>
  )
}

/** A quick action: starts a new agent on a task built from Temps data. */
function Handoff({ kind, title, detail, enabled }: { kind: TempsTaskKind; title: string; detail: string; enabled: boolean }) {
  const working = read(busy)
  return (
    <ListItem
      icon="agent"
      title={working === `task-${kind}` ? 'Starting an agent…' : title}
      description={detail}
      disabled={!enabled || working !== null}
      onPress={() =>
        act(`task-${kind}`, () =>
          plugin.request('temps.startTask', { kind, scope: kind === 'build' ? 'branch' : read(scope), worktree: read(inWorktree) }),
        )
      }
    />
  )
}

function WorktreeSwitch() {
  return (
    <Switch
      label="Start agents in a new worktree"
      checked={read(inWorktree)}
      onChange={(on) => set(inWorktree, on)}
    />
  )
}

function OverviewTab({ o }: { o: TempsOverview }) {
  const lcp = o.vitals?.find((v) => v.name === 'LCP') ?? null
  const inp = o.vitals?.find((v) => v.name === 'INP') ?? null
  const failed = o.traces?.failed[0]
  const slow = o.traces?.slowest[0]
  const live = o.deployments.find((d) => d.current)
  return (
    <Stack gap="md">
      <Stats
        items={[
          {
            title: 'Visitors',
            value: o.visitors ? fmt(o.visitors.visitors) : '—',
            detail: o.visitors ? `${fmt(o.visitors.pageViews)} views${trend(o.visitors.trend)}` : 'No analytics yet',
            open: 'traffic',
          },
          {
            title: 'LCP (p75)',
            value: lcp?.display ?? '—',
            tone: lcp ? RATING[lcp.rating] : undefined,
            detail: lcp ? (inp ? `INP ${inp.display}` : undefined) : 'No speed data yet',
            open: 'speed',
          },
          {
            title: 'Open errors',
            value: o.errors ? fmt(o.errors.open) : '—',
            tone: o.errors?.open ? 'danger' : 'success',
            detail: o.errors ? (o.errors.open ? undefined : 'All clear') : 'Not available',
            open: 'errors',
          },
          {
            title: 'Traces',
            value: o.traces ? fmt(o.traces.total) : '—',
            detail: o.traces ? (o.traces.failing ? `${fmt(o.traces.failing)} failing` : 'None failing') : 'No traces yet',
            open: 'traces',
          },
        ]}
      />

      <Stack gap="xs">
        <Heading level={3}>Hand off to an agent</Heading>
        <List label="Quick actions">
          <Handoff
            kind="errors"
            title={o.errors?.open ? `Fix ${o.errors.open > 10 ? 'the 10 newest errors' : o.errors.open === 1 ? 'the open error' : `${o.errors.open} open errors`}` : 'Fix open errors'}
            detail={o.errors?.top[0]?.title ?? 'No open errors'}
            enabled={!!o.errors?.open}
          />
          <Handoff
            kind="speed"
            title="Speed up the slowest pages"
            detail={o.slowPages[0] ? `Slowest: ${o.slowPages[0].path}` : 'No page speed data'}
            enabled={!!o.vitals?.length || o.slowPages.length > 0}
          />
          <Handoff
            kind="traces"
            title={o.traces?.failing ? `Investigate ${fmt(o.traces.failing)} failing traces` : 'Investigate slow requests'}
            detail={failed ? traceLine(failed) : slow ? `Slowest: ${traceLine(slow)}` : 'No traces'}
            enabled={!!o.traces?.total}
          />
        </List>
        <WorktreeSwitch />
        <Autofix compact />
      </Stack>

      {o.deployments.length ? (
        <Stack gap="xs">
          <Row justify="between" align="center">
            <Heading level={3}>Deployments</Heading>
            <Link href={o.links.deployments}>All</Link>
          </Row>
          <List label="Recent deployments">
            {o.deployments.slice(0, 4).map((d) => (
              <ListItem
                key={d.id}
                icon={d.phase === 'failed' ? 'error' : d.phase === 'building' ? 'hammer' : d.current ? 'check' : 'rocket'}
                title={`${d.environment ?? `#${d.id}`}${d.current ? ' · live' : d.phase === 'ready' || d.phase === 'inactive' ? '' : ` · ${d.label.toLowerCase()}`}`}
                description={[d.branch, d.commit, d.createdAt ? ago(d.createdAt) : null].filter(Boolean).join(' · ')}
                current={d === live}
                onPress={() => shell.openExternal(d.url)}
              />
            ))}
          </List>
        </Stack>
      ) : null}
    </Stack>
  )
}

/** Auto-fix for this repository: off by default; when on, new errors start an agent by themselves. */
function Autofix({ compact }: { compact?: boolean }) {
  const a = read(autofix)
  const working = read(busy)
  if (!a?.repo) return null
  const r = a.rule
  const summary = r
    ? `${r.environment === 'production' ? 'Production' : 'All environments'} · errors seen ${r.minEvents}+ times · up to ${r.maxPerDay} agents a day · ${a.startedToday} today`
    : 'Start an agent by itself when a new error shows up in Temps'
  const setRule = (input: { enabled: boolean; environment?: 'production' | 'all'; minEvents?: number; maxPerDay?: number }, name = 'autofix') =>
    act(name, async () => {
      const out = await plugin.request('temps.autofix.set', input)
      await loadAutofix()
      return out
    })
  if (compact) {
    return (
      <List label="Auto-fix">
        <ListItem icon="zap" title={r ? 'Auto-fix is on' : 'Auto-fix new errors'} description={summary} onPress={() => set(tab, 'errors')} />
      </List>
    )
  }
  return (
    <Card>
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Text weight="semibold">Auto-fix new errors</Text>
          <Badge tone={r ? 'success' : 'neutral'}>{r ? 'On' : 'Off'}</Badge>
        </Row>
        <Text muted size="xs">
          {r
            ? `${summary}. Each agent (${r.agent}) works in a new worktree off the main branch with the errors' stack traces. Errors from before you turned it on are left alone.`
            : 'Watches production for errors first seen from now on and seen 3+ times, and starts at most 3 agents a day, each in a new worktree off the main branch. You can change these after.'}
        </Text>
        {r ? (
          <>
            <Select
              label="Watch"
              value={r.environment}
              options={[
                { value: 'production', label: 'Production' },
                { value: 'all', label: 'All environments' },
              ]}
              onChange={(v) => setRule({ enabled: true, environment: v as 'production' | 'all' })}
            />
            <Select
              label="Start after an error is seen"
              value={String(r.minEvents)}
              options={[1, 3, 10, 50].map((n) => ({ value: String(n), label: n === 1 ? 'once' : `${n} times` }))}
              onChange={(v) => setRule({ enabled: true, minEvents: Number(v) })}
            />
            <Select
              label="Agents a day, at most"
              value={String(r.maxPerDay)}
              options={[1, 3, 5, 10].map((n) => ({ value: String(n), label: String(n) }))}
              onChange={(v) => setRule({ enabled: true, maxPerDay: Number(v) })}
            />
            {a.runs.length ? (
              <Stack gap="xs">
                {a.runs.map((run) => (
                  <Stack key={`${run.at}-${run.errors.join(',')}`} gap="none">
                    <Row gap="xs" align="center">
                      <Badge tone={run.ok ? 'success' : 'danger'}>{run.ok ? 'Started' : 'Failed'}</Badge>
                      <Text size="sm" truncate>
                        {run.title}
                      </Text>
                    </Row>
                    <Text muted size="xs">{`${ago(run.at)} · ${run.ok ? `in ${run.message}` : run.message}`}</Text>
                  </Stack>
                ))}
              </Stack>
            ) : null}
            <Row>
              <Button variant="ghost" size="sm" disabled={working !== null} onPress={() => setRule({ enabled: false })}>
                Turn off
              </Button>
            </Row>
          </>
        ) : (
          <Row>
            <Button icon="zap" size="sm" disabled={working !== null || !a.canStart} onPress={() => setRule({ enabled: true })}>
              {working === 'autofix' ? 'Turning on…' : 'Turn on auto-fix'}
            </Button>
          </Row>
        )}
        {!r && !a.canStart ? (
          <Text muted size="xs">
            Orca did not say which project this workspace belongs to, so auto-fix cannot create worktrees here.
          </Text>
        ) : null}
      </Stack>
    </Card>
  )
}

function traceLine(t: TempsTraceItem): string {
  return [t.name, t.durationMs >= 1 ? ms(t.durationMs) : null, t.errors ? `${t.errors} errors` : null].filter(Boolean).join(' · ')
}

function trend(pct: number | null): string {
  if (pct == null || !Number.isFinite(pct)) return ''
  return ` · ${pct >= 0 ? '+' : ''}${Math.round(pct)}%`
}

const SPARK = '▁▂▃▄▅▆▇█'

/** Visitors per hour as a row of bars, for Orca has no chart component. */
function sparkline(values: number[]): string {
  const max = Math.max(...values, 0)
  return values.map((v) => (max > 0 ? SPARK[Math.min(SPARK.length - 1, Math.round((v / max) * (SPARK.length - 1)))]! : SPARK[0]!)).join('')
}

function hourLabel(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: 'numeric' })
}

/** Visitors over the window, like the chart on the analytics page in Temps. */
function VisitorsChart({ t }: { t: TempsTraffic }) {
  if (t.hourly.length < 2) return null
  const counts = t.hourly.map((h) => h.count)
  const peak = t.hourly.reduce((a, h) => (h.count > a.count ? h : a))
  return (
    <Card>
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Text weight="semibold">Visitors</Text>
          <Text muted size="xs">{`Peak ${fmt(peak.count)} at ${hourLabel(peak.at)}`}</Text>
        </Row>
        <Heading level={2}>{sparkline(counts)}</Heading>
        <Row justify="between">
          <Text muted size="xs">{hourLabel(t.hourly[0]!.at)}</Text>
          <Text muted size="xs">{hourLabel(t.hourly[t.hourly.length - 1]!.at)}</Text>
        </Row>
      </Stack>
    </Card>
  )
}

/** A breakdown card: rows of name, share and visitors over a bar, like Temps' analytics cards. */
function Breakdown({ b }: { b: TempsBreakdown }) {
  return (
    <Card>
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Text weight="semibold">{b.title}</Text>
          <Link href={b.url}>View all</Link>
        </Row>
        {b.items.map((i) => (
          <Stack key={i.value} gap="none">
            <Row justify="between" align="center" gap="sm">
              <Text size="sm" weight="medium" truncate>
                {i.value}
              </Text>
              <Text muted size="sm">{`${i.percentage.toFixed(1)}%  ${fmt(i.count)}`}</Text>
            </Row>
            <Progress label={`${b.title}: ${i.value}`} labelHidden value={Math.max(0, Math.min(100, i.percentage))} />
          </Stack>
        ))}
      </Stack>
    </Card>
  )
}

function TrafficTab({ o }: { o: TempsOverview }) {
  const t = o.traffic
  if (!t) return <TrafficFallback o={o} />
  const cards = t.breakdowns.map((b) => <Breakdown key={b.key} b={b} />)
  return (
    <Stack gap="sm">
      <Stats
        items={[
          { title: 'Visitors', value: fmt(t.visitors), detail: t.returning != null ? `${t.returning}% returning` : undefined },
          { title: 'Sessions', value: fmt(t.sessions) },
          { title: 'Pages', value: fmt(t.pages) },
        ]}
      />
      <VisitorsChart t={t} />
      {cards.length ? (
        ui.has('Grid') ? <Grid minItemWidth="md" gap="sm">{cards}</Grid> : <Stack gap="sm">{cards}</Stack>
      ) : (
        <Text muted size="sm">No visitors recorded. Add Temps analytics to the site to see traffic here.</Text>
      )}
      <Link href={o.links.analytics}>Open analytics in Temps</Link>
    </Stack>
  )
}

/** When Temps cannot give the analytics page's figures: the general stats and top pages. */
function TrafficFallback({ o }: { o: TempsOverview }) {
  const v = o.visitors
  return (
    <Stack gap="sm">
      <Stats
        items={[
          { title: 'Visitors', value: v ? fmt(v.visitors) : '—', detail: v ? (v.trend != null ? `${trend(v.trend).replace(/^ · /, '')} vs previous day` : undefined) : 'No analytics yet' },
          { title: 'Page views', value: v ? fmt(v.pageViews) : '—', detail: v ? `${fmt(v.visits)} visits` : undefined },
          { title: 'Bounce rate', value: v?.bounceRate != null ? `${Math.round(v.bounceRate)}%` : '—' },
        ]}
      />
      {o.topPages.length ? (
        <Breakdown
          b={{
            key: 'pages',
            title: 'Top pages',
            url: `${o.links.analytics}/pages`,
            items: o.topPages.map((p) => ({ value: p.path, count: p.views, percentage: (p.views / Math.max(1, o.topPages.reduce((n, x) => n + x.views, 0))) * 100 })),
          }}
        />
      ) : (
        <Text muted size="sm">No page views recorded. Add Temps analytics to the site to see traffic here.</Text>
      )}
      <Link href={o.links.analytics}>Open analytics in Temps</Link>
    </Stack>
  )
}

function SpeedTab({ o }: { o: TempsOverview }) {
  return (
    <Stack gap="sm">
      <Heading level={3}>Core Web Vitals (p75)</Heading>
      {o.vitals?.length ? <Vitals vitals={o.vitals} /> : <Text muted size="sm">No speed data yet.</Text>}
      <Heading level={3}>Slowest pages</Heading>
      {o.slowPages.length ? (
        <Stack gap="sm">
          {o.slowPages.map((p) => (
            <Stack key={p.path} gap="xs">
              <Text size="sm" truncate>{`${p.path} · ${fmt(p.events)} samples`}</Text>
              <Vitals vitals={p.vitals} />
            </Stack>
          ))}
        </Stack>
      ) : (
        <Text muted size="sm">No per-page data yet.</Text>
      )}
      <List label="Quick actions">
        <Handoff kind="speed" title="Speed them up with an agent" detail="Gets the vitals and the slowest pages" enabled={!!o.vitals?.length || o.slowPages.length > 0} />
      </List>
      <WorktreeSwitch />
      <Link href={o.links.speed}>Open in Temps</Link>
    </Stack>
  )
}

function ErrorsTab({ s, o }: { s: TempsStatusView; o: TempsOverview | null }) {
  const list = read(errors)
  const canSend = s.agentCount > 0 && read(busy) === null
  return (
    <Stack gap="sm">
      <Autofix />
      {list.length === 0 ? (
        <Text muted size="sm">{`No open errors on ${read(scope) === 'branch' ? 'this branch' : 'any environment'}.`}</Text>
      ) : (
        <>
          <List label="Quick actions">
            <Handoff kind="errors" title={list.length === 1 ? 'Fix it with an agent' : `Fix the ${Math.min(list.length, 10)} newest with an agent`} detail="Gets each stack trace; one commit per cause" enabled />
          </List>
          <WorktreeSwitch />
          <List label="Open errors">
            {list.map((e) => (
              <ListItem
                key={e.id}
                icon="bug"
                title={e.title}
                description={`${e.count}× · ${ago(Date.parse(e.lastSeen))}${canSend ? ' · click to paste into the running agent' : ''}`}
                disabled={!canSend}
                onPress={() => act(`error-${e.id}`, () => plugin.request('temps.sendError', { groupId: e.id }))}
              />
            ))}
          </List>
        </>
      )}
      {o ? <Link href={o.links.errors}>Open errors in Temps</Link> : null}
    </Stack>
  )
}

function TraceRows({ traces }: { traces: TempsTraceItem[] }) {
  return (
    <Stack gap="xs">
      {traces.map((t) => (
        <Stack key={t.id} gap="none">
          <Link href={t.url}>{t.name}</Link>
          <Text muted size="xs" truncate>
            {[t.service, t.durationMs >= 1 ? ms(t.durationMs) : null, `${t.spans} spans`, t.errors ? `${t.errors} errors` : null, t.startedAt ? ago(t.startedAt) : null].filter(Boolean).join(' · ')}
          </Text>
        </Stack>
      ))}
    </Stack>
  )
}

function TracesTab({ o }: { o: TempsOverview }) {
  const t = o.traces
  return (
    <Stack gap="sm">
      <Stats
        items={[
          { title: 'Traces', value: t ? fmt(t.total) : '—', detail: 'last 24 hours' },
          {
            title: 'Failing',
            value: t ? fmt(t.failing) : '—',
            tone: t?.failing ? 'danger' : undefined,
            detail: t && t.total ? `${((t.failing / Math.max(t.total, 1)) * 100).toFixed(1)}% of traces` : undefined,
          },
        ]}
      />
      <Heading level={3}>Failing</Heading>
      {t?.failed.length ? <TraceRows traces={t.failed} /> : <Text muted size="sm">No failing traces.</Text>}
      <Heading level={3}>Slowest</Heading>
      {t?.slowest.length ? <TraceRows traces={t.slowest} /> : <Text muted size="sm">No traces recorded. Send OpenTelemetry data to Temps to see them here.</Text>}
      <List label="Quick actions">
        <Handoff kind="traces" title="Investigate with an agent" detail="Gets the failing and slowest traces with their spans" enabled={!!t?.total} />
      </List>
      <WorktreeSwitch />
      <Link href={o.links.traces}>Open traces in Temps</Link>
    </Stack>
  )
}

function Project({ s }: { s: TempsStatusView }) {
  const o = read(overview)
  const err = read(overviewError)
  const current = read(tab)
  const working = read(busy)
  return (
    <Stack gap="md">
      <Status s={s} />
      {s.phase === 'failed' ? (
        <Callout tone="danger" title="The latest deployment failed">
          <List label="Build">
            <Handoff kind="build" title="Fix the build with an agent" detail="Gets the failed step and its log" enabled={working === null} />
          </List>
        </Callout>
      ) : null}
      <TabBar />
      <ScopeBar s={s} />
      {current === 'errors' ? (
        <ErrorsTab s={s} o={o} />
      ) : !o ? (
        err ? (
          <Callout tone="warning" title="Could not load the overview">
            {err}
          </Callout>
        ) : (
          <Skeleton shape="block" lines={4} label="Loading the overview" />
        )
      ) : current === 'traffic' ? (
        <TrafficTab o={o} />
      ) : current === 'speed' ? (
        <SpeedTab o={o} />
      ) : current === 'traces' ? (
        <TracesTab o={o} />
      ) : (
        <OverviewTab o={o} />
      )}
    </Stack>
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
  return <Project s={s} />
}

export default function Panel() {
  const s = read(status)
  const v = read(instances)
  const n = read(notice)
  if (!s || !v) return <Spinner label="Checking Temps…" />
  const canManage = v.instances.length > 0 && s.setup !== 'server'
  const showProject = s.configured && !s.problem && !!s.projectSlug && !read(managing)
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          {showProject && read(overview) ? <Image src={presetLogo(read(overview)!.projectPreset)} alt="" size="xs" rounded /> : null}
          <Heading>{showProject ? read(overview)?.projectName ?? s.projectSlug : 'Temps'}</Heading>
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
