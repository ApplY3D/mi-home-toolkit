import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('only emits the release tag when all versions agree', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'check-version-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'src-tauri/src'), { recursive: true })
  copyFileSync(
    new URL('./check-version.mjs', import.meta.url),
    join(root, 'scripts/check-version.mjs')
  )
  writeFileSync(join(root, 'src-tauri/src/main.rs'), 'fn main() {}')
  const output = join(root, 'output')

  function check(
    ref,
    {
      version = '2.3.4',
      cargo = version,
      lock = version,
      tauri = '../package.json',
      event = 'push',
    } = {},
    error
  ) {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'sample', version }))
    writeFileSync(
      join(root, 'src-tauri/Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "sample"\nversion = "' + lock + '"\n'
    )
    writeFileSync(
      join(root, 'src-tauri/Cargo.toml'),
      `[package]\nname="sample"\nversion="${cargo}"\n`
    )
    writeFileSync(join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ version: tauri }))
    writeFileSync(output, '')
    const result = spawnSync(process.execPath, ['scripts/check-version.mjs'], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_REF: ref,
        GITHUB_EVENT_NAME: event,
        GITHUB_OUTPUT: output,
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, error ? 1 : 0, result.stderr)
    if (error) assert.match(result.stderr, error)
    const release = !error && event === 'push' && ref === 'refs/tags/v2.3.4'
    assert.equal(readFileSync(output, 'utf8'), release ? 'tag=v2.3.4\n' : '')
  }

  check('refs/tags/v2.3.4')
  check('refs/tags/v2.3.40', {}, /Release tag must match/)
  check('refs/tags/v2.3.4', { cargo: '2.3.5' }, /Cargo.toml and package.json/)
  check('refs/tags/v2.3.4', { tauri: '2.3.5' }, /Tauri must read/)

  check('refs/heads/main')
  check('refs/heads/main', { event: 'workflow_dispatch' })
  check('refs/tags/v2.3.4', { event: 'workflow_dispatch' })
  check('refs/tags/v2.3.4', { lock: '2.3.3' }, /Update Cargo.lock/)
  for (const version of ['2.3.4-rc.1', '2.3.4+local', '1000000000.3.4'])
    check('refs/heads/main', { version }, /Expected stable/)
})
