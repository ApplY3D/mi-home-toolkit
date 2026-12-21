import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('removes obsolete numbered shards only in the browser output', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'browser-shards-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'specs/miot')
  const output = join(root, 'wasm-adapter/pkg/miot')
  const script = join(root, 'scripts/browser-shards.mjs')
  mkdirSync(join(root, 'scripts'))
  mkdirSync(source, { recursive: true })
  mkdirSync(output, { recursive: true })
  copyFileSync(new URL('./browser-shards.mjs', import.meta.url), script)
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ shards: [{}] }))
  writeFileSync(join(source, '00.br'), 'fresh')
  writeFileSync(join(source, '99.bin'), 'source')
  for (const file of ['00.bin', '99.bin', 'other.bin', '99.br'])
    writeFileSync(join(output, file), 'old')
  execFileSync(process.execPath, [script])
  assert.deepEqual(readdirSync(output).sort(), ['00.bin', '99.br', 'other.bin'])
  assert.equal(readFileSync(join(output, '00.bin'), 'utf8'), 'fresh')
  assert.equal(readFileSync(join(source, '99.bin'), 'utf8'), 'source')
})
