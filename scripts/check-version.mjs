import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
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

// --no-deps avoids a registry fetch but does not check the lockfile.
// Read the local package entry in Cargo's generated lockfile. Release
// compilation uses --locked to validate the entire dependency graph.
const lock = readFileSync(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8')
const local = lock
  .split('[[package]]')
  .find(
    (entry) =>
      entry.split(/\r?\n/).includes('name = ' + JSON.stringify(pkg.name)) &&
      !/^source = /m.test(entry)
  )
assert.equal(local?.match(/^version = "([^"]+)"\r?$/m)?.[1], pkg.version, 'Update Cargo.lock')

// Match the stable tags understood by Settings.
const tag = `v${pkg.version}`
assert.match(
  tag,
  /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/,
  'Expected stable X.Y.Z'
)
const { GITHUB_REF, GITHUB_OUTPUT, GITHUB_EVENT_NAME } = process.env
if (GITHUB_REF?.startsWith('refs/tags/')) {
  assert.equal(GITHUB_REF, `refs/tags/${tag}`, 'Release tag must match package.json')
}
// Manual builds are run artifacts only, even on an existing release tag.
if (GITHUB_OUTPUT && GITHUB_EVENT_NAME === 'push' && GITHUB_REF === 'refs/tags/' + tag)
  appendFileSync(GITHUB_OUTPUT, `tag=${tag}\n`)
console.log(`Verified ${pkg.name} ${tag}`)
