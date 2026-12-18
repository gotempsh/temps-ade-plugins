// Connecting Temps instances: browser sign-in or a pasted token, the list of instances, and the
// per-repository choice of instance and project. Used by the settings screen and the panel.
// The server side checks everything; this side saves the result, since only clients can write
// settings in Paseo.
import { openExternalUrl, useRpc, useSettings } from '@getpaseo/plugin/client'
import {
  copyText,
  ExternalLink,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  useToast,
  type SettingsInputHandle,
} from '@getpaseo/plugin/client/ui'
import { useEffect, useRef, useState } from 'react'
import {
  bindRpc,
  projectsRpc,
  checkInstanceRpc,
  loginCancelRpc,
  loginPollRpc,
  loginStartRpc,
  revokeInstanceRpc,
  tempsSettings,
  type InstanceRecord,
  type InstancesView,
  type LoginStateView,
  type TempsSettingsValues,
} from '../shared/contracts'

/** Picker value for typing a slug instead of choosing from the list. */
const OTHER = '__other__'

const LOGIN_POLL_MS = 2_000

function sameServer(a: string, b: string): boolean {
  const norm = (u: string) => u.trim().replace(/\/+$/, '').replace(/\/api$/, '')
  return norm(a) === norm(b)
}

/** Add an instance, or replace the one with the same id or server. */
export function withInstance(values: TempsSettingsValues, record: InstanceRecord): TempsSettingsValues {
  const i = values.instances.findIndex((x) => x.id === record.id || sameServer(x.serverUrl, record.serverUrl))
  const instances = [...values.instances]
  if (i === -1) instances.push(record)
  else instances[i] = { ...record, id: instances[i]!.id }
  return { ...values, instances }
}

export function withoutInstance(values: TempsSettingsValues, id: string): TempsSettingsValues {
  const bindings = Object.fromEntries(Object.entries(values.bindings).filter(([, b]) => b.instanceId !== id))
  const autofix = Object.fromEntries(Object.entries(values.autofix).filter(([, r]) => r.instanceId !== id))
  return { instances: values.instances.filter((i) => i.id !== id), bindings, autofix }
}

/** Settings plus a read-modify-write `update` against the revision on screen. */
export function useTempsSettings() {
  const settings = useSettings(tempsSettings)
  async function update(change: (v: TempsSettingsValues) => TempsSettingsValues): Promise<boolean> {
    if (settings.status !== 'ready') return false
    return settings.save(change(settings.values), settings.revision)
  }
  return { settings, update }
}

