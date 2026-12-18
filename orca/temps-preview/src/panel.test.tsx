// `orca plugin test .` mounts the real panel with Orca's runtime; requests stand in for the worker.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { TempsInstancesView, TempsStatusView } from './temps-client/view'
import { noInstances, notConnected, oneInstance, projectsOnA, ready, twoInstances } from './test-fixtures'
const errors = [{ id: 5, title: 'TypeError: boom', errorType: 'TypeError', count: 3, lastSeen: '2026-12-17T10:00:00Z' }]

function clean(view: { errors: readonly unknown[]; warnings: readonly string[]; refusals: readonly unknown[] }) {
  assert.deepEqual(view.errors, [], 'the panel threw')
  assert.deepEqual(view.warnings, [], 'Orca would drop a prop or component')
  assert.deepEqual(view.refusals, [], 'Orca would refuse a host call')
}

test('ready preview: status, URL, actions and errors', async () => {
  const calls: string[] = []
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': ready,
        'temps.instances': oneInstance,
        'temps.errors': { errors },
        'temps.deploy': () => (calls.push('deploy'), { message: 'Pipeline triggered' }),
        'temps.rollback': ({ deploymentId }) => (calls.push(`rollback ${deploymentId}`), { message: 'Rolling back' }),
        'temps.sendError': ({ groupId }) => (calls.push(`send ${groupId}`), { message: 'Sent to Claude.' }),
      },
    }),
  })
  assert.ok(view.find({ text: 'Ready' }), 'phase badge')
  assert.ok(view.find({ text: 'https://feat-login.shop.test' }), 'preview link')
  assert.ok(view.find({ text: /shop · feat-login · abcdef1/ }))

  await view.press({ role: 'button', text: 'Deploy' })
  assert.ok(view.find({ text: 'Pipeline triggered' }), 'shows the result')
  await view.press({ role: 'button', text: 'Roll back' })
  await view.press({ text: /TypeError: boom/ })
  assert.deepEqual(calls, ['deploy', 'rollback 299', 'send 5'])
  clean(view)
  await view.unmount()
})

test('nothing connected: browser sign-in shows the code, opens the page, and finishes on approval', async () => {
  let approved = false
  const started: unknown[] = []
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (approved ? ready : notConnected),
        'temps.instances': () => (approved ? oneInstance : noInstances),
        'temps.errors': { errors: [] },
        'temps.login.start': (input) => (
          started.push(input),
          { loginId: 'L1', state: { status: 'pending', userCode: 'ABCD-1234', verificationUrl: 'https://temps.test/cli-login/ABCD-1234', expiresAt: 0 } }
        ),
        'temps.login.poll': () => (approved ? { status: 'approved', instanceName: 'temps.test' } : { status: 'pending', userCode: 'ABCD-1234', verificationUrl: 'https://temps.test/cli-login/ABCD-1234', expiresAt: 0 }),
      },
      results: { 'shell.openExternal': { opened: true } },
    }),
  })
  assert.ok(view.summary().includes('Heading "Connect Temps"'))
  assert.equal(view.find({ role: 'button', text: 'Sign in with browser' })?.disabled, true, 'needs a URL first')
  await view.type({ label: 'Temps server URL' }, 'https://temps.test')
  await view.press({ role: 'button', text: 'Sign in with browser' })
  assert.deepEqual(started, [{ serverUrl: 'https://temps.test', name: null }])
  assert.ok(view.find({ text: 'ABCD-1234' }), 'shows the code to check in the browser')

  // The worker polls Temps and tells panels when the sign-in finished.
  approved = true
  await view.post('temps.changed', { reason: 'login' })
  assert.ok(view.find({ text: 'Signed in to temps.test.' }))
  assert.ok(view.find({ text: 'Ready' }), 'shows the preview once signed in')
  clean(view)
  await view.unmount()
})

test('a pasted token adds the instance', async () => {
  let added: unknown = null
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (added ? ready : notConnected),
        'temps.instances': () => (added ? oneInstance : noInstances),
        'temps.errors': { errors: [] },
        'temps.addInstance': (input) => ((added = input), { message: 'Connected to temps.test.' }),
      },
    }),
  })
  await view.type({ label: 'Temps server URL' }, 'https://temps.test')
  await view.toggle({ label: 'Use an API token instead' })
  await view.type({ label: 'API token' }, 'tk_new')
  await view.press({ role: 'button', text: 'Add with token' })
  assert.deepEqual(added, { serverUrl: 'https://temps.test', token: 'tk_new', name: null })
  assert.ok(view.find({ text: 'Ready' }))
  clean(view)
  await view.unmount()
})

