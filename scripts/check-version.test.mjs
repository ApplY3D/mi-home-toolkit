import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('only emits the release tag when all versions agree', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'check-version-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'src-tauri/src'), { recursive: true })
  copyFileSync(new URL('./check-version.mjs', import.meta.url), join(root, 'scripts/check-version.mjs'))
  writeFileSync(join(root, 'package.json'), '{"name":"sample","version":"2.3.4"}')
  writeFileSync(join(root, 'src-tauri/src/main.rs'), 'fn main() {}')
  const output = join(root, 'output')

  function check(ref, { cargo = '2.3.4', tauri = '../package.json', sha } = {}, error) {
    writeFileSync(join(root, 'src-tauri/Cargo.toml'), `[package]\nname="sample"\nversion="${cargo}"\n`)
    writeFileSync(join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ version: tauri }))
    writeFileSync(output, '')
    const result = spawnSync(process.execPath, ['scripts/check-version.mjs'], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: sha ? 'workflow_dispatch' : 'push',
        GITHUB_REF: ref,
        GITHUB_SHA: sha,
        GITHUB_OUTPUT: output,
      },
      encoding: 'utf8',
    })
    assert.equal(result.status, error ? 1 : 0, result.stderr)
    if (error) assert.match(result.stderr, error)
    assert.equal(readFileSync(output, 'utf8'), error ? '' : 'tag=v2.3.4\n')
  }

  check('refs/tags/v2.3.4')
  check('refs/tags/v2.3.40', {}, /Release tag must match/)
  check('refs/tags/v2.3.4', { cargo: '2.3.5' }, /Cargo.toml and package.json/)
  check('refs/tags/v2.3.4', { tauri: '2.3.5' }, /Tauri must read/)

  const git = (...args) => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
  git('init', '--initial-branch=main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  git('commit', '--allow-empty', '-m', 'Previous')
  git('commit', '--allow-empty', '-m', 'Current')
  const sha = git('rev-parse', 'HEAD')
  check('refs/heads/main', { sha })
  for (const annotation of [[], ['-a', '-m', 'Release']]) {
    git('tag', '--force', ...annotation, 'v2.3.4', 'HEAD')
    check('refs/heads/main', { sha })
    git('tag', '--force', ...annotation, 'v2.3.4', 'HEAD~')
    check('refs/heads/main', { sha }, /already points to a different commit/)
  }
})
