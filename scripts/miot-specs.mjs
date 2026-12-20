// Maintainer-only. Nothing in the application or its build invokes this script.
import { createHash } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { get } from 'node:https'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { brotliCompressSync, brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'

const INDEX = 4 << 20,
  SPEC = 512 << 10,
  SHARD = 10 << 20,
  ROUTES = 10 << 20,
  WIDTH = 512
const sha = (data) => createHash('sha256').update(data).digest('hex')
const key = (r) => JSON.stringify([r.model, r.version, r.type, r.ts])
const file = (i) => String(i).padStart(2, '0') + '.br'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const check = (ok, why) => {
  if (!ok) throw new Error(why)
}

function read(path, limit, digest) {
  const fd = openSync(path, 'r')
  try {
    const stat = fstatSync(fd)
    check(stat.isFile() && stat.size <= limit, 'Invalid size for ' + path)
    const bytes = readFileSync(fd)
    check(bytes.length <= limit && (!digest || sha(bytes) === digest), 'Damaged ' + path)
    return bytes
  } finally {
    closeSync(fd)
  }
}

function replace(path, data) {
  const tmp = path + '.' + process.pid + '.tmp'
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

// Unlike fetch, HTTPS returns wire bytes. Never guess encoding from a filename.
export function decode(bytes, encoding, limit, wire = limit) {
  check(bytes.length <= wire, 'Wire size limit')
  const codec = (encoding ?? 'identity').toLowerCase().trim()
  if (codec === 'identity') return bytes
  const unpack = new Map([
    ['gzip', gunzipSync],
    ['deflate', inflateSync],
    ['br', brotliDecompressSync],
  ]).get(codec)
  check(unpack, 'Unsupported Content-Encoding: ' + codec)
  const { buffer, engine } = unpack(bytes, { maxOutputLength: limit, info: true })
  check(engine.bytesWritten === bytes.length, 'Trailing compressed data')
  return buffer
}

function request(path, limit) {
  return new Promise((resolve, reject) => {
    get(
      'https://miot-spec.org/miot-spec-v2/' + path,
      {
        headers: { 'Accept-Encoding': 'gzip, deflate, br' },
        signal: AbortSignal.timeout(30000),
      },
      (res) => {
        const chunks = []
        let size = 0
        res.on('error', reject)
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > limit) res.destroy(new Error('Wire size limit'))
          else chunks.push(chunk)
        })
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) })
        )
      }
    ).on('error', reject)
  })
}

export function downloader(send = request, wait = sleep) {
  let delay = 0
  return async (path, limit) => {
    for (let attempt = 0; ; attempt++) {
      await wait(delay)
      delay = 3000
      let response
      try {
        response = await send(path, limit)
      } catch (err) {
        if (attempt === 2 || !['ABORT_ERR', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(err.code))
          throw err
        delay = 5000 * 2 ** attempt
        continue
      }
      const { status, headers, bytes } = response
      if (status === 200) return decode(bytes, headers['content-encoding'], limit)
      check(attempt < 2 && [429, 500, 502, 503, 504].includes(status), 'HTTP ' + status)
      const after = headers['retry-after'] ?? '0'
      const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()
      check(ms <= 60000, 'Rate limited, stop and retry later. Retry-After: ' + after)
      delay = Math.max(ms, 5000 * 2 ** attempt)
    }
  }
}

function parse(text) {
  // JSON.parse collapses duplicate fields. Count the original object keys too.
  let keys = 0
  const value = JSON.parse(text, function (name, v, ctx) {
    if (!Array.isArray(this)) keys++
    if (typeof v === 'number') {
      check(Number.isFinite(v), 'Non-finite number')
      if (['version', 'ts', 'iid'].includes(name))
        check(/^\d+$/.test(ctx.source), 'Expected unsigned integer')
    }
    return v
  })
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:?)/g)) if (token[1]) keys--
  check(keys === 1, 'Duplicate JSON key')
  return value
}

// Match the Rust released index. Reject an invalid snapshot rather than falling back.
function selection(bytes) {
  const { instances } = parse(utf8.decode(bytes))
  check(Array.isArray(instances) && instances.length && instances.length <= 50000, 'Bad registry')
  const latest = new Map(),
    conflicts = new Set()
  for (const [i, r] of instances.entries()) {
    const { model, version, type, ts, status = 'released' } = r
    const urn = /^urn:miot-spec-v2:device:[\w-]+:[\da-fA-F]{8}:([\w-]+):([1-9]\d*)(?::[\da-fA-F]{8})?$/.exec(
      type
    )
    check(
      typeof model === 'string' &&
        model.length <= 128 &&
        /^[\w-]+(?:\.[\w-]+)*$/.test(model) &&
        typeof type === 'string' &&
        type.length <= 256 &&
        urn &&
        Number(urn[2]) === version &&
        version <= 0xffffffff &&
        (ts == null || (Number.isSafeInteger(ts) && ts >= 0)) &&
        typeof status === 'string',
      'Invalid release at row ' + i
    )
    if (status !== 'released') continue
    const old = latest.get(model)
    if (!old || old.version < version) {
      latest.set(model, { model, version, type, ts, i, token: urn[1] })
      conflicts.delete(model)
    } else if (old.version === version && key(old) !== key(r)) conflicts.add(model)
  }
  check(latest.size && !conflicts.size, 'Empty or ambiguous latest releases: ' + [...conflicts])
  return { latest, rows: instances.length }
}