test('several instances and no match: the person picks the instance and project', async () => {
  let bound: unknown = null
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (bound ? ready : { ...notConnected, setup: 'project', problem: 'Choose the Temps instance and project for this repository.' }),
        'temps.instances': (): TempsInstancesView => ({ ...twoInstances, activeInstanceId: bound ? 'b' : null }),
        'temps.errors': { errors: [] },
        'temps.projects': ({ instanceId }: { instanceId: string }) =>
          instanceId === 'b' ? { instanceId: 'b', projects: [{ slug: 'shop', name: 'Shop' }], complete: true } : projectsOnA,
        'temps.bind': (input) => ((bound = input), { message: 'This repository now uses Shop on Staging.' }),
      },
    }),
  })
  assert.ok(view.summary().includes('Callout accent "Which project is this?"'))
  await view.select({ label: 'Temps instance' }, 'b')
  await view.press({ role: 'button', text: 'Use for this repository' })
  assert.deepEqual(bound, { instanceId: 'b', projectSlug: 'shop' }, 'the project guessed from the git remote is preselected')
  assert.ok(view.find({ text: 'This repository now uses Shop on Staging.' }))
  clean(view)
  await view.unmount()
})

test('no git checkout found: the project picker still shows, listing the instance projects', async () => {
  let bound: unknown = null
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (bound ? ready : { ...notConnected, setup: 'project', problem: 'Could not tell which project on temps.test this repository deploys to. Choose it.' }),
        'temps.instances': (): TempsInstancesView => ({ ...oneInstance, repo: 'workspace:ws1', checkout: null, remote: null, detectedSlug: null }),
        'temps.errors': { errors: [] },
        'temps.projects': projectsOnA,
        'temps.bind': (input) => ((bound = input), { message: 'This repository now uses Shop on temps.test.' }),
      },
    }),
  })
  assert.ok(view.find({ text: 'Use for this repository' }), 'the form is there without a checkout')
  await view.select({ label: 'Project' }, 'shop')
  await view.press({ role: 'button', text: 'Use for this repository' })
  assert.deepEqual(bound, { instanceId: 'a', projectSlug: 'shop' })
  clean(view)
  await view.unmount()
})

test('projects cannot be listed: the slug can still be typed', async () => {
  let bound: unknown = null
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': { ...notConnected, setup: 'project', problem: 'Choose it.' },
        'temps.instances': { ...oneInstance, detectedSlug: null },
        'temps.errors': { errors: [] },
        'temps.projects': () => {
          throw new Error('This API token cannot access that project on temps.test.')
        },
        'temps.bind': (input) => ((bound = input), { message: 'ok' }),
      },
    }),
  })
  assert.ok(view.find({ text: 'Could not list projects: This API token cannot access that project on temps.test.' }))
  await view.type({ label: 'Project slug' }, 'shop')
  await view.press({ role: 'button', text: 'Use for this repository' })
  assert.deepEqual(bound, { instanceId: 'a', projectSlug: 'shop' })
  clean(view)
  await view.unmount()
})

test('failed build offers to send it to the agent; with no agent the button is disabled', async () => {
  const failed = { ...ready, phase: 'failed' as const, label: 'Failed', url: null }
  const view = await mount(panel, {
    host: mockHost({ requests: { 'temps.status': { ...failed, agentCount: 0 }, 'temps.instances': oneInstance, 'temps.errors': { errors: [] } } }),
  })
  assert.equal(view.find({ role: 'button', text: 'Send build failure to agent' })?.disabled, true)
  assert.ok(view.find({ text: /Start an agent in this workspace/ }))
  clean(view)
  await view.unmount()
})

test('a worker error is shown, not thrown', async () => {
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': ready,
        'temps.instances': oneInstance,
        'temps.errors': { errors: [] },
        'temps.deploy': () => {
          throw Object.assign(new Error('Temps returned 500: boom'), { code: 'action_failed' })
        },
      },
    }),
  })
  await view.press({ role: 'button', text: 'Deploy' })
  assert.ok(view.find({ text: 'Temps returned 500: boom' }))
  clean(view)
  await view.unmount()
})

test('the worker telling panels something changed refreshes the status', async () => {
  let phase: TempsStatusView['phase'] = 'ready'
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => ({ ...ready, phase, label: phase === 'ready' ? 'Ready' : 'Building' }),
        'temps.instances': oneInstance,
        'temps.errors': { errors: [] },
      },
    }),
  })
  phase = 'building'
  await view.post('temps.changed', { reason: 'deploy' })
  assert.ok(view.find({ text: 'Building' }))
  clean(view)
  await view.unmount()
})
