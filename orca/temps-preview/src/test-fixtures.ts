// Stand-in worker answers shared by panel.test.tsx and panel.check.ts.
import type { TempsProjectItem, TempsProjectPage, TempsInstancesView, TempsStatusView, TempsOverview } from './temps-client/view'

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

const base = 'https://temps.test/projects/shop'
export const overviewData: TempsOverview = {
  scope: 'project',
  hours: 24,
  projectSlug: 'shop',
  projectName: 'Shop',
  projectPreset: 'nextjs',
  environmentName: 'feat-login',
  links: { project: base, analytics: `${base}/analytics`, speed: `${base}/speed`, traces: `${base}/traces`, errors: `${base}/errors`, deployments: `${base}/deployments` },
  visitors: { visitors: 1234, pageViews: 5600, visits: 1500, bounceRate: 41.2, trend: 12.5 },
  topPages: [{ path: '/', views: 3000 }, { path: '/pricing', views: 900 }],
  traffic: {
    visitors: 1200,
    sessions: 1500,
    pages: 42,
    returning: 18,
    hourly: Array.from({ length: 24 }, (_, i) => ({ at: Date.UTC(2026, 0, 1, i), count: (i * 7) % 30 })),
    breakdowns: [
      { key: 'pages', title: 'Top pages', url: 'https://temps.test/projects/web/analytics/pages', items: [{ value: '/', count: 800, percentage: 66.7 }, { value: '/pricing', count: 200, percentage: 16.7 }] },
      { key: 'referrers', title: 'Referrers', url: 'https://temps.test/projects/web/analytics/dimensions/referrers', items: [{ value: 'Direct', count: 700, percentage: 58.3 }, { value: 'google.com', count: 300, percentage: 25 }] },
    ],
  },
  vitals: [
    { name: 'LCP', value: 3200, display: '3.2 s', rating: 'fair' },
    { name: 'INP', value: 150, display: '150 ms', rating: 'good' },
    { name: 'CLS', value: 0.31, display: '0.31', rating: 'poor' },
  ],
  slowPages: [{ path: '/blog', events: 25, vitals: [{ name: 'LCP', value: 5200, display: '5.2 s', rating: 'poor' }] }],
  errors: { open: 2, events: 7, top: [{ id: 5, title: 'TypeError: boom', errorType: 'TypeError', count: 3, lastSeen: '2026-12-17T10:00:00Z' }] },
  traces: {
    total: 250,
    failing: 3,
    failed: [{ id: 'bad1', name: 'POST /checkout', service: 'web', durationMs: 830, spans: 12, errors: 1, startedAt: 1_765_000_000_000, url: `${base}/traces/bad1` }],
    slowest: [{ id: 'slow1', name: 'GET /search', service: 'web', durationMs: 2400, spans: 30, errors: 0, startedAt: 1_765_000_000_000, url: `${base}/traces/slow1` }],
  },
  deployments: [
    { id: 300, phase: 'ready', label: 'Ready', environment: 'Production', branch: 'main', commit: 'abcdef1', createdAt: 1_765_000_000_000, current: true, url: `${base}/deployments/300` },
  ],
}
export const emptyOverview: TempsOverview = { ...overviewData, visitors: null, topPages: [], traffic: null, vitals: null, slowPages: [], errors: { open: 0, events: 0, top: [] }, traces: null, deployments: [] }
