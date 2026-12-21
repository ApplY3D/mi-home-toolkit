// A .br response can be transparently decoded by the development server.
// The WASM reader verifies the compressed bytes before unpacking them.
import { copyFile, mkdir, readdir, readFile, unlink } from 'node:fs/promises'

const source = new URL('../specs/miot/', import.meta.url)
const output = new URL('../wasm-adapter/pkg/miot/', import.meta.url)
const { shards } = JSON.parse(await readFile(new URL('manifest.json', source), 'utf8'))
await mkdir(output, { recursive: true })
for (const number of shards.keys()) {
  const name = String(number).padStart(2, '0')
  await copyFile(new URL(name + '.br', source), new URL(name + '.bin', output))
}
// Incremental builds can leave old assets matching the Angular copy glob.
for (const entry of await readdir(output, { withFileTypes: true })) {
  const match = /^(\d{2})\.bin$/.exec(entry.name)
  if (entry.isFile() && match && Number(match[1]) >= shards.length)
    await unlink(new URL(entry.name, output))
}
