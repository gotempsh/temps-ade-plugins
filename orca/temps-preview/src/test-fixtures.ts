// Stand-in worker answers shared by panel.test.tsx and panel.check.ts.
import type { TempsProjectItem, TempsProjectPage, TempsInstancesView, TempsStatusView } from './temps-client/view'

export const ready: TempsStatusView = {
  configured: true, problem: null, setup: null, instanceId: 'a', instanceName: 'temps.test',
  branch: 'feat/login', projectSlug: 'shop', phase: 'ready', label: 'Ready',
  summary: '', environmentName: 'feat-login', url: 'https://feat-login.shop.test',
  dashboardUrl: 'https://temps.test/projects/shop/deployments/300', commit: 'abcdef1', commitMessage: 'Fix login',
  domains: [
    { url: 'https://shop.acme.com', custom: true, status: 'active', redirectTo: null },
    { url: 'https://www.shop.acme.com', custom: true, status: 'pending', redirectTo: null },
    { url: 'https://feat-login.shop.test', custom: false, status: null, redirectTo: null },
  ],
  hasEnvironment: true, previewsEnabled: true, previewSettingsUrl: 'https://temps.test/projects/shop/settings/delivery?section=previews',
  previousDeploymentId: 299, agentCount: 1, checkedAt: 0,
}
/** No environment tracks the branch, and the project has previews off. */
export const noEnvironment: TempsStatusView = {
  ...ready, phase: 'none', label: 'No deployment', environmentName: null, url: null, dashboardUrl: null, domains: [],
  previousDeploymentId: null, hasEnvironment: false, previewsEnabled: false,
}

export const notConnected: TempsStatusView = {
  ...ready, configured: false, problem: "Connect a Temps instance to see this workspace's previews.", setup: 'server',
  instanceId: null, instanceName: null, phase: 'none', label: 'No deployment', environmentName: null, url: null, domains: [],
}

const a = { id: 'a', name: 'temps.test', serverUrl: 'https://temps.test', email: 'dev@temps.test', minted: true, signedIn: true }
const b = { id: 'b', name: 'Staging', serverUrl: 'https://staging.temps.test', email: null, minted: false, signedIn: true }

export const oneInstance: TempsInstancesView = {
  matches: [], instances: [a], repo: 'github.com/acme/shop', checkout: '/repo', remote: 'github.com/acme/shop', detectedSlug: 'shop', binding: null, activeInstanceId: 'a', activeProjectSlug: 'shop',
}
export const twoInstances: TempsInstancesView = { ...oneInstance, instances: [a, b] }
export const noInstances: TempsInstancesView = { ...oneInstance, instances: [], activeInstanceId: null }
const day = 86_400_000
const now = Date.parse('2026-12-17T12:00:00Z')
/** Twelve projects on instance "a", as Temps lists them (newest first, by name here). */
export const allProjectsOnA: TempsProjectItem[] = [
  { slug: 'shop', name: 'Shop', preset: 'nextjs', repo: 'acme/shop', lastDeployedAt: now - day },
  { slug: 'blog', name: 'Blog', preset: 'astro', repo: 'acme/blog', lastDeployedAt: now - 3 * day },
  { slug: 'api', name: 'API', preset: 'rust', repo: 'acme/api', lastDeployedAt: now - 2 * day },
  { slug: 'docs', name: 'Docs', preset: 'docusaurus', repo: 'acme/docs', lastDeployedAt: null },
  { slug: 'admin', name: 'Admin', preset: 'vite', repo: 'acme/admin', lastDeployedAt: now - 9 * day },
  { slug: 'worker', name: 'Worker', preset: 'dockerfile', repo: null, lastDeployedAt: now - day },
  { slug: 'landing', name: 'Landing', preset: 'static', repo: 'acme/landing', lastDeployedAt: now },
  { slug: 'mobile-api', name: 'Mobile API', preset: 'go', repo: 'acme/mobile-api', lastDeployedAt: now - 4 * day },
  { slug: 'billing', name: 'Billing', preset: 'django', repo: 'acme/billing', lastDeployedAt: now - 5 * day },
  { slug: 'status', name: 'Status page', preset: null, repo: null, lastDeployedAt: null },
  { slug: 'search', name: 'Search', preset: 'python', repo: 'acme/search', lastDeployedAt: now - 6 * day },
  { slug: 'mail', name: 'Mail', preset: 'nodejs', repo: 'acme/mail', lastDeployedAt: now - 7 * day },
]
/** Stands in for the worker's `temps.projects`: pages of 8, searched by name or slug. */
export function projectPages(all: TempsProjectItem[] = allProjectsOnA, instanceId = 'a') {
  return ({ page = 1, search = '' }: { instanceId: string; page?: number; search?: string }): TempsProjectPage => {
    const q = search.trim().toLowerCase()
    const hits = all.filter((p) => !q || p.name.toLowerCase().includes(q) || p.slug.includes(q))
    return { instanceId, search: search.trim(), page, perPage: 8, total: hits.length, projects: hits.slice((page - 1) * 8, page * 8) }
  }
}
export const projectsOnA: TempsProjectPage = projectPages()({ instanceId: 'a' })
