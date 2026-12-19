import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import pkg from '../package.json' with { type: 'json' }
import tauri from '../src-tauri/tauri.conf.json' with { type: 'json' }

const { packages } = JSON.parse(
  execFileSync('cargo', ['metadata', '--format-version=1', '--no-deps', '--frozen'], {
    cwd: new URL('../src-tauri/', import.meta.url),
    encoding: 'utf8',
  })
)
const app = packages.find(({ name }) => name === pkg.name)
assert.equal(tauri.version, '../package.json', 'Tauri must read the version from package.json')
assert.ok(app, `Missing Cargo package ${pkg.name}`)
assert.equal(app.version, pkg.version, 'Cargo.toml and package.json versions must match')

const tag = `v${pkg.version}`
const { GITHUB_REF, GITHUB_OUTPUT, GITHUB_EVENT_NAME, GITHUB_SHA } = process.env
if (GITHUB_REF?.startsWith('refs/tags/')) {
  assert.equal(GITHUB_REF, `refs/tags/${tag}`, 'Release tag must match package.json')
} else if (GITHUB_EVENT_NAME === 'workflow_dispatch') {
  const git = (...args) =>
    execFileSync('git', args, { cwd: new URL('../', import.meta.url), encoding: 'utf8' }).trim()
  if (git('tag', '--list', tag)) {
    const target = git('rev-parse', '--verify', `refs/tags/${tag}^{commit}`)
    assert.equal(target, GITHUB_SHA, `${tag} already points to a different commit`)
  }
}
if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `tag=${tag}\n`)
console.log(`Verified ${pkg.name} ${tag}`)