/** Browser sign-in: start, open the approval page, poll until approved, then save the instance. */
export function useSignIn(onDone?: (name: string) => void) {
  const toast = useToast()
  const { update } = useTempsSettings()
  const start = useRpc(loginStartRpc)
  const poll = useRpc(loginPollRpc)
  const cancelRpc = useRpc(loginCancelRpc)
  const [login, setLogin] = useState<{ loginId: string; state: LoginStateView } | null>(null)
  const [starting, setStarting] = useState(false)
  const updateRef = useRef(update)
  updateRef.current = update

  useEffect(() => {
    if (login?.state.status !== 'pending') return
    const t = setInterval(async () => {
      try {
        const state = await poll({ loginId: login.loginId })
        if (state.status === 'pending') return
        setLogin(null)
        if (state.status === 'approved') {
          const saved = await updateRef.current((v) => withInstance(v, state.instance))
          if (saved) {
            toast.show(`Signed in to ${state.instance.name}.`, { variant: 'success' })
            onDone?.(state.instance.name)
          } else toast.error('Signed in, but the settings could not be saved. Try again.')
        } else toast.error(state.message)
      } catch (e) {
        setLogin(null)
        toast.error((e as Error).message)
      }
    }, LOGIN_POLL_MS)
    return () => clearInterval(t)
    // Poll for this sign-in only; callbacks are read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [login?.loginId, login?.state.status])

  async function signIn(serverUrl: string, name: string | null) {
    setStarting(true)
    try {
      const r = await start({ serverUrl: serverUrl.trim(), name })
      setLogin(r)
      if (r.state.status === 'pending') await openExternalUrl(r.state.verificationUrl).catch(() => {})
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setStarting(false)
    }
  }

  function cancel() {
    if (login) void cancelRpc({ loginId: login.loginId }).catch(() => {})
    setLogin(null)
  }

  return { login, starting, signIn, cancel }
}

export function SignInWaiting({ state, onCancel }: { state: LoginStateView; onCancel(): void }) {
  if (state.status !== 'pending') return null
  return (
    <SettingsCard>
      <SettingsRow label={`Approve the sign-in in your browser. Check it shows ${state.userCode}.`} hint="Waiting for approval…">
        <ExternalLink href={state.verificationUrl}>Open sign-in page</ExternalLink>
      </SettingsRow>
      <SettingsAction
        label="If the browser did not open, go to:"
        hint={state.verificationUrl}
        actionLabel="Copy address"
        onPress={() => void copyText(state.verificationUrl)}
      />
      <SettingsAction label="Changed your mind?" actionLabel="Cancel" onPress={onCancel} />
    </SettingsCard>
  )
}

/** Server URL, then browser sign-in or a pasted token. */
export function ConnectCard({ title, onConnected }: { title: string; onConnected?: () => void }) {
  const toast = useToast()
  const { update } = useTempsSettings()
  const check = useRpc(checkInstanceRpc)
  const { login, starting, signIn, cancel } = useSignIn(() => onConnected?.())
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [token, setToken] = useState('')
  const [adding, setAdding] = useState(false)
  const tokenInput = useRef<SettingsInputHandle>(null)

  if (login) return <SignInWaiting state={login.state} onCancel={cancel} />

  const urlError = url.trim() && !/^https?:\/\/\S+/.test(url.trim()) ? 'Start with https:// or http://' : null
  const urlOk = !!url.trim() && !urlError

  async function addWithToken() {
    setAdding(true)
    try {
      const { instance } = await check({ serverUrl: url.trim(), token, name: name.trim() || null })
      if (await update((v) => withInstance(v, instance))) {
        toast.show(`Connected to ${instance.name}.`, { variant: 'success' })
        setToken('')
        tokenInput.current?.replaceText('')
        onConnected?.()
      } else toast.error('The token works, but the settings could not be saved. Try again.')
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setAdding(false)
    }
  }

  return (
    <SettingsSection title={title}>
      <SettingsCard>
        <SettingsInput label="Server URL" hint="Where your Temps dashboard runs." placeholder="https://temps.example.com" error={urlError} onChangeText={setUrl} />
        <SettingsInput label="Name" hint="Optional. Shown when you have several instances." placeholder="Staging" onChangeText={setName} />
        <SettingsAction
          label="Sign in with your browser"
          hint="Temps asks you to approve this computer and creates an API key for it."
          actionLabel={starting ? 'Starting…' : 'Sign in'}
          disabled={!urlOk || starting}
          onPress={() => void signIn(url, name.trim() || null)}
        />
      </SettingsCard>
      <SettingsCard>
        <SettingsInput
          ref={tokenInput}
          label="Or paste an API token"
          hint="Create one in Temps under Settings → API keys. Only this plugin's daemon side sends it, and only to that server."
          placeholder="tk_…"
          secureTextEntry
          onChangeText={setToken}
        />
        <SettingsAction label="Check the token and add the instance" actionLabel={adding ? 'Checking…' : 'Add'} disabled={!urlOk || !token.trim() || adding} onPress={() => void addWithToken()} />
      </SettingsCard>
    </SettingsSection>
  )
}

/** Every instance, with sign-in again and remove (which revokes a key sign-in created). */
export function InstancesCard({ values }: { values: TempsSettingsValues }) {
  const toast = useToast()
  const { update } = useTempsSettings()
  const revoke = useRpc(revokeInstanceRpc)
  const { login, signIn, cancel } = useSignIn()
  const [busy, setBusy] = useState<string | null>(null)

  if (values.instances.length === 0) return null
  if (login) return <SignInWaiting state={login.state} onCancel={cancel} />

  async function remove(i: InstanceRecord) {
    setBusy(i.id)
    try {
      if (i.minted) await revoke({ id: i.id }).catch(() => {})
      if (await update((v) => withoutInstance(v, i.id))) toast.show(`Removed ${i.name}.`)
    } finally {
      setBusy(null)
    }
  }

  return (
    <SettingsSection title="Temps instances">
      <SettingsCard>
        {values.instances.map((i) =>
          i.token ? (
            <SettingsAction
              key={i.id}
              label={i.name}
              hint={`${i.serverUrl}${i.email ? ` · ${i.email}` : ''}`}
              actionLabel={busy === i.id ? 'Removing…' : 'Remove'}
              disabled={busy !== null}
              onPress={() => void remove(i)}
            />
          ) : (
            <SettingsAction
              key={i.id}
              label={i.name}
              hint={`${i.serverUrl} · signed out`}
              actionLabel="Sign in"
              disabled={busy !== null}
              onPress={() => void signIn(i.serverUrl, i.name)}
            />
          ),
        )}
      </SettingsCard>
    </SettingsSection>
  )
}

/** Which instance and project this workspace's repository uses. */
export function BindCard({ view, workspace, onBound }: { view: InstancesView; workspace: { branch: string | null; directory: string | null }; onBound?: () => void }) {
  const toast = useToast()
  const { update } = useTempsSettings()
  const bind = useRpc(bindRpc)
  const [instanceId, setInstanceId] = useState(view.activeInstanceId ?? view.instances[0]?.id ?? '')
  const [slug, setSlug] = useState('')
  const [saving, setSaving] = useState(false)
  const listProjects = useRpc(projectsRpc)
  const [listed, setListed] = useState<{ instanceId: string; projects: { slug: string; name: string }[]; complete: boolean } | null>(null)
  // Paseo's settings use a plain select: the first 100 projects, then typing a slug.
  const [listError, setListError] = useState<string | null>(null)
  const [choice, setChoice] = useState('')

  useEffect(() => {
    if (!instanceId) return
    let live = true
    setListError(null)
    listProjects({ instanceId, perPage: 100 }).then(
      (page) => {
        if (!live) return
        const list = { instanceId, projects: page.projects, complete: page.projects.length >= page.total }
        setListed(list)
        const guess = view.detectedSlug
        setChoice(list.projects.length === 0 ? OTHER : list.projects.some((p) => p.slug === guess) ? guess! : list.projects[0]!.slug)
      },
      (e) => {
        if (!live) return
        setListed(null)
        setListError((e as Error).message)
        setChoice(OTHER)
      },
    )
    return () => {
      live = false
    }
  }, [instanceId])

  if (view.instances.length === 0) return null
  if (!view.repo) {
    return (
      <SettingsSection title="This repository">
        <SettingsCard>
          <SettingsRow label="Open a workspace with a checkout to choose its Temps project." />
        </SettingsCard>
      </SettingsSection>
    )
  }
  const current = listed?.instanceId === instanceId ? listed : null
  const typing = choice === OTHER || !current
  const projectSlug = typing ? slug.trim() : choice

  async function save(target = { instanceId, projectSlug: projectSlug || null }) {
    setSaving(true)
    try {
      const r = await bind({ ...workspace, ...target })
      if (await update((v) => ({ ...v, bindings: { ...v.bindings, [r.repo]: r.binding } }))) {
        toast.show(r.message, { variant: 'success' })
        onBound?.()
      } else toast.error('The project exists, but the settings could not be saved. Try again.')
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsSection title="This repository">
      <SettingsCard>
        <SettingsRow label={view.remote ?? view.checkout ?? view.repo} />
        {view.matches.map((m) => (
          <SettingsAction
            key={`${m.instanceId}:${m.project.slug}`}
            label={`${m.project.name}${view.instances.length > 1 ? ` on ${m.instanceName}` : ''}`}
            hint={`Deploys this repository${m.project.lastDeployedAt ? ` · last deploy ${new Date(m.project.lastDeployedAt).toLocaleDateString()}` : ''}`}
            actionLabel={view.binding?.projectSlug === m.project.slug && view.binding.instanceId === m.instanceId ? 'In use' : 'Use'}
            disabled={saving || (view.binding?.projectSlug === m.project.slug && view.binding.instanceId === m.instanceId)}
            onPress={() => void save({ instanceId: m.instanceId, projectSlug: m.project.slug })}
          />
        ))}
        {view.instances.length > 1 ? (
          <SettingsSelect
            label="Temps instance"
            value={instanceId}
            options={view.instances.map((i) => ({ label: i.name, value: i.id }))}
            onValueChange={setInstanceId}
          />
        ) : null}
        {current && current.projects.length > 0 ? (
          <SettingsSelect
            label="Project"
            value={choice}
            options={[
              ...current.projects.map((p) => ({ label: p.name === p.slug ? p.slug : `${p.name} (${p.slug})`, value: p.slug })),
              { label: current.complete ? 'Another slug…' : 'Not listed; type its slug…', value: OTHER },
            ]}
            onValueChange={setChoice}
          />
        ) : null}
        {listError ? <SettingsRow label={`Could not list projects: ${listError}`} /> : null}
        {typing ? (
          <SettingsInput
            label="Project slug"
            hint={view.detectedSlug ? `Leave empty to use "${view.detectedSlug}", from the git remote.` : 'The project this repository deploys to.'}
            placeholder={view.detectedSlug ?? 'my-app'}
            onChangeText={setSlug}
          />
        ) : null}
        <SettingsAction
          label="Check the project on that instance"
          actionLabel={saving ? 'Checking…' : 'Use for this repository'}
          disabled={!instanceId || (!projectSlug && !(typing && view.detectedSlug)) || saving}
          onPress={() => void save()}
        />
      </SettingsCard>
    </SettingsSection>
  )
}
