import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { IDBFactory } from 'fake-indexeddb'
import init, { Browser } from '../pkg/wasm_adapter.js'
import { direct, inventory, lamp, response, sign, token } from './fixtures.mjs'

await init({
  module_or_path: await readFile(new URL('../pkg/wasm_adapter_bg.wasm', import.meta.url)),
})

const model = 'feibit.plug.tskt106w'
const specType = 'urn:miot-spec-v2:device:outlet:0000A002:feibit-tskt106w:1'
const target = { did: 'd1', model, specType }
const item = { did: 'd1', siid: 2, piid: 1, code: 0 }
const release = { model, type: specType, version: 1, ts: 1557282027 }
const unavailable = () => response('', [], { 'x-uproxy-status': '503' })

async function open(t, check, asset = bytes => bytes) {
  const browser = new Browser()
  t.after(() => browser.free())
  const call = (command, args) => browser.invoke({ command, ...args })
  const auth = [sign(), direct(), token(), inventory({ ...lamp, model, spec_type: specType })]
  const calls = []
  let power = true
  globalThis.document = { baseURI: 'https://app.invalid/' }
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const { origin, pathname } = new URL(input)
    if (origin === 'https://app.invalid') {
      calls.push([pathname, options.credentials, options.mode, options.redirect])
      const file = new URL('../../dist/mi-home-toolkit-web/browser' + pathname, import.meta.url)
      return new Response(asset(await readFile(file)))
    }
    assert.equal(origin, 'http://localhost:1304')
    if (auth.length) return auth.shift()
    calls.push(pathname)
    switch (pathname) {
      case '/miot-spec-v2/instances': return check()
      case '/miot-spec-v2/instance': return unavailable()
      case '/app/miotspec/prop/get': return response({ code: 0, result: [{ ...item, value: power }] })
      case '/app/miotspec/prop/set':
        power = false
        return response({ code: 0, result: [item] })
      default: assert.fail('Unexpected request')
    }
  })
  await call('frontend_ready')
  const { id: sessionId } = await call('login', {
    email: 'example@example.invalid', password: 'dummy', country: 'us',
    attempt: { frontend: 1, sequence: 1 },
  })
  await call('get_devices', { sessionId })
  return {
    calls,
    prepare: () => call('prepare_catalog'),
    read: async () => (await call('get_readings', { sessionId, target, refreshSpec: false })).result.Ok,
    write: async ticket => (await call('set_property', {
      sessionId, change: { target, siid: 2, piid: 1, value: false, ticket },
    })).result.Ok,
  }
}

function ticket(view) {
  assert.equal(view.kind, 'Available')
  const row = view.services[0].properties[0]
  assert.equal(row.state.value, true)
  assert.ok(row.control.ticket)
  return row.control.ticket
}

test('one packaged read enables controls before registry completion and after restart', { timeout: 5000 }, async t => {
  globalThis.indexedDB = new IDBFactory()
  for (const launch of ['empty', 'restart']) {
    const pending = Promise.withResolvers()
    const app = await open(t, () => pending.promise)
    const prepare = app.prepare()
    const grant = ticket(await app.read())
    const [asset] = app.calls.filter(Array.isArray)
    assert.match(asset[0], /^\/assets\/miot\/\d\d\.bin$/)
    assert.deepEqual(asset.slice(1), ['omit', 'same-origin', 'error'])
    assert.deepEqual(app.calls.filter(call => call !== '/miot-spec-v2/instances'),
      [asset, '/app/miotspec/prop/get'])
    assert.equal(app.calls.length, launch === 'empty' ? 3 : 2)
    pending.resolve(response({ instances: [release] }))
    await prepare
    assert.equal((await app.write(grant)).kind, 'Acknowledged')
    assert.equal((await app.write(grant)).kind, 'Stale')
    assert.equal(app.calls.filter(call => call === '/app/miotspec/prop/set').length, 1)
  }
})

test('a passive outage keeps the grant but a conflicting release retires it across restart', async t => {
  for (const conflict of [false, true]) {
    globalThis.indexedDB = new IDBFactory()
    const pending = Promise.withResolvers()
    const app = await open(t, () => pending.promise)
    const prepare = app.prepare()
    const grant = ticket(await app.read())
    pending.resolve(conflict ? response({ instances: [{ ...release, ts: release.ts + 1 }] }) : unavailable())
    await prepare
    assert.equal((await app.write(grant)).kind, conflict ? 'Stale' : 'Acknowledged')
    const next = await open(t, unavailable)
    const view = await next.read()
    if (conflict) {
      assert.equal(view.kind, 'SpecUnavailable')
      assert.deepEqual(next.calls, ['/miot-spec-v2/instances'])
    } else {
      ticket(view)
      assert.equal(next.calls.length, 2)
    }
  }
})

test('corrupt, truncated or oversized assets require a verified online definition', async t => {
  for (const mutate of [bytes => bytes.fill(0), bytes => bytes.subarray(1), () => new Uint8Array(524289)]) {
    globalThis.indexedDB = new IDBFactory()
    const app = await open(t, () => response({ instances: [release] }), mutate)
    assert.equal((await app.read()).kind, 'SpecUnavailable')
    assert.ok(Array.isArray(app.calls[0]))
    assert.deepEqual(app.calls.slice(1), ['/miot-spec-v2/instances', '/miot-spec-v2/instance'])
  }
})