function document(bytes, r) {
  check(
    bytes.length <= SPEC && !bytes.includes(0) && !bytes.includes(10),
    'Invalid shard framing or document size'
  )
  const d = parse(utf8.decode(bytes))
  // Preserve public document bytes, including definitions Rust rejects for control.
  // Check the wire shape here. Semantic constraints (e.g. positive, unique IIDs) stay in Rust.
  function item(v, kind) {
    if (!Number.isInteger(v?.iid) || v.iid < 0 || v.iid > 0xffffffff || typeof v.type !== 'string')
      return false
    const [urn, vendor, category, name] = v.type.split(':')
    return urn === 'urn' && vendor && category === kind && name
  }
  function property(p) {
    return (
      item(p, 'property') &&
      typeof p.format === 'string' &&
      Array.isArray(p.access) &&
      p.access.every((a) => typeof a === 'string')
    )
  }
  function service(s) {
    return (
      item(s, 'service') &&
      (s.properties === undefined || (Array.isArray(s.properties) && s.properties.every(property))) &&
      (s.actions === undefined || (Array.isArray(s.actions) && s.actions.every((a) => item(a, 'action'))))
    )
  }
  check(
    d?.type === r.type && Array.isArray(d.services) && d.services.length && d.services.every(service),
    'Wrong device type or schema for ' + r.model
  )
}

function blob(dir, name, meta, limit) {
  check(
    meta.bytes > 0 &&
      meta.bytes <= (name === 'routes.json' ? ROUTES : SPEC) &&
      meta.unpacked > 0 &&
      meta.unpacked <= limit &&
      /^[a-f\d]{64}$/.test(meta.sha256),
    'Bad metadata for ' + name
  )
  const bytes = read(join(dir, name), meta.bytes, meta.sha256)
  const raw = name.endsWith('.br') ? decode(bytes, 'br', meta.unpacked, SPEC) : bytes
  check(bytes.length === meta.bytes && raw.length === meta.unpacked, 'Wrong length for ' + name)
  return raw
}

// Only the numbered shards listed in the manifest belong in either build.
// A missing shard can still be repaired. Never rotate away unrelated files.
function checkFiles(dir, shardCount, routeFile) {
  const names = new Set(['README.md', 'manifest.json', 'manifest.sha256', routeFile, 'index.br'])
  for (let i = 0; i < shardCount; i++) names.add(file(i))
  for (const entry of readdirSync(dir, { withFileTypes: true }))
    check(entry.isFile() && names.has(entry.name), 'Unexpected catalog entry: ' + entry.name)
}

// Keep the source searchable by model. Cargo converts it to a compact lookup
// in its output directory. Both tools independently derive the same digest.
function encodeRoutes(ordered) {
  const lines = ordered.map(({ model, version }, pos) =>
    `  "${model}": {"version": ${version}, "shard": "${file(Math.floor(pos / WIDTH))}", "line": ${pos % WIDTH + 1}}`
  )
  return Buffer.from('{\n' + lines.sort().join(',\n') + '\n}\n')
}

function lookupDigest(ordered, rows) {
  const lookup = Buffer.alloc(rows * 2, 255)
  ordered.forEach((r, pos) => lookup.writeUInt16BE(pos, r.i * 2))
  return sha(lookup)
}

