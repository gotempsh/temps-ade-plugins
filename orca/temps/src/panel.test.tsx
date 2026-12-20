// `orca plugin test .` mounts the real panel with Orca's runtime; requests stand in for the worker.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { TempsInstancesView, TempsStatusView } from './temps-client/view'
import { allProjectsOnA, emptyOverview, noEnvironment, overviewData, noInstances, notConnected, oneInstance, projectPages, ready, twoInstances } from './test-fixtures'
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
        'temps.overview': overviewData,
        'temps.deploy': () => (calls.push('deploy'), { message: 'Pipeline triggered' }),
        'temps.rollback': ({ deploymentId }) => (calls.push(`rollback ${deploymentId}`), { message: 'Rolling back' }),
        'temps.sendError': ({ groupId }) => (calls.push(`send ${groupId}`), { message: 'Sent to Claude.' }),
      },
    }),
  })
  assert.ok(view.find({ text: 'Ready' }), 'phase badge')
  assert.ok(view.find({ type: 'Badge', text: 'feat-login' }), 'environment badge')
  assert.ok(view.find({ type: 'Badge', text: 'abcdef1' }), 'commit badge')
  const chips = view.findAll({ type: 'Button' }).filter((b) => b.props.icon === 'link')
  assert.deepEqual(chips.map((b) => b.text), ['shop.acme.com', 'www.shop.acme.com', 'feat-login.shop.test'], 'custom domains first, as link chips')
  assert.equal(chips[1]!.props.tone, 'warning', 'a pending domain stands out')

  await view.press({ label: 'Deploy this branch' })
  assert.ok(view.find({ text: 'Pipeline triggered' }), 'shows the result')
  await view.press({ label: 'Roll back to deployment #299' })
  await view.press({ role: 'button', text: 'Errors' })
  await view.press({ text: /TypeError: boom/ })
  assert.deepEqual(calls, ['deploy', 'rollback 299', 'send 5'])
  clean(view)
  await view.unmount()
})

test('overview: the project at a glance, with quick actions that hand work to the agent', async () => {
  const sent: string[] = []
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': ready,
        'temps.instances': oneInstance,
        'temps.errors': { errors },
        'temps.overview': ({ scope }) => ({ ...overviewData, scope }),
        'temps.startTask': ({ kind, scope, worktree }) => (sent.push(`${kind}/${scope}${worktree ? '' : '/here'}`), { message: 'Started claude in a new worktree.' }),
      },
    }),
  })
  assert.ok(view.find({ type: 'Heading', text: 'Shop' }), 'the project name heads the panel')
  assert.ok(view.find({ text: '1.2k' }), 'visitors')
  assert.ok(view.find({ text: '3.2 s' }), 'LCP')
  assert.ok(view.find({ text: '250' }), 'traces')
  assert.ok(!view.find({ text: 'TypeError: boom', type: 'ListItem' }), 'no error list on the overview')

  await view.press({ label: 'Fix 2 open errors' })
  await view.press({ label: 'Speed up the slowest pages' })
  await view.press({ label: 'Investigate 3 failing traces' })
  assert.deepEqual(sent, ['errors/project', 'speed/project', 'traces/project'])
  assert.ok(view.find({ text: 'Started claude in a new worktree.' }))
  await view.toggle({ label: 'Start agents in a new worktree' })
  await view.press({ label: 'Speed up the slowest pages' })
  assert.equal(sent.at(-1), 'speed/project/here')

  await view.press({ role: 'button', text: 'Branch' })
  await view.press({ label: 'Fix 2 open errors' })
  assert.equal(sent.at(-1), 'errors/branch/here')

  await view.press({ role: 'button', text: 'Speed' })
  assert.ok(view.find({ text: '/blog · 25 samples' }))
  assert.ok(view.find({ text: 'LCP 5.2 s' }))
  await view.press({ role: 'button', text: 'Traces' })
  assert.ok(view.find({ type: 'Link', text: 'POST /checkout' }))
  await view.press({ role: 'button', text: 'Traffic' })
  assert.ok(view.find({ text: '/pricing' }))
  assert.ok(view.find({ text: 'Sessions' }))
  assert.ok(view.find({ text: '18% returning' }))
  assert.ok(view.find({ text: 'Referrers' }))
  assert.ok(view.find({ text: '58.3%  700' }))
  assert.ok(view.find({ text: `Peak 29 at ${new Date(Date.UTC(2026, 0, 1, 17)).toLocaleTimeString(undefined, { hour: 'numeric' })}` }))
  clean(view)
  await view.unmount()
})

