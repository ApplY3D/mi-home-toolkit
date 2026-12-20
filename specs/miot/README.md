# Look up a MIoT device specification

Search [routes.json](routes.json) for a model. Each line tells you which
version is bundled, which file to open and which line to read after
decompression. Count from **line 1**.

```json
{
  "lfsmt.plug.ls002": {"version": 1, "shard": "17.br", "line": 236},
  "lfsmt.plug.ls060": {"version": 1, "shard": "17.br", "line": 237}
}
```

For example, the [public definition for the first outlet](https://miot-spec.org/miot-spec-v2/instance?type=urn%3Amiot-spec-v2%3Adevice%3Aoutlet%3A0000A002%3Alfsmt-ls002%3A1)
says service 2, property 1 is a Boolean switch. The device supplies its
current on/off value.

## Read the outlet definition offline

Run this in a POSIX shell from the repository root with Node.js 22 or 24.
It reads data files with Node built-ins. It needs no package install,
project code or network access.

```sh
node --input-type=module - <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { brotliDecompressSync } from 'node:zlib'
const read = name => readFileSync('specs/miot/' + name)
const unpack = name => brotliDecompressSync(read(name), { maxOutputLength: 10 << 20 }).toString()
const model = 'lfsmt.plug.ls002'
const { version, shard, line } = JSON.parse(read('routes.json'))[model]
assert.match(shard, /^\d\d\.br$/)
assert(Number.isInteger(line) && line >= 1 && line <= 512)
const rows = JSON.parse(unpack('index.br')).instances
const matches = rows.filter(r => r.model === model && r.version === version)
assert.equal(matches.length, 1)
const urn = matches[0].type
const [token, ...parts] = unpack(shard).split('\n')[line - 1].split('\0')
assert.equal(token, urn.split(':')[5])
const spec = JSON.parse(parts.join(token))
assert.equal(spec.type, urn)
console.log(JSON.stringify(spec, null, 2))
if (process.argv[2]) assert.deepEqual(spec, JSON.parse(readFileSync(process.argv[2])))
JS
```

**Optional live comparison** (not tested online). Save the linked public
response as `outlet.json` in the repository root. Rerun the snippet with
`node --input-type=module - outlet.json <<'JS'` as its first line. The final
assertion ignores whitespace and object key order. If it fails, compare the
fields and check the release timestamp. The public definition can change
even when the type stays the same.

## What's bundled?

- `index.br` is the Brotli-compressed [released index](https://miot-spec.org/miot-spec-v2/instances?status=released)
  from December 20, 2026. The app checks the exact model and full type
  (URN) from the signed device list. A conflicting registry entry can veto
  the match.
- `routes.json` covers 15,312 latest definitions. Of 16,660 index rows,
  1,347 older versions and the malformed response for `chuangmi.gateway.ipc011`
  v1 have no stored definition. A missing model or different version requires
  online lookup. The [Rust parser](../../src-tauri/miio/src/miot/spec.rs)
  rejects 17 stored definitions.
- `00.br` through `29.br` contain Brotli-compressed UTF-8 lines separated by LF.
  Each line begins with the sixth colon-separated URN field and a NUL byte.
  Replace every remaining NUL with that field to recover the original JSON.
  Desktop embeds the shards. The browser loads individual shards on demand.
- [manifest.json](manifest.json) lists sizes and SHA-256 digests. `source`
  hashes the decompressed index. `lookup` hashes the compact table that Cargo
  builds from the index and routes. `manifest.sha256` hashes the manifest.
  These checks detect mismatches. Anyone replacing the data could also replace
  the hashes. They cannot establish origin, safety or freshness.

## Verify or rebuild

After reviewing the [updater](../../scripts/miot-specs.mjs), run the first
command from the repository root to verify all files offline. The **optional
second command contacts miot-spec.org** and updates the catalog.

```sh
node scripts/miot-specs.mjs verify --skip chuangmi.gateway.ipc011
node scripts/miot-specs.mjs update --skip chuangmi.gateway.ipc011
```

The updater sorts substituted JSON bytes, breaking ties by model, then packs
512 definitions per full shard. To rebuild offline in a disposable copy, use
[the saved index and cached originals](#refresh-public-miot-specifications)
with `update --index FILE --cache DIR` and the same skip flag. Compare the
payloads and manifest using the same Node and Brotli versions. This guide
stays outside the manifest and the app.

## Refresh public MIoT specifications

Use the [project's Node.js version](../../package.json). Run one updater
at a time. The update command above fetches the released index once.
It reuses verified shard entries or plain JSON with SHA-256 sidecars in
`../mi-home-spec-cache` (override with `--cache DIR`). Use `--index FILE`
with a saved plain registry to stay offline. A cache miss then fails.

The registry identifies a release by model, version, full type and
timestamp. It supplies no body checksum. Use `--refresh MODEL` to check a
body again when the metadata is unchanged. Omit `--skip` to retry the
malformed response on update or require full coverage on verification.
The updater refuses to skip a changed or previously available release.

Requests run serially at least three seconds apart with a 30-second
timeout and up to two retries for transient failures. A long Retry-After
stops the update. The updater checks sizes, hashes, single-line UTF-8 JSON,
device identity and service structure before swapping directories.
The app's parser still decides which definitions are usable.

After an interruption between renames, the next update restores
`specs/miot.previous`. Restore damaged manifest, index or routing files
from Git before retrying. Review the diff and commit only the compressed
files and metadata here. Keep the plain cache outside the repository.
The updater preserves this guide and can reuse format 1 catalog bodies.
See [catalog limits](../../docs/limits.md#catalog) for runtime checks.
