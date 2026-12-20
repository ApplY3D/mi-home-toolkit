import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { decode, downloader, plainPath, update, verify } from './miot-specs.mjs'

const json = (obj) => Buffer.from(JSON.stringify(obj))
const release = (id, version = 1) => ({
  model: 'test.plug.' + id,
  version,
  ts: 100,
  type: 'urn:miot-spec-v2:device:outlet:0000A002:test-' + id + ':' + version,
})
const a = release('a'),
  b = release('b'),
  newer = release('a', 2)
const doc = (r, label = 'plug') =>
  json({
    type: r.type,
    description: label,
    services: [{ iid: 1, type: 'urn:miot-spec-v2:service:outlet:00007801:test-a:1' }],
  })

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'miot-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'catalog'),
    cache = join(base, 'cache')
  const calls = []
  const run = (rows, options = {}, body = doc) =>
    update({ dir, cache, ...options }, async (path) => {
      calls.push(path)
      if (path === 'instances?status=released') return json({ instances: rows })
      const r = rows.find((r) => path === 'instance?type=' + encodeURIComponent(r.type))
      assert.ok(r, path)
      return body(r)
    })
  return { base, dir, cache, calls, run }
}

test('reuse shards without plain files, fetch only changed release tuples, repair and repeat', async (t) => {
  const { dir, cache, calls, run } = fixture(t)
  const first = await run([a, b])
  assert.equal(calls.length, 3)
  rmSync(cache, { recursive: true })
  calls.length = 0
  assert.equal((await run([a, b])).root, first.root)
  assert.deepEqual(calls, ['instances?status=released'])
  calls.length = 0
  const second = await run([a, b, newer])
  assert.equal(calls.length, 2)
  assert.ok(calls[1].endsWith(encodeURIComponent(newer.type)))
  assert.equal(second.docs.size, 2)
  assert.notEqual(second.root, first.root)
  writeFileSync(join(dir, '00.br'), 'corrupt')
  assert.throws(() => verify(dir))
  calls.length = 0
  assert.equal((await run([a, b, newer])).root, second.root)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].endsWith(encodeURIComponent(b.type)))
  calls.length = 0
  await run([a, b, { ...newer, ts: 101 }])
  assert.equal(calls.length, 2)
  await assert.rejects(run([a, b]), /downgraded/)
  await assert.rejects(run([newer]), /downgraded/)
})

test('failed update preserves good output and valid downloads resume from plain cache', async (t) => {
  const { dir, cache, calls, run, base } = fixture(t)
  const old = await run([a])
  const c = release('c')
  await assert.rejects(
    run([a, b, c], {}, (r) => (r === b ? doc(b) : doc(a))),
    /Wrong/
  )
  assert.equal(verify(dir).root, old.root)
  const index = join(base, 'index.json')
  writeFileSync(index, json({ instances: [a, b, c] }))
  await assert.rejects(run([], { index }), /Offline cache miss/)
  calls.length = 0
  const next = await run([a, b, c])
  assert.deepEqual(calls.slice(1), ['instance?type=' + encodeURIComponent(c.type)])
  renameSync(dir, dir + '.previous')
  calls.length = 0
  assert.equal((await run([], { index })).root, next.root)
  assert.equal(calls.length, 0)
  assert.ok(existsSync(plainPath(cache, c)))
  const changed = await run([a, b, c], { refresh: [a.model] }, (r) => doc(r, 'edited'))
  assert.notEqual(next.root, changed.root)
  assert.equal((await run([a, b, c])).root, changed.root)
})

test('updates and interrupted swaps preserve the guide outside the generated files', async (t) => {
  const { dir, run } = fixture(t)
  const first = await run([a])
  const path = join(dir, 'README.md')
  const guide = Buffer.from('# Local edits\r\n\r\nKeep these bytes →  \r\n')
  writeFileSync(path, guide)
  assert.equal(verify(dir).root, first.root)
  const changed = await run([a, b])
  assert.notEqual(changed.root, first.root)
  assert.deepEqual(readFileSync(path), guide)
  renameSync(dir, dir + '.previous')
  await assert.rejects(run([a]), /downgraded/)
  assert.deepEqual(readFileSync(path), guide)
  assert.equal(verify(dir).root, changed.root)
  rmSync(join(dir, '00.br'))
  assert.equal((await run([a, b])).root, changed.root)
  assert.deepEqual(readFileSync(path), guide)
  assert.deepEqual(readdirSync(dir).sort(), [
    '00.br', 'README.md', 'index.br', 'manifest.json', 'manifest.sha256', 'routes.json',
  ])
})

