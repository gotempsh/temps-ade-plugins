#!/usr/bin/env node
// Checks that each plugin is ready to release: one version across its manifest and package.json,
// a CHANGELOG entry for it, and the files a listing needs. (Stale client copies fail `bun test`.)
// Usage: node scripts/check-release.mjs            (exit 1 with a list of problems)
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const json = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'))
const problems = []

function changelogHas(dir, version) {
  const p = join(root, dir, 'CHANGELOG.md')
  if (!existsSync(p)) return false
  return new RegExp(`^## ${version.replace(/\./g, '\\.')}\\b`, 'm').test(readFileSync(p, 'utf8'))
}

function need(dir, files) {
  for (const f of files) if (!existsSync(join(root, dir, f))) problems.push(`${dir}: missing ${f}`)
}

const orca = json('orca/temps-preview/orca-plugin.json').version
const paseo = json('paseo/temps-preview/package.json').version
const orcaPkg = json('orca/temps-preview/package.json').version
if (orcaPkg !== orca) problems.push(`orca: package.json ${orcaPkg} differs from orca-plugin.json ${orca}`)
if (!changelogHas('orca/temps-preview', orca)) problems.push(`orca: CHANGELOG.md has no "## ${orca}"`)
if (!changelogHas('paseo/temps-preview', paseo)) problems.push(`paseo: CHANGELOG.md has no "## ${paseo}"`)
need('orca/temps-preview', ['README.md', 'LICENSE', 'CHANGELOG.md', json('orca/temps-preview/orca-plugin.json').icon])
need('paseo/temps-preview', ['README.md', 'OVERVIEW.md', 'LICENSE', 'CHANGELOG.md', json('paseo/temps-preview/paseo-plugin.json').icon])

// The Paseo registry rejects overviews with installation commands or em dashes.
const overview = readFileSync(join(root, 'paseo/temps-preview/OVERVIEW.md'), 'utf8')
if (/plugin (install|add)\b/.test(overview)) problems.push('paseo: OVERVIEW.md must not contain installation commands')
if (overview.includes('—')) problems.push('paseo: OVERVIEW.md must not contain em dashes')

const manifest = json('paseo/temps-preview/paseo-plugin.json')
const pkg = json('paseo/temps-preview/package.json')
for (const f of ['paseo-plugin.json', 'OVERVIEW.md', 'assets']) if (!pkg.files.includes(f)) problems.push(`paseo: package.json "files" lacks ${f}`)
if (manifest.description !== pkg.description) problems.push('paseo: package.json description differs from paseo-plugin.json')

if (problems.length) {
  console.error(`Not ready to release:\n- ${problems.join('\n- ')}`)
  process.exit(1)
}
console.log(`Ready: Orca ${orca}, Paseo ${paseo}`)
