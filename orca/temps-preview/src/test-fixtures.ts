// Stand-in worker answers shared by panel.test.tsx and panel.check.ts.
import type { TempsInstancesView, TempsStatusView } from './temps-client/view'

export const ready: TempsStatusView = {
  configured: true, problem: null, setup: null, instanceId: 'a', instanceName: 'temps.test',
  branch: 'feat/login', projectSlug: 'shop', phase: 'ready', label: 'Ready',
  summary: '', environmentName: 'feat-login', url: 'https://feat-login.shop.test',
  dashboardUrl: 'https://temps.test/projects/shop/deployments/300', commit: 'abcdef1', commitMessage: 'Fix login',
  previousDeploymentId: 299, agentCount: 1, checkedAt: 0,
}

export const notConnected: TempsStatusView = {
  ...ready, configured: false, problem: "Connect a Temps instance to see this workspace's previews.", setup: 'server',
  instanceId: null, instanceName: null, phase: 'none', label: 'No deployment', environmentName: null, url: null,
}

const a = { id: 'a', name: 'temps.test', serverUrl: 'https://temps.test', email: 'dev@temps.test', minted: true, signedIn: true }
const b = { id: 'b', name: 'Staging', serverUrl: 'https://staging.temps.test', email: null, minted: false, signedIn: true }

export const oneInstance: TempsInstancesView = {
  instances: [a], repo: 'github.com/acme/shop', checkout: '/repo', remote: 'github.com/acme/shop', detectedSlug: 'shop', binding: null, activeInstanceId: 'a', activeProjectSlug: 'shop',
}
export const twoInstances: TempsInstancesView = { ...oneInstance, instances: [a, b] }
export const noInstances: TempsInstancesView = { ...oneInstance, instances: [], activeInstanceId: null }
export const projectsOnA = {
  instanceId: 'a',
  projects: [{ slug: 'blog', name: 'Blog' }, { slug: 'shop', name: 'Shop' }],
  complete: true,
}