test('verification and rotation reject unexpected entries including additional shards', async (t) => {
  const { dir, run } = fixture(t)
  await run([a])
  for (const name of ['notes.md', '01.br', 'README.md']) {
    const extra = join(dir, name)
    if (name === 'README.md') mkdirSync(extra)
    else writeFileSync(extra, 'unexpected')
    assert.throws(() => verify(dir), /Unexpected catalog entry/)
    await assert.rejects(run([a, b]), /Unexpected catalog entry/)
    assert.ok(existsSync(extra))
    rmSync(extra, { recursive: true })
  }
})

test('damaged plain file, missing shard, explicit gap, and offline digest checks', async (t) => {
  const { dir, cache, calls, run } = fixture(t)
  await run([a, b], { skip: [b.model] })
  const path = plainPath(cache, a)
  writeFileSync(path, doc(a, 'undetected by schema'))
  rmSync(join(dir, '00.br'))
  assert.throws(() => verify(dir))
  calls.length = 0
  const complete = await run([a, b])
  assert.equal(calls.length, 3)
  assert.equal(complete.docs.size, 2)
  await assert.rejects(run([a, b], { skip: [a.model] }))
  writeFileSync(join(dir, 'routes.json'), Buffer.from([0, 0, 0, 0]))
  assert.throws(() => verify(dir))
  writeFileSync(join(dir, 'manifest.json'), '{}')
  assert.throws(() => verify(dir))
})

test('wrong plain identity with matching digest and malformed content never become hits', async (t) => {
  const { dir, cache, calls, run } = fixture(t)
  await run([a])
  const path = plainPath(cache, a)
  writeFileSync(path, doc(b))
  writeFileSync(path + '.sha256', createHash('sha256').update(doc(b)).digest('hex'))
  rmSync(dir, { recursive: true })
  calls.length = 0
  await run([a])
  assert.equal(calls.length, 2)
  for (const bad of [
    doc(b),
    json({ type: a.type, services: [{}] }),
    Buffer.from('<html>'),
    Buffer.from('{"type":"wrong",' + doc(a).toString().slice(1)),
    Buffer.alloc(524289),
  ]) {
    await assert.rejects(run([a], { refresh: [a.model] }, () => bad))
    assert.ok(verify(dir).docs.size === 1)
  }
  for (const rows of [
    [],
    [a, { ...a, ts: 42 }],
    [a, { ...newer, type: a.type }],
    [{ ...a, status: 'withdrawn' }],
  ]) {
    await assert.rejects(run(rows))
  }
  assert.equal((await run([a, a])).docs.size, 1)
})

test('HTTP identity, gzip, deflate and Brotli, bounded retry and invalid encodings', async (t) => {
  const { dir, cache } = fixture(t)
  for (const [encoding, pack] of [
    ['identity', (b) => b],
    ['gzip', gzipSync],
    ['br', brotliCompressSync],
    ['deflate', deflateSync],
  ]) {
    const waits = []
    let calls = 0
    const download = downloader(
      async (path) => {
        if (++calls === 1) return { status: 429, headers: { 'retry-after': '17' } }
        return {
          status: 200,
          headers: { 'content-encoding': encoding },
          bytes: pack(path.startsWith('instances?') ? json({ instances: [a] }) : doc(a)),
        }
      },
      (ms) => waits.push(ms)
    )
    await update({ dir, cache, refresh: [a.model] }, download)
    assert.deepEqual(waits, [0, 17000, 3000])
    if (encoding !== 'identity') {
      assert.throws(() => decode(doc(a), encoding, 1000))
      assert.throws(() => decode(pack(doc(a)).subarray(0, -2), encoding, 1000))
      assert.throws(() => decode(pack(Buffer.alloc(10000)), encoding, 1024))
    }
  }
  assert.throws(() => decode(doc(a), 'br, gzip', 1024))
  assert.throws(() => decode(doc(a), 'zstd', 1024))
  let attempts = 0
  await assert.rejects(
    downloader(
      async () => {
        attempts++
        return { status: 503, headers: {} }
      },
      () => {}
    )('x', 100)
  )
  assert.equal(attempts, 3)
  await assert.rejects(
    downloader(
      async () => ({ status: 429, headers: { 'retry-after': '300' } }),
      () => {}
    )('x', 100)
  )
})