function readRoutes(dir, m, latest, name) {
  const raw = blob(dir, name, m.routes, ROUTES)
  const ordered = []
  const assign = (r, pos) => {
    check(pos < m.documents && !ordered[pos], 'Duplicate or invalid route')
    ordered[pos] = r
  }
  // Only the updater imports v1, so an offline upgrade can reuse all bodies.
  if (m.format === 1) {
    check(raw.length === m.rows * 2, 'Wrong binary route count')
    for (const r of latest.values()) {
      const pos = raw.readUInt16BE(2 * r.i)
      if (pos !== 65535) assign(r, pos)
    }
  } else {
    const routes = parse(utf8.decode(raw))
    check(routes && typeof routes === 'object' && !Array.isArray(routes), 'Invalid route table')
    for (const [model, entry] of Object.entries(routes)) {
      const r = latest.get(model)
      check(
        r && entry?.version === r.version &&
          typeof entry.shard === 'string' && /^\d\d\.br$/.test(entry.shard) &&
          Number.isInteger(entry.line) && entry.line >= 1 && entry.line <= WIDTH,
        'Invalid route for ' + model
      )
      assign(r, Number(entry.shard.slice(0, 2)) * WIDTH + entry.line - 1)
    }
  }
  check(ordered.filter(Boolean).length === m.documents, 'Missing route')
  const digest = lookupDigest(ordered, m.rows)
  if (m.format === 1) check(digest === m.routes.sha256, 'Non-latest route')
  else check(encodeRoutes(ordered).equals(raw) && digest === m.lookup, 'Route mismatch')
  return ordered
}

function unpack(dir, root, repair = false) {
  const m = parse(utf8.decode(read(join(dir, 'manifest.json'), 32768, root)))
  const index = blob(dir, 'index.br', m.index, INDEX)
  check(m.source === sha(index), 'Index digest mismatch')
  const { latest, rows } = selection(index)
  const routeFile = m.format === 1 ? 'routes.bin' : 'routes.json'
  check(
    (m.format === 2 || (repair && m.format === 1)) &&
      m.width === WIDTH &&
      m.rows === rows &&
      Number.isInteger(m.documents) &&
      m.documents > 0 &&
      m.documents <= latest.size &&
      m.shards.length === Math.ceil(m.documents / WIDTH),
    'Invalid manifest'
  )
  checkFiles(dir, m.shards.length, routeFile)
  const ordered = readRoutes(dir, m, latest, routeFile)
  const docs = new Map()
  for (const [i, meta] of m.shards.entries()) {
    const group = ordered.slice(i * WIDTH, (i + 1) * WIDTH)
    try {
      const lines = utf8.decode(blob(dir, file(i), meta, SHARD)).split('\n')
      check(lines.length === group.length, 'Shard row count')
      for (const [j, r] of group.entries()) {
        const line = lines[j],
          start = r.token.length + 1
        check(line.startsWith(r.token + '\0') && line.length <= SPEC + start, 'Wrong token or size')
        const body = line.slice(start)
        const zeros = body.split('\0').length - 1
        check(Buffer.byteLength(body) + zeros * (start - 2) <= SPEC, 'Expansion limit')
        const raw = Buffer.from(body.replaceAll('\0', r.token))
        document(raw, r)
        docs.set(key(r), raw)
      }
    } catch (err) {
      if (!repair) throw err
      console.warn('Rebuilding damaged shard', file(i), err.message)
      for (const r of group) docs.delete(key(r))
    }
  }
  return {
    latest,
    docs,
    index,
    root,
    routeFile,
    damaged: docs.size !== m.documents,
    available: new Set(ordered.map((r) => r.model)),
  }
}

function pack(dir, index, rows, latest, docs) {
  const put = (name, raw) => {
    const bytes = name.endsWith('.br') ? brotliCompressSync(raw) : raw
    writeFileSync(join(dir, name), bytes)
    return { bytes: bytes.length, sha256: sha(bytes), unpacked: raw.length }
  }
  const ordered = []
  for (const r of latest.values()) {
    const raw = docs.get(key(r))
    if (raw) ordered.push({ r, body: Buffer.from(raw.toString().replaceAll(r.token, '\0')) })
  }
  ordered.sort((a, b) => a.body.compare(b.body) || (a.r.model < b.r.model ? -1 : 1))
  const table = ordered.map(({ r }) => r)
  const shards = []
  for (let i = 0; i < ordered.length; i += WIDTH) {
    const lines = ordered.slice(i, i + WIDTH).map(({ r, body }) => r.token + '\0' + body)
    const raw = Buffer.from(lines.join('\n'))
    check(raw.length <= SHARD, 'Shard limit')
    shards.push(put(file(shards.length), raw))
  }
  const manifest = {
    documents: ordered.length,
    format: 2,
    index: put('index.br', index),
    routes: put('routes.json', encodeRoutes(table)),
    lookup: lookupDigest(table, rows),
    rows,
    shards,
    source: sha(index),
    width: WIDTH,
  }
  const json = JSON.stringify(manifest) + '\n'
  writeFileSync(join(dir, 'manifest.json'), json)
  writeFileSync(join(dir, 'manifest.sha256'), sha(json) + '\n')
}

export function verify(dir, repair = false) {
  const root = read(join(dir, 'manifest.sha256'), 65).toString().trim()
  check(/^[a-f\d]{64}$/.test(root), 'Invalid manifest digest')
  return unpack(dir, root, repair)
}

