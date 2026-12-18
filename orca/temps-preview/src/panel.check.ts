// `orca plugin check .` renders the panel once per scenario with these stand-in worker answers.
import { defineCheck } from 'orca/testing'
import { overviewData, noEnvironment, noInstances, notConnected, oneInstance, projectsOnA, ready, twoInstances } from './test-fixtures'

const noErrors = { errors: [] }

export default defineCheck({
  notConnected: {
    requests: { 'temps.status': notConnected, 'temps.instances': noInstances, 'temps.errors': noErrors, 'temps.overview': overviewData },
  },
  chooseProject: {
    requests: {
      'temps.status': { ...notConnected, setup: 'project', problem: 'None of your Temps instances has a project "shop". Choose the instance and project for this repository.' },
      'temps.instances': { ...twoInstances, activeInstanceId: null },
      'temps.projects': projectsOnA,
      'temps.errors': noErrors, 'temps.overview': overviewData,
    },
  },
  signedOut: {
    requests: {
      'temps.status': { ...notConnected, setup: 'token', instanceId: 'a', instanceName: 'temps.test', problem: 'temps.test rejected the API token. Sign in again.' },
      'temps.instances': oneInstance,
      'temps.projects': projectsOnA,
      'temps.errors': noErrors, 'temps.overview': overviewData,
    },
  },
  ready: {
    requests: {
      'temps.status': ready,
      'temps.instances': oneInstance,
      'temps.projects': projectsOnA,
      'temps.errors': { errors: [{ id: 5, title: 'TypeError: Cannot read properties of undefined', errorType: 'TypeError', count: 12, lastSeen: '2026-12-17T10:00:00Z' }] },
      'temps.overview': overviewData,
    },
  },
  readyWithTwoInstances: {
    requests: { 'temps.status': ready, 'temps.instances': twoInstances, 'temps.errors': noErrors, 'temps.overview': overviewData },
  },
  buildFailed: {
    requests: { 'temps.status': { ...ready, phase: 'failed', label: 'Failed', url: null }, 'temps.instances': oneInstance,
      'temps.projects': projectsOnA, 'temps.errors': noErrors, 'temps.overview': overviewData },
  },
  noEnvironment: {
    requests: {
      'temps.status': noEnvironment,
      'temps.instances': oneInstance,
      'temps.projects': projectsOnA,
      'temps.errors': noErrors, 'temps.overview': overviewData,
    },
  },
})