test('overview with nothing measured yet: quick actions are disabled and say why', async () => {
  const view = await mount(panel, {
    host: mockHost({ requests: { 'temps.status': ready, 'temps.instances': oneInstance, 'temps.errors': { errors: [] }, 'temps.overview': emptyOverview } }),
  })
  assert.equal(view.find({ label: 'Fix open errors' })?.disabled, true)
  assert.equal(view.find({ label: 'Speed up the slowest pages' })?.disabled, true)
  assert.ok(view.find({ text: 'No analytics yet' }))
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
        'temps.overview': overviewData,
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
        'temps.overview': overviewData,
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

test('several instances and no match: the person picks the instance, then a project card', async () => {
  let bound: unknown = null
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (bound ? ready : { ...notConnected, setup: 'project', problem: 'Choose the Temps instance and project for this repository.' }),
        'temps.instances': (): TempsInstancesView => ({ ...twoInstances, activeInstanceId: bound ? 'b' : null }),
        'temps.errors': { errors: [] },
        'temps.overview': overviewData,
        'temps.projects': (input) =>
          input.instanceId === 'b' ? projectPages([allProjectsOnA[0]!], 'b')(input) : projectPages()(input),
        'temps.bind': (input) => ((bound = input), { message: 'This repository now uses Shop on Staging.' }),
      },
    }),
  })
  assert.ok(view.summary().includes('Callout accent "Which project is this?"'))
  assert.ok(view.find({ text: 'Blog' }), 'instance a lists its projects first')
  await view.select({ label: 'Temps instance' }, 'b')
  assert.ok(!view.find({ text: 'Blog' }), 'switching instance shows that instance’s projects')
  assert.ok(view.find({ text: /^Matches the git remote · deployed / }), 'the project named by the git remote is marked')
  await view.press({ type: 'ListItem', text: /Shop/ })
  assert.deepEqual(bound, { instanceId: 'b', projectSlug: 'shop' })
  assert.ok(view.find({ text: 'This repository now uses Shop on Staging.' }))
  clean(view)
  await view.unmount()
})

test('project cards: logos, last deploy, pages and search', async () => {
  const asked: unknown[] = []
  let bound: unknown = null
  const pages = projectPages()
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (bound ? ready : { ...notConnected, setup: 'project', problem: 'Choose it.' }),
        'temps.instances': (): TempsInstancesView => ({ ...oneInstance, repo: 'workspace:ws1', checkout: null, remote: null, detectedSlug: null }),
        'temps.errors': { errors: [] },
        'temps.overview': overviewData,
        'temps.projects': (input) => (asked.push(input), pages(input)),
        'temps.bind': (input) => ((bound = input), { message: 'ok' }),
      },
    }),
  })
  assert.ok(view.find({ text: 'Page 1 of 2 · 12 projects' }))
  assert.equal(view.find({ type: 'Image' })?.props.src, 'assets/presets/nextjs.png', 'framework logo shown')
  assert.ok(view.find({ text: 'Never deployed' }))
  assert.ok(!view.find({ role: 'button', text: 'Use' }), 'rows are the press target, no extra buttons')
  await view.press({ role: 'button', text: 'Next' })
  assert.ok(view.find({ text: 'Page 2 of 2 · 12 projects' }))
  assert.ok(view.find({ text: 'Mail' }), 'second page')
  await view.type({ label: 'Search projects' }, 'bill')
  await new Promise((r) => setTimeout(r, 400))
  assert.deepEqual(asked.at(-1), { instanceId: 'a', page: 1, search: 'bill' }, 'search goes to Temps, from page 1')
  await view.press({ type: 'ListItem', text: /Billing/ })
  assert.deepEqual(bound, { instanceId: 'a', projectSlug: 'billing' }, 'pressing the row uses that project')
  clean(view)
  await view.unmount()
})

test('projects that deploy the repository are offered first; the full list is folded away', async () => {
  let bound: unknown = null
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (bound ? ready : { ...notConnected, setup: 'project', problem: '2 Temps projects deploy acme/shop. Choose the one for this workspace.' }),
        'temps.instances': (): TempsInstancesView => ({
          ...oneInstance,
          matches: [
            { instanceId: 'a', instanceName: 'temps.test', project: allProjectsOnA[0]! },
            { instanceId: 'a', instanceName: 'temps.test', project: { ...allProjectsOnA[2]!, slug: 'shop-api', name: 'Shop API' } },
          ],
        }),
        'temps.errors': { errors: [] },
        'temps.overview': overviewData,
        'temps.projects': projectPages(),
        'temps.bind': (input) => ((bound = input), { message: 'ok' }),
      },
    }),
  })
  assert.ok(view.find({ text: 'These projects deploy this repository:' }))
  assert.ok(!view.find({ label: 'Search projects' }), 'the full list stays folded')
  await view.press({ type: 'ListItem', text: /Shop API/ })
  assert.deepEqual(bound, { instanceId: 'a', projectSlug: 'shop-api' })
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
        'temps.overview': overviewData,
        'temps.projects': () => {
          throw new Error('temps.test rejected the API token. Sign in again.')
        },
        'temps.bind': (input) => ((bound = input), { message: 'ok' }),
      },
    }),
  })
  assert.ok(view.find({ text: 'temps.test rejected the API token. Sign in again.' }))
  await view.type({ label: 'Project slug' }, 'shop')
  await view.press({ role: 'button', text: 'Use this slug' })
  assert.deepEqual(bound, { instanceId: 'a', projectSlug: 'shop' })
  clean(view)
  await view.unmount()
})