export function plainPath(cache, r) {
  return join(cache, sha(key(r)) + '.json')
}

function cached(path, r) {
  if (!existsSync(path)) return
  try {
    const digest = read(path + '.sha256', 65)
      .toString()
      .trim()
    check(/^[a-f\d]{64}$/.test(digest), 'Invalid document digest')
    const raw = read(path, SPEC, digest)
    document(raw, r)
    return raw
  } catch (err) {
    console.warn('Ignoring damaged plain file', path, err.message)
  }
}

export async function update({ dir, cache, index, refresh = [], skip = [] }, download = downloader()) {
  const backup = dir + '.previous'
  if (existsSync(backup) && !existsSync(dir)) renameSync(backup, dir)
  check(!existsSync(backup), 'Inspect interrupted update at ' + backup)
  const old = existsSync(dir) ? verify(dir, true) : null
  const bytes = index !== undefined ? read(index, INDEX) : await download('instances?status=released', INDEX)
  const { latest, rows } = selection(bytes)
  for (const r of old?.latest.values() ?? []) {
    const next = latest.get(r.model)
    const stale = next?.type === r.type && r.ts != null && (next.ts == null || next.ts < r.ts)
    check(next && next.version >= r.version && !stale, 'Removed or downgraded release: ' + r.model)
  }
  for (const model of [...refresh, ...skip]) check(latest.has(model), 'Unknown model: ' + model)
  const docs = new Map()
  for (const r of latest.values()) {
    const id = key(r),
      path = plainPath(cache, r)
    let raw = old?.docs.get(id)
    if (skip.includes(r.model)) {
      const previous = old?.latest.get(r.model)
      check(
        !old?.available.has(r.model) && (!previous || key(previous) === id) && !refresh.includes(r.model),
        'Cannot skip an existing, changed or refreshed release ' + r.model
      )
      continue
    }
    if (!raw && !refresh.includes(r.model)) raw = cached(path, r)
    if (!raw || refresh.includes(r.model)) {
      check(index === undefined, 'Offline cache miss: ' + r.model)
      console.log('Downloading', r.model, r.type)
      raw = await download('instance?type=' + encodeURIComponent(r.type), SPEC)
      document(raw, r)
      mkdirSync(cache, { recursive: true })
      replace(path, raw)
      replace(path + '.sha256', sha(raw) + '\n')
    }
    docs.set(id, raw)
  }
  const matches = (bundle) =>
    !bundle.damaged &&
    bytes.equals(bundle.index) &&
    docs.size === bundle.docs.size &&
    [...docs].every(([k, v]) => v.equals(bundle.docs.get(k)))
  if (old?.routeFile === 'routes.json' && matches(old)) return old

  // Only rotate a dedicated output directory. Leave the last good tree recoverable
  // if killed between renames. A subsequent update restores it before doing work.
  const stage = mkdtempSync(dir + '.new-')
  try {
    pack(stage, bytes, rows, latest, docs)
    const next = verify(stage)
    check(matches(next), 'Round-trip failed')
    if (old) {
      // Recheck after downloads. The hand-written guide stays outside the manifest.
      checkFiles(dir, Math.ceil(old.available.size / WIDTH), old.routeFile)
      const guide = join(dir, 'README.md')
      if (existsSync(guide)) copyFileSync(guide, join(stage, 'README.md'))
      renameSync(dir, backup)
    }
    try {
      renameSync(stage, dir)
    } catch (err) {
      if (old) renameSync(backup, dir)
      throw err
    }
    if (old) rmSync(backup, { recursive: true })
    return next
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      index: { type: 'string' },
      cache: { type: 'string' },
      skip: { type: 'string', multiple: true },
      refresh: { type: 'string', multiple: true },
    },
  })
  const [cmd] = positionals
  check(positionals.length === 1 && ['verify', 'update'].includes(cmd), 'Use verify or update')
  const dir = resolve(import.meta.dirname, '../specs/miot')
  const cache = values.cache ?? resolve(import.meta.dirname, '../../mi-home-spec-cache')
  check(
    cmd !== 'verify' || Object.keys(values).every((k) => k === 'skip'),
    'verify accepts only --skip MODEL'
  )
  const result = cmd === 'verify' ? verify(dir) : await update({ ...values, dir, cache })
  const missing = [...result.latest.values()].filter((r) => !result.docs.has(key(r))).map((r) => r.model)
  console.log('SHA-256', result.root, 'documents', result.docs.size, 'unavailable', missing)
  check(
    missing.every((m) => values.skip?.includes(m)),
    'Incomplete catalog. Acknowledge each gap with --skip MODEL'
  )
}
