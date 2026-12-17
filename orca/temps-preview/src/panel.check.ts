// `orca plugin check .` renders the panel once per scenario with these stand-in worker answers.
import { defineCheck } from 'orca/testing'
import type { TempsStatusView } from './temps-client/view'

const ready: TempsStatusView = {
  configured: true, problem: null, branch: 'feat/login', projectSlug: 'shop', phase: 'ready', label: 'Ready',
  summary: '', environmentName: 'feat-login', url: 'https://feat-login.shop.test',
  dashboardUrl: 'https://temps.test/projects/shop/deployments/300', commit: 'abcdef1', commitMessage: 'Fix login',
  previousDeploymentId: 299, agentCount: 1, checkedAt: 0,
}

export default defineCheck({
  notConfigured: {
    requests: {
      'temps.status': { ...ready, configured: false, problem: 'Set your Temps server URL in Settings → Plugins → Temps Preview.', phase: 'none', label: 'No deployment', environmentName: null, url: null },
      'temps.errors': { errors: [] },
    },
  },
  needsToken: {
    requests: {
      'temps.status': { ...ready, configured: false, problem: 'Add a Temps API token.', phase: 'none', label: 'No deployment' },
      'temps.errors': { errors: [] },
    },
  },
  ready: {
    requests: {
      'temps.status': ready,
      'temps.errors': { errors: [{ id: 5, title: 'Cannot read properties of undefined', errorType: 'TypeError', count: 12, lastSeen: '2026-12-17T10:00:00Z' }] },
    },
  },
  buildFailed: {
    requests: {
      'temps.status': { ...ready, phase: 'failed', label: 'Failed', url: null },
      'temps.errors': { errors: [] },
    },
  },
  noEnvironment: {
    requests: {
      'temps.status': { ...ready, phase: 'none', label: 'No deployment', environmentName: null, url: null, dashboardUrl: null, previousDeploymentId: null },
      'temps.errors': { errors: [] },
    },
  },
})
