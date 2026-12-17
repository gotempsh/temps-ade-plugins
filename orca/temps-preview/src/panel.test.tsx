// `orca plugin test .` mounts the real panel with Orca's runtime; requests stand in for the worker.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { TempsStatusView } from './temps-client/view'

const ready: TempsStatusView = {
  configured: true, problem: null, branch: 'feat/login', projectSlug: 'shop', phase: 'ready', label: 'Ready',
  summary: '', environmentName: 'feat-login', url: 'https://feat-login.shop.test',
  dashboardUrl: 'https://temps.test/projects/shop/deployments/300', commit: 'abcdef1', commitMessage: 'Fix login',
  previousDeploymentId: 299, agentCount: 1, checkedAt: 0,
}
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

test('no token yet: the form saves it and the panel refreshes', async () => {
  let saved: string | null = null
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (saved ? ready : { ...ready, configured: false, problem: 'Add a Temps API token.', phase: 'none', label: 'No deployment' }),
        'temps.errors': { errors: [] },
        'temps.saveToken': ({ token }) => ((saved = token), { ok: true }),
      },
    }),
  })
  assert.ok(view.find({ label: 'Connect Temps' }))
  const saveButton = view.find({ role: 'button', text: 'Save token' })
  assert.equal(saveButton?.disabled, true, 'disabled until something is typed')

  await view.type({ label: 'Temps API token' }, 'tk_new')
  await view.press({ role: 'button', text: 'Save token' })
  assert.equal(saved, 'tk_new')
  assert.ok(view.find({ text: 'Ready' }), 'refreshed after saving')
  assert.equal(view.find({ label: 'Temps API token' }), null, 'form gone')
  clean(view)
  await view.unmount()
})

test('failed build offers to send it to the agent; with no agent the button is disabled', async () => {
  const failed = { ...ready, phase: 'failed' as const, label: 'Failed', url: null }
  const view = await mount(panel, {
    host: mockHost({ requests: { 'temps.status': { ...failed, agentCount: 0 }, 'temps.errors': { errors: [] } } }),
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
    host: mockHost({ requests: { 'temps.status': () => ({ ...ready, phase, label: phase === 'ready' ? 'Ready' : 'Building' }), 'temps.errors': { errors: [] } } }),
  })
  phase = 'building'
  await view.post('temps.changed', { reason: 'deploy' })
  assert.ok(view.find({ text: 'Building' }))
  clean(view)
  await view.unmount()
})