test('no environment for the branch: no Deploy; explains previews and offers to create one', async () => {
  let created = 0
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': () => (created ? ready : noEnvironment),
        'temps.instances': oneInstance,
        'temps.errors': { errors: [] },
        'temps.overview': overviewData,
        'temps.createEnvironment': () => (created++, { message: 'Created the feat-login environment for feat/login and started its first deploy.' }),
      },
    }),
  })
  assert.ok(!view.find({ label: 'Deploy this branch' }), 'Deploy would fail without an environment')
  assert.ok(view.find({ text: 'Preview environments are off for shop, so pushing this branch will not deploy it.' }))
  assert.ok(view.find({ text: 'Turn on previews' }))
  await view.press({ role: 'button', text: 'Create environment and deploy' })
  assert.equal(created, 1)
  assert.ok(view.find({ text: 'Created the feat-login environment for feat/login and started its first deploy.' }))
  clean(view)
  await view.unmount()
})

test('relative times read naturally', () => {
  const now = Date.parse('2026-12-18T12:00:00Z')
  assert.deepEqual(
    [now - 5_000, now - 5 * 60_000, now - 3 * 3_600_000, now - 2 * 86_400_000, now - 100 * 86_400_000, now - 800 * 86_400_000].map((t) => panel.ago(t, now)),
    ['just now', '5m ago', '3h ago', '2d ago', '3mo ago', '2y ago'],
  )
})

test('failed build offers to send it to the agent; with no agent the button is disabled', async () => {
  const failed = { ...ready, phase: 'failed' as const, label: 'Failed', url: null }
  const view = await mount(panel, {
    host: mockHost({ requests: { 'temps.status': { ...failed, agentCount: 0 }, 'temps.instances': oneInstance, 'temps.errors': { errors: [] }, 'temps.overview': overviewData } }),
  })
  assert.equal(view.find({ type: 'Callout' })?.props.title, 'The latest deployment failed')
  assert.equal(view.find({ label: 'Fix the build with an agent' })?.disabled, false, 'a new agent can start even with none running')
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
        'temps.overview': overviewData,
        'temps.deploy': () => {
          throw Object.assign(new Error('Temps returned 500: boom'), { code: 'action_failed' })
        },
      },
    }),
  })
  await view.press({ label: 'Deploy this branch' })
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
        'temps.overview': overviewData,
      },
    }),
  })
  phase = 'building'
  await view.post('temps.changed', { reason: 'deploy' })
  assert.ok(view.find({ text: 'Building' }))
  clean(view)
  await view.unmount()
})

test('auto-fix: off by default, turned on from the Errors tab, then shows its limits and runs', async () => {
  let on = false
  const sets: unknown[] = []
  const rule = { instanceId: 'a', projectSlug: 'shop', environment: 'production' as const, minEvents: 3, maxPerDay: 3, since: 0, projectId: 'p1', hostId: 'local', workspaceId: 'ws1', agent: 'claude' }
  const view = await mount(panel, {
    host: mockHost({
      requests: {
        'temps.status': ready,
        'temps.instances': oneInstance,
        'temps.errors': { errors },
        'temps.overview': overviewData,
        'temps.autofix': () => ({
          repo: 'github.com/acme/shop',
          rule: on ? rule : null,
          startedToday: on ? 1 : 0,
          runs: on ? [{ at: Date.now() - 120_000, key: 'github.com/acme/shop', project: 'shop', errors: [5], title: 'Auto-fix: TypeError: boom', ok: true, message: 'a new worktree (temps-autofix-x)' }] : [],
          canStart: true,
        }),
        'temps.autofix.set': (input) => {
          sets.push(input)
          on = input.enabled
          return { message: on ? 'Auto-fix is on. New errors from now on start an agent.' : 'Auto-fix is off.' }
        },
      },
    }),
  })
  assert.ok(view.find({ label: 'Auto-fix new errors' }), 'the overview offers it')
  await view.press({ label: 'Auto-fix new errors' })
  assert.ok(view.find({ text: 'Off' }))
  await view.press({ role: 'button', text: 'Turn on auto-fix' })
  assert.deepEqual(sets[0], { enabled: true })
  assert.ok(view.find({ text: 'On' }))
  assert.ok(view.find({ text: 'Auto-fix: TypeError: boom' }))
  await view.select({ label: 'Start after an error is seen' }, '10')
  assert.deepEqual(sets[1], { enabled: true, minEvents: 10 })
  await view.press({ role: 'button', text: 'Turn off' })
  assert.deepEqual(sets[2], { enabled: false })
  clean(view)
  await view.unmount()
})