test('reconstruct a missing shard from plain files while retaining other shards', async (t) => {
  const { base, dir, cache, run, calls } = fixture(t)
  // Seed the plain cache without issuing hundreds of fake downloads.
  const rows = Array.from({ length: 513 }, (_, i) => release(String(i)))
  const index = join(base, 'index.json')
  writeFileSync(index, json({ instances: rows }))
  mkdirSync(cache)
  for (const r of rows) {
    const path = plainPath(cache, r)
    const raw = doc(r)
    writeFileSync(path, raw)
    writeFileSync(path + '.sha256', createHash('sha256').update(raw).digest('hex'))
  }
  const first = await run([], { index })
  const table = JSON.parse(readFileSync(join(dir, 'routes.json')))
  for (const r of rows) {
    if (table[r.model].shard === '00.br') rmSync(plainPath(cache, r))
  }
  rmSync(join(dir, '01.br'))
  assert.equal((await run([], { index })).root, first.root)
  assert.equal(calls.length, 0)
  assert.equal(verify(dir).docs.size, 513)
})

// Recompute both digests to exercise routing checks independently of integrity checks.
function replaceRoutes(dir, data, format = 2) {
  const sha = bytes => createHash('sha256').update(bytes).digest('hex')
  const path = join(dir, 'manifest.json')
  const manifest = JSON.parse(readFileSync(path))
  manifest.format = format
  if (format === 1) delete manifest.lookup
  manifest.routes = { bytes: data.length, sha256: sha(data), unpacked: data.length }
  const text = JSON.stringify(manifest) + '\n'
  writeFileSync(join(dir, format === 1 ? 'routes.bin' : 'routes.json'), data)
  writeFileSync(path, text)
  writeFileSync(join(dir, 'manifest.sha256'), sha(text) + '\n')
}

test('an offline v1 upgrade preserves gaps, bodies and the guide without a plain cache', async (t) => {
  const { dir, cache, base, calls, run } = fixture(t)
  const rows = [a, newer, b]
  const index = join(base, 'index.json')
  writeFileSync(index, json({ instances: rows }))
  const initial = await run(rows, { skip: [b.model] })
  const original = readFileSync(join(dir, '00.br'))
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'routes.json'))), {
    [a.model]: { version: 2, shard: '00.br', line: 1 },
  })
  rmSync(cache, { recursive: true })
  rmSync(join(dir, 'routes.json'))
  replaceRoutes(dir, Buffer.from([255, 255, 0, 0, 255, 255]), 1)
  writeFileSync(join(dir, 'README.md'), 'Guide')
  calls.length = 0
  assert.equal((await run([], { index, skip: [b.model] })).root, initial.root)
  assert.deepEqual(calls, [])
  assert.ok(!existsSync(join(dir, 'routes.bin')))
  assert.equal(readFileSync(join(dir, 'README.md'), 'utf8'), 'Guide')
  assert.deepEqual(readFileSync(join(dir, '00.br')), original)
  await run(rows)
  assert.deepEqual(calls, ['instances?status=released', 'instance?type=' + encodeURIComponent(b.type)])
})

test('model routes are sorted with one-based lines and reject invalid records after rehashing', async (t) => {
  const { dir, run } = fixture(t)
  await run([b, a, newer])
  const raw = readFileSync(join(dir, 'routes.json'), 'utf8')
  const table = JSON.parse(raw)
  assert.deepEqual(Object.keys(table), [a.model, b.model])
  assert.equal(table[a.model].version, 2)
  assert.deepEqual(Object.values(table).map(r => r.line).sort(), [1, 2])
  const reject = (data) => {
    replaceRoutes(dir, Buffer.from(data))
    assert.throws(() => verify(dir))
  }
  const edit = (field, value) => raw.replace(
    JSON.stringify(field) + ': ' + JSON.stringify(table[a.model][field]),
    JSON.stringify(field) + ': ' + JSON.stringify(value)
  )
  for (const value of [null, true, '1', -1, 0, 0.5, 3, 513, table[b.model].line])
    reject(edit('line', value))
  for (const value of [null, 0, '../00.br', '0.br', '00.br/', '01.br', '99.br'])
    reject(edit('shard', value))
  for (const value of [null, '2', 1, 3]) reject(edit('version', value))
  reject(raw.replace(a.model, 'unknown.model'))
  reject(raw.replace(b.model, a.model))
  reject(raw.replace('"version": 2', '"version": 2, "version": 2'))
  reject(raw.replace('"version": 2', '"unknown": 0, "version": 2'))
  reject(raw.replace(/  "test.plug.a".*\n/, ''))
  for (const data of ['{}', '[]', 'null', '{', ' '.repeat((10 << 20) + 1)]) reject(data)
})
