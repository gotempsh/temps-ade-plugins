import { expect, test } from 'bun:test'
import { clipPrompt, formatBuildFailureForAgent, formatFixTask } from '../src/format'

const status = { branch: 'main', url: 'https://x.dev', project: { name: 'Site' }, latest: { commit_hash: 'abcdef1234567890' } } as any
const detail = (i: number) =>
  [`**TypeError: boom ${i}** (Temps error #${i})`, '- Occurrences: 30', '', 'Stack trace:', '```', ...Array.from({ length: 80 }, (_, j) => `    at fn${j} (src/file${j}.ts:${j}:1)`), '```'].join('\n')

test('fix task fits the limit, keeps the first errors and lists the rest', () => {
  const details = Array.from({ length: 10 }, (_, i) => detail(i + 1))
  const p = formatFixTask(status, details, { tools: false, maxChars: 4000 })
  expect(p.length).toBeLessThanOrEqual(4000)
  expect(p).toContain('These 10 errors are happening')
  expect(p).toContain('## Error 1')
  expect(p).toContain('## Also open')
  expect(p).toContain('TypeError: boom 10 (Temps error #10)')
  expect((p.match(/```/g) ?? []).length % 2).toBe(0)
})

test('small tasks are unchanged', () => {
  const p = formatFixTask(status, ['**E** (Temps error #1)'], { tools: false, maxChars: 4000 })
  expect(p).toBe(formatFixTask(status, ['**E** (Temps error #1)'], { tools: false }))
})

test('build log keeps its tail within the limit', () => {
  const log = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n')
  const p = formatBuildFailureForAgent(status, { name: 'build', error_message: 'failed' } as any, log, 4000)
  expect(p.length).toBeLessThanOrEqual(4000)
  expect(p).toContain('line 1999')
})

test('clipPrompt cuts long text', () => {
  expect(clipPrompt('a\n'.repeat(5000), 4000).length).toBeLessThanOrEqual(4000)
})
