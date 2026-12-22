import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import init, { Browser } from '../pkg/wasm_adapter.js'
import { direct, image, inventory, key, lamp, response, sign, sts, token } from './fixtures.mjs'

// Run the exact web target used by Angular, without a server or a network fallback.
globalThis.fetch = () => assert.fail('No fetch fixture installed')
await init({
  module_or_path: await readFile(new URL('../pkg/wasm_adapter_bg.wasm', import.meta.url)),
})

const account = 'https://account.xiaomi.com'
const credentials = { email: 'sample+1@example.invalid', password: 'dummy', country: 'us' }
const attempt = (sequence = 1) => ({ frontend: 1, sequence })
const submit = (code) => ({ kind: 'Submit', code })

function redirect(location, cookies, headers) {
  return response('', cookies, {
    'x-uproxy-status': '302',
    'x-uproxy-redirect-location': location,
    ...headers,
  })
}

const expired = () =>
  response({ code: 0, message: 'SERVICETOKEN_EXPIRED' }, [], { 'x-uproxy-status': '426' })

// Device commands share the desktop reply shape, including interrupted RPCs.
const deviceCommands = new Set([
  'get_devices', 'get_device', 'get_readings', 'read_lan_control',
  'call_device', 'invoke_action', 'set_property', 'set_light',
])
async function dispatch(browser, request, notify) {
  const reply = await browser.invoke(request, notify)
  if (!deviceCommands.has(request.command)) return reply
  assert.equal(reply.session.id, request.sessionId)
  assert.ok(Number.isSafeInteger(reply.session.revision))
  if ('Err' in reply.result) throw reply.result.Err
  if (request.command === 'get_devices') return reply.inventory.devices
  if (request.command === 'get_device') return reply.inventory.devices.filter(d => d.did === request.did)
  return reply.result.Ok
}

function draft({ did, model, spec_type: specType, rowRef }, revision = 0) {
  return { target: { did, model, specType }, rowRef, revision }
}

async function fixture(t, ...steps) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const step = steps[calls.length]
    const headers = init.headers
    calls.push({
      url,
      method: init.method,
      body: init.body,
      target: headers.get('x-uproxy-target'),
      overrides: JSON.parse(headers.get('x-uproxy-headers')),
      fields: new URLSearchParams(init.body),
      init,
    })
    if (!step) throw new Error('Unexpected request')
    return typeof step === 'function' ? step(init) : step
  })
  const browser = new Browser()
  const invoke = (command, args, notify) => dispatch(browser, { command, ...args }, notify)
  t.after(() => {
    browser.free()
    // A failed assertion inside fetch would be sanitized by the adapter.
    assert.equal(calls.length, steps.length, 'missing or repeated exchange')
    for (const { url, overrides, init } of calls) {
      assert.equal(new URL(url).origin, 'http://localhost:1304')
      assert.equal(init.redirect, 'error')
      assert.equal(init.cache, 'no-store')
      assert.equal(init.credentials, 'omit')
      assert.equal(init.headers.get('x-uproxy-redirects'), 'manual')
      assert.equal(init.headers.get('x-uproxy-headers-mode'), 'exact')
      assert.ok(init.headers.get('x-uproxy-expose-headers').split(',').includes('extension-pragma'))
      assert.equal(init.headers.has('cookie'), false)
      if (init.headers.get('x-uproxy-target') === 'https://miot-spec.org') {
        assert.deepEqual(overrides, {})
        assert.equal(init.method, 'GET')
        assert.equal(init.body, undefined)
      } else {
        assert.match(overrides['User-Agent'], /APP\/xiaomi.smarthome/)
      }
    }
  })
  assert.deepEqual(await invoke('frontend_ready'), {
    frontend: 1,
    session: null,
    accounts: [],
    restore: null,
    warning: false,
  })

  function login(sequence = 1, overrides = {}) {
    const id = attempt(sequence)
    let next = Promise.withResolvers()
    const result = invoke('login', { ...credentials, ...overrides, attempt: id }, (prompt) =>
      next.resolve(prompt)
    )
    return {
      result,
      async prompt() {
        const value = await Promise.race([
          next.promise,
          result.then(() => assert.fail('expected a prompt')),
        ])
        next = Promise.withResolvers()
        assert.deepEqual(value.attempt, id)
        return value
      },
      answer: (promptId, answer) => invoke('answer_challenge', { attempt: id, promptId, answer }),
      cancel: (promptId) => invoke('cancel_login', { attempt: id, promptId }),
    }
  }
  return { calls, invoke, login, browser }
}

async function rejects(promise, kind) {
  await assert.rejects(promise, (error) => {
    assert.deepEqual(error, { kind })
    return true
  })
}

test('direct login, scoped cookies, signed inventory, individual refresh and RPC', async (t) => {
  const bulb = {
    did: 'bulb-1',
    name: 'Bulb',
    model: 'yeelink.light.test',
    isOnline: true,
    adminFlag: 1,
    bssid: '',
    desc: '',
    extra: { fw_version: '1.2.3', nested: 'private-extra' },
    family_id: 0,
    latitude: '12.3456',
    longitude: '78.9012',
    localip: '192.0.2.9',
    mac: '',
    p2p_id: 'private-p2p',
    parent_id: '',
    parent_model: '',
    pd_id: 0,
    permitLevel: 0,
    pid: '0',
    reset_flag: 0,
    rssi: 0,
    shareFlag: 0,
    show_mode: 0,
    ssid: '',
    token: 'fake',
    uid: 42,
  }
  const { calls, invoke, login } = await fixture(
    t,
    response({ _sign: 'a +&b' }, [
      'keep=one; Path=/pass; Expires=Wed, 21 Oct 2099 07:28:00 GMT',
      'parent=two; Domain=.xiaomi.com; Secure; Path=/',
      'wrong=path; Path=/pas',
      'wrong=domain; Domain=mi.com; Path=/',
      'wrong=suffix; Domain=com; Path=/',
      'old=one; Path=/',
      'old=gone; Path=/; Max-Age=0',
      'past=two; Path=/',
      'past=gone; Path=/; Expires=Wed, 21 Oct 2015 07:28:00 GMT',
    ]),
    direct(),
    token(),
    inventory(bulb),
    inventory(bulb),
    response({ result: ['1'] }),
    response({ result: { status: 'ok' } })
  )
  assert.ok((await invoke('get_countries')).some(([id]) => id === 'us'))
  const session = await login(1, { remember: true }).result
  assert.deepEqual(session, {
    id: 1,
    revision: 0,
    country: 'us',
    account: null,
    profile: null,
    warning: false,
  })
  const [first, auth, exchange] = calls
  assert.equal(
    first.url,
    'http://localhost:1304/pass/serviceLogin?sid=xiaomiio&_json=true&_locale=en_US'
  )
  assert.equal(first.method, 'GET')
  assert.equal(first.body, undefined)
  assert.equal(first.target, account)
  assert.ok(first.overrides.Cookie.includes('userId=' + credentials.email))
  assert.equal(auth.url, 'http://localhost:1304/pass/serviceLoginAuth2')
  assert.equal(auth.method, 'POST')
  assert.equal(auth.target, account)
  assert.equal(auth.overrides['content-type'], 'application/x-www-form-urlencoded')
  assert.match(auth.body, /_sign=a\+%2B%26b&user=sample%2B1%40example.invalid/)
  assert.match(auth.fields.get('hash'), /^[A-F0-9]{32}$/)
  assert.match(auth.overrides.Cookie, /keep=one/)
  assert.match(auth.overrides.Cookie, /parent=two/)
  assert.doesNotMatch(auth.overrides.Cookie, /wrong=|old=|past=/)
  assert.equal(exchange.target, 'https://sts.api.io.mi.com')
  assert.equal(exchange.url, 'http://localhost:1304/sts?userId=42&ticket=a%2Bb')
  assert.equal(exchange.overrides.Cookie, undefined)

  const [{rowRef, ...row}] = await invoke('get_devices', { sessionId: 1 })
  const { bssid, ssid, rssi, latitude, longitude, p2p_id, ...expected } = bulb
  expected.extra = { fw_version: '1.2.3' }
  expected.lanControl = true
  assert.deepEqual(row, expected)
  const [current] = await invoke('get_device', {sessionId: session.id, did: bulb.did})
  assert.notEqual(current.rowRef, rowRef)
  const args = { sessionId: session.id, raw: draft(current) }
  await rejects(invoke('call_device', { ...args, raw: { ...args.raw, rowRef }, method: 'get_prop' }), 'RawUnavailable')
  assert.deepEqual(
    await invoke('call_device', { ...args, method: 'get_prop', params: '["lan_ctrl"]' }),
    ['1']
  )
  assert.deepEqual(
    await invoke('call_device', { ...args, method: 'set_ps', params: '["cfg_lan_ctrl","0"]' }),
    { status: 'ok' }
  )
  for (const call of calls.slice(3)) {
    assert.equal(call.target, 'https://us.api.io.mi.com')
    assert.equal(call.method, 'POST')
    assert.equal(call.overrides['content-type'], 'application/x-www-form-urlencoded')
    assert.match(call.overrides.Cookie, /serviceToken=sample-token/)
    assert.match(call.overrides.Cookie, /userId=42/)
    assert.equal(Buffer.from(call.fields.get('_nonce'), 'base64').length, 12)
    assert.equal(Buffer.from(call.fields.get('signature'), 'base64').length, 32)
  }
  assert.equal(calls[3].url, 'http://localhost:1304/app/home/device_list')
  assert.equal(calls[6].url, 'http://localhost:1304/app/home/rpc/bulb-1')
  assert.deepEqual(
    calls.slice(3).map((call) => JSON.parse(call.fields.get('data'))),
    [
      { getVirtualModel: false, getHuamiDevices: 0 },
      { dids: [bulb.did] },
      { method: 'get_prop', params: ['lan_ctrl'] },
      { method: 'set_ps', params: ['cfg_lan_ctrl', '0'] },
    ]
  )
})

test('binary CAPTCHA refresh rotates cookies and rejects stale replies and cancellation', async (t) => {
  const { calls, login } = await fixture(
    t,
    sign(),
    response({ captchaUrl: '/pass/getCode?mode=login' }),
    image('old', 0),
    image('new', 255),
    direct(),
    token()
  )
  const flow = login()
  const first = await flow.prompt()
  assert.deepEqual(first.challenge, { kind: 'Captcha', image: 'data:image/jpeg;base64,/9j/AA==' })
  await flow.answer(first.id, { kind: 'Refresh' })
  const second = await flow.prompt()
  assert.deepEqual(second.challenge, { kind: 'Captcha', image: 'data:image/jpeg;base64,/9j//w==' })
  await rejects(flow.answer(first.id, submit('old')), 'StaleChallenge')
  await rejects(flow.cancel(first.id), 'StaleChallenge')
  const sent = flow.answer(second.id, submit('a +&'))
  await rejects(flow.answer(second.id, submit('duplicate')), 'StaleChallenge')
  await sent
  const session = await flow.result
  assert.equal(calls[4].fields.get('captCode'), 'a +&')
  assert.match(calls[4].overrides.Cookie, /ick=new/)
  assert.doesNotMatch(calls[4].overrides.Cookie, /ick=old/)
  assert.deepEqual(await flow.cancel(), session)
})

function twoFactor() {
  return [
    sign(),
    response({ notificationUrl: '/start?context=x%2By' }),
    redirect('/identity/entry', ['flow=first; Path=/identity'], { location: '/ignored' }),
    response('ok'),
    response({ flag: 4, options: [4, 8] }, ['identity_session=initial; Path=/identity']),
  ]
}

test('manual redirects retain intermediate cookies and extension-pragma across a 2FA retry', async (t) => {
  const { calls, login, invoke } = await fixture(
    t,
    ...twoFactor(),
    response({ code: 0 }),
    response({ code: 70014 }, ['identity_session=rotated; Path=/identity']),
    response({ code: 0, location: '/identity/result/check' }),
    redirect('/pass/serviceLoginAuth2/end?userId=42', ['userId=42; Domain=.xiaomi.com; Path=/']),
    redirect(sts, [], { 'extension-pragma': JSON.stringify({ ssecurity: key }) }),
    redirect('/done', ['serviceToken=middle; Domain=.mi.com; Path=/']),
    response('ok'),
    inventory()
  )
  const flow = login()
  const choose = await flow.prompt()
  assert.deepEqual(choose.challenge, {
    kind: 'ChooseDelivery',
    options: ['Sms', 'Email'],
    default: 'Sms',
  })
  await flow.answer(choose.id, { kind: 'Select', channel: 'Email' })
  const code = await flow.prompt()
  assert.deepEqual(code.challenge, { kind: 'Verification', channel: 'Email', retry: false })
  await flow.answer(code.id, submit('000000'))
  const retry = await flow.prompt()
  assert.deepEqual(retry.challenge, { ...code.challenge, retry: true })
  await flow.answer(retry.id, submit('123456'))
  const session = await flow.result
  assert.deepEqual(await invoke('get_devices', { sessionId: session.id }), [])
  assert.equal(calls[3].url, 'http://localhost:1304/identity/entry')
  assert.match(calls[3].overrides.Cookie, /flow=first/)
  assert.match(calls[4].url, /context=x%2By/)
  assert.match(calls[5].url, /\/identity\/auth\/sendEmailTicket\?_dc=\d+$/)
  assert.equal(calls[5].fields.get('_flag'), '8')
  assert.equal(calls[6].fields.get('ticket'), '000000')
  assert.equal(calls[7].fields.get('ticket'), '123456')
  assert.match(calls[7].overrides.Cookie, /identity_session=rotated/)
  assert.match(calls[9].overrides.Cookie, /userId=42/)
  assert.doesNotMatch(calls[9].overrides.Cookie, /flow=|identity_session=/)
  assert.equal(calls[10].overrides.Cookie, undefined)
  assert.equal(calls[11].overrides.Cookie, 'serviceToken=middle')
  assert.match(calls[12].overrides.Cookie, /serviceToken=middle/)
})

test('cancelling CAPTCHA or verification closes the single-use answer channel', async (t) => {
  const { login } = await fixture(
    t,
    response({ captchaUrl: '/pass/getCode' }),
    image('sample', 0),
    ...twoFactor(),
    response({ code: 0 })
  )
  const captcha = login()
  const imagePrompt = await captcha.prompt()
  await captcha.cancel(imagePrompt.id)
  await rejects(captcha.result, 'Cancelled')

  const verification = login(2)
  const choose = await verification.prompt()
  await rejects(captcha.answer(imagePrompt.id, submit('old')), 'Cancelled')
  await verification.answer(choose.id, { kind: 'Select', channel: 'Sms' })
  const code = await verification.prompt()
  assert.equal(code.challenge.channel, 'Sms')
  await verification.cancel(code.id)
  await rejects(verification.result, 'Cancelled')
  await rejects(verification.answer(code.id, submit('late')), 'Cancelled')
})

test('cancellation and replacement abort in-flight login even if fetch ignores abort', async (t) => {
  const blocked = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { login, calls } = await fixture(
    t,
    ({ signal }) => {
      blocked.resolve(signal)
      return pending.promise
    },
    () => pending.promise,
    sign(),
    direct(),
    token()
  )
  const first = login()
  const signal = await blocked.promise
  await first.cancel()
  await rejects(first.result, 'Cancelled')
  assert.equal(signal.aborted, true)
  const second = login(2)
  const third = login(3)
  await rejects(second.result, 'Cancelled')
  assert.equal(calls[1].init.signal.aborted, true)
  pending.resolve(sign())
  assert.equal((await third.result).id, 1)
})

test('stale results cannot cross regions, account replacement, sign-out or reload', async (t) => {
  const old = Promise.withResolvers()
  const previous = Promise.withResolvers()
  const { calls, invoke, login } = await fixture(
    t,
    sign(),
    direct(),
    token(),
    () => old.promise,
    inventory(lamp),
    () => previous.promise,
    sign(),
    direct(),
    token('next-token'),
    inventory()
  )
  const first = await login().result
  const staleList = invoke('get_devices', { sessionId: first.id })
  const changed = await invoke('set_country', { sessionId: first.id, country: 'de' })
  old.resolve(expired())
  await rejects(staleList, 'StaleSession')
  const raw = draft((await invoke('get_devices',{sessionId: changed.id}))[0])
  await rejects(
    invoke('call_device', { sessionId: first.id, raw, method: 'set_ps' }),
    'StaleSession'
  )
  const staleRpc = invoke('call_device', { sessionId: changed.id, raw, method: 'get_prop' })
  const next = await login(2, { email: 'other@example.invalid', country: 'cn' }).result
  previous.resolve(response({ result: ['old'] }))
  await rejects(staleRpc, 'StaleSession')
  assert.equal(calls[4].target, 'https://de.api.io.mi.com')
  assert.deepEqual(await invoke('get_devices', { sessionId: next.id }), [])
  assert.equal(calls[9].target, 'https://api.io.mi.com')
  assert.match(calls[9].overrides.Cookie, /serviceToken=next-token/)
  await invoke('logout', { attempt: attempt(3) })
  await rejects(invoke('get_devices', { sessionId: next.id }), 'StaleSession')
  assert.equal((await invoke('frontend_ready')).session, null)
  await rejects(login(4).result, 'Cancelled')
})

test('only explicit expiry clears the session and failed writes are never replayed', async (t) => {
  const { login, invoke } = await fixture(
    t,
    sign(),
    direct(),
    token(),
    inventory(lamp),
    response({ error: { code: -32601, message: 'dummy-secret' } }),
    response({ code: -9999 }),
    response({ error: { code: -5001, message: 'private' } }),
    response({ error: { code: '-32601' } }),
    new Response('{"result":"dummy-secret"}', {
      status: 503,
      headers: { 'x-uproxy-status': 'invalid' },
    }),
    () => {
      throw new Error('dummy-secret')
    },
    expired()
  )
  const { id: sessionId } = await login().result
  const raw = draft((await invoke('get_devices', { sessionId }))[0])
  const write = (params) => invoke('call_device', { sessionId, raw, method: 'write', params })
  await rejects(write('{'), 'InvalidParams')
  await rejects(invoke('call_device', { sessionId, raw, method: '  ' }), 'InvalidParams')
  await rejects(invoke('call_device', { sessionId, raw, method: 'write', commandId: '' }), 'InvalidParams')
  for (const [code, rejected] of [[-32601, true], [-9999, false], [-5001, false]]) {
    await assert.rejects(write(), (error) => {
      assert.deepEqual(error, { kind: 'RawCloudError', code, rejected })
      return true
    })
  }
  await rejects(write(), 'RequestFailed')
  await rejects(write(), 'RequestFailed')
  await rejects(write(), 'RequestFailed')
  await rejects(write(), 'SessionExpired')
  await rejects(write(), 'StaleSession')
})

test('malformed cookies, remote errors and cross-origin redirects fail closed', async (t) => {
  const { login } = await fixture(
    t,
    new Response('dummy-secret', { headers: { 'x-uproxy-set-cookies': 'raw-secret' } }),
    sign(),
    response({ code: 70022, description: 'dummy-secret' }),
    sign(),
    direct(),
    redirect('https://other.invalid/secret')
  )
  await rejects(login().result, 'LoginFailed')
  await rejects(login(2).result, 'RateLimited')
  await rejects(login(3).result, 'LoginFailed')
})

test('a failed switch keeps the active account and sign-out cancels a pending switch', async (t) => {
  const reading = Promise.withResolvers()
  const body = Promise.withResolvers()
  const { calls, invoke, login } = await fixture(
    t,
    sign(),
    direct(),
    token(),
    sign(),
    response({ code: 70002 }),
    inventory(),
    () => ({
      arrayBuffer() {
        reading.resolve()
        return body.promise
      },
    })
  )
  const { id: sessionId } = await login().result
  await rejects(login(2).result, 'InvalidCredentials')
  await rejects(invoke('set_country', { sessionId, country: 'invalid' }), 'InvalidCountry')
  assert.deepEqual(await invoke('get_devices', { sessionId }), [])
  const pending = login(3)
  await reading.promise
  await invoke('logout', { attempt: attempt(4) })
  await rejects(pending.result, 'Cancelled')
  assert.equal(calls.at(-1).init.signal.aborted, true)
  body.resolve(new ArrayBuffer(0))
  await rejects(invoke('get_devices', { sessionId }), 'StaleSession')
})

test('an unanswered challenge times out and cannot be revived', async (t) => {
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) =>
    schedule(fn, delay === 180000 ? 1 : delay, ...args)
  )
  const { login } = await fixture(t, ...twoFactor())
  const flow = login()
  const choose = await flow.prompt()
  await rejects(flow.result, 'TimedOut')
  await rejects(flow.answer(choose.id, { kind: 'Select', channel: 'Sms' }), 'Cancelled')
})

function renewable() {
  return response({ code: 0, userId: 42, ssecurity: key, location: sts }, [
    'passToken=demo-pass; Path=/pass; Secure; HttpOnly',
  ])
}

function renewed() {
  return response({
    code: 0,
    userId: '42',
    ssecurity: 'bmV3LWtleQ==',
    location: sts,
    passToken: 'rotated',
  })
}

test('one renewal handles concurrent expiry and a late write without sending it again', async (t) => {
  const late = Promise.withResolvers()
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { calls, invoke, login } = await fixture(
    t,
    sign(),
    renewable(),
    token(),
    inventory(lamp),
    () => late.promise,
    expired(),
    expired(),
    () => {
      started.resolve()
      return release.promise
    },
    redirect('/done', ['passToken=wrong-origin; Path=/']),
    token('fresh'),
    inventory(),
    inventory(),
    expired()
  )
  const session = await login().result
  const raw = draft((await invoke('get_devices', { sessionId: session.id }))[0])
  const args = { sessionId: session.id }
  const write = invoke('call_device', { ...args, raw, method: 'set_ps' })
  const list = invoke('get_devices', args)
  const one = invoke('get_device', { ...args, did: '1' })
  await started.promise
  release.resolve(renewed())
  assert.deepEqual(await list, [])
  assert.deepEqual(await one, [])
  late.resolve(expired())
  await rejects(write, 'CommandInterrupted')
  assert.deepEqual(await invoke('get_devices', args), [])
  await rejects(invoke('get_devices', args), 'SessionExpired')
  const get = calls[7]
  assert.equal(get.method, 'GET')
  assert.equal(get.target, account)
  assert.equal(get.url, 'http://localhost:1304/pass/serviceLogin?sid=xiaomiio&_json=true')
  assert.equal(get.body, undefined)
  const device = calls[0].overrides.Cookie.match(/deviceId=([^;]+)/)[1]
  assert.equal(get.overrides.Cookie, 'deviceId=' + device + '; userId=42; passToken=demo-pass')
  assert.equal(calls.filter((c) => c.url.includes('/rpc/')).length, 1)
  for (const call of calls) {
    assert.equal(call.overrides['User-Agent'], get.overrides['User-Agent'])
    assert.doesNotMatch(call.url, /passToken|demo-pass|rotated/)
    if (call !== get) assert.doesNotMatch(JSON.stringify(call.overrides), /passToken/)
  }
  for (const call of calls.slice(10)) {
    assert.equal(call.target, 'https://us.api.io.mi.com')
    assert.match(call.overrides.Cookie, /serviceToken=fresh;/)
  }
  assert.deepEqual(session, {
    id: 1,
    revision: 0,
    country: 'us',
    account: null,
    profile: null,
    warning: false,
  })
})

test('RPC expiry can lead renewal but never reports success or sends a second RPC', async (t) => {
  const { calls, invoke, login } = await fixture(
    t,
    sign(),
    renewable(),
    token(),
    inventory(lamp),
    expired(),
    renewed(),
    token('new'),
    inventory(),
    inventory()
  )
  const { id: sessionId } = await login().result
  const raw = draft((await invoke('get_devices', { sessionId }))[0])
  await rejects(
    invoke('call_device', { sessionId, raw, method: 'write' }),
    'CommandInterrupted'
  )
  assert.deepEqual(await invoke('get_devices', { sessionId }), [])
  assert.equal(calls.filter((c) => c.url.includes('/rpc/')).length, 1)
  assert.match(calls.at(-1).overrides.Cookie, /serviceToken=new;/)
})

test('ordinary errors never renew and a network failure during renewal imposes a cooldown', async (t) => {
  const { calls, invoke, login } = await fixture(
    t,
    sign(),
    renewable(),
    token(),
    response({ message: 'INVALID_SIGNATURE' }),
    response({ message: 'other' }, [], { 'x-uproxy-status': '426' }),
    expired(),
    () => {
      throw new Error('SENTINEL')
    },
    expired()
  )
  const { id: sessionId } = await login().result
  for (let i = 0; i < 4; i++) {
    await rejects(invoke('get_devices', { sessionId }), 'RequestFailed')
  }
  assert.equal(calls.filter((c) => c.overrides.Cookie?.includes('passToken=')).length, 1)
})

test('an STS outage cools down renewal without rotating credentials or replaying a write', async (t) => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const { login, invoke, calls } = await fixture(
    t,
    sign(),
    renewable(),
    token(),
    inventory(lamp),
    expired(),
    renewed(),
    response('Forbidden', [], { 'x-uproxy-status': '403' }),
    expired(),
    expired(),
    renewed(),
    token('fresh'),
    inventory()
  )
  const { id: sessionId } = await login().result
  const raw = draft((await invoke('get_devices', { sessionId }))[0])
  await rejects(invoke('call_device', { sessionId, raw, method: 'write' }), 'RequestFailed')
  now += 29000
  await rejects(invoke('get_devices', { sessionId }), 'RequestFailed')
  assert.equal(calls.length, 8)
  now += 2000
  assert.deepEqual(await invoke('get_devices', { sessionId }), [])
  assert.equal(calls.filter((c) => c.url.includes('/rpc/')).length, 1)
  for (const i of [5, 9]) {
    assert.match(calls[i - 1].overrides.Cookie, /serviceToken=sample-token;/)
    assert.match(calls[i].overrides.Cookie, /passToken=demo-pass/)
    assert.equal(calls[i + 1].target, new URL(sts).origin)
  }
  assert.match(calls.at(-1).overrides.Cookie, /serviceToken=fresh;/)
})

test('a verification challenge stops renewal and clears the in-memory session', async (t) => {
  const { login, invoke } = await fixture(
    t,
    sign(),
    renewable(),
    token(),
    expired(),
    response({ notificationUrl: '/identity/start?context=SENTINEL' })
  )
  const { id: sessionId } = await login().result
  await rejects(invoke('get_devices', { sessionId }), 'SessionExpired')
  await rejects(invoke('get_devices', { sessionId }), 'StaleSession')
})

for (const action of ['logout', 'set_country', 'frontend_ready']) {
  test(action + ' interrupts verification before it can publish a renewed session', async (t) => {
    const started = Promise.withResolvers()
    const blocked = Promise.withResolvers()
    const { login, invoke } = await fixture(
      t,
      sign(),
      renewable(),
      token(),
      expired(),
      renewed(),
      token('new'),
      ({ signal }) => {
        started.resolve(signal)
        return blocked.promise
      }
    )
    const { id: sessionId } = await login().result
    const read = invoke('get_devices', { sessionId })
    const signal = await started.promise
    await invoke(action, { sessionId, country: 'cn', attempt: attempt(2) })
    await rejects(read, 'StaleSession')
    assert.equal(signal.aborted, true)
    blocked.resolve(inventory())
    await rejects(invoke('get_devices', { sessionId }), 'StaleSession')
  })
}

test('after the cooldown a later renewal uses the rotated in-memory token', async (t) => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const { calls, invoke, login } = await fixture(
    t,
    sign(),
    renewable(),
    token(),
    expired(),
    renewed(),
    token('new'),
    inventory(),
    expired(),
    direct(),
    token('newer'),
    inventory()
  )
  const { id: sessionId } = await login().result
  assert.deepEqual(await invoke('get_devices', { sessionId }), [])
  now += 31000
  assert.deepEqual(await invoke('get_devices', { sessionId }), [])
  assert.match(calls[4].overrides.Cookie, /passToken=demo-pass/)
  assert.match(calls[8].overrides.Cookie, /passToken=rotated/)
  assert.match(calls[10].overrides.Cookie, /serviceToken=newer;/)
})

test('a delayed 502 after a failed account switch is still a request failure', async (t) => {
  const blocked = Promise.withResolvers()
  const { login, invoke } = await fixture(
    t,
    sign(),
    renewable(),
    token(),
    () => blocked.promise,
    sign(),
    response({ code: 70002 }),
    inventory()
  )
  const { id: sessionId } = await login().result
  const read = invoke('get_devices', { sessionId })
  await rejects(login(2).result, 'InvalidCredentials')
  blocked.resolve(new Response('unavailable', { status: 502 }))
  await rejects(read, 'RequestFailed')
  assert.deepEqual(await invoke('get_devices', { sessionId }), [])
})

test('an HTML response is transient and changing region respects the cooldown', async (t) => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const { login, invoke, calls } = await fixture(
    t,
    sign(),
    renewable(),
    token(),
    expired(),
    response('<html>Network login</html>'),
    expired(),
    expired(),
    renewed(),
    token('fresh'),
    inventory()
  )
  const { id } = await login().result
  await rejects(invoke('get_devices', { sessionId: id }), 'RequestFailed')
  const { id: sessionId } = await invoke('set_country', { sessionId: id, country: 'de' })
  await rejects(invoke('get_devices', { sessionId }), 'RequestFailed')
  assert.equal(calls.length, 6)
  now += 31000
  assert.deepEqual(await invoke('get_devices', { sessionId }), [])
  assert.equal(calls.at(-1).target, 'https://de.api.io.mi.com')
})

function ticket(overrides = {}) {
  return response(
    {
      code: 0,
      loginUrl: 'https://ak.account.xiaomi.com/longPolling/login?sid=xiaomiio&ticket=sample',
      lp: 'https://ak.lp.account.xiaomi.com/lp/s?k=poll%2Bkey',
      qr: 'https://example.invalid/unused.svg',
      timeout: 120,
      ...overrides,
    },
    [
      'flow=qr; Domain=.account.xiaomi.com; Path=/lp; Secure',
      'passToken=ignored; Domain=.account.xiaomi.com; Path=/',
    ]
  )
}

function qrLogin(invoke, sequence = 1, notify = () => {}) {
  return invoke('login_qr', { attempt: attempt(sequence), country: 'us' }, notify)
}

test('QR uses a local image, scoped proxy exchanges and one verified inventory before renewal', async (t) => {
  const { calls, invoke } = await fixture(
    t,
    ticket(),
    response({ userId: 42, ssecurity: key, location: sts, passToken: 'qr-pass' }),
    token('qr-service'),
    inventory(),
    expired(),
    renewed(),
    token('rotated'),
    inventory()
  )
  const events = []
  const session = await qrLogin(invoke, 1, (event) => events.push(event))
  assert.deepEqual(session, {
    id: 1,
    revision: 0,
    country: 'us',
    account: null,
    profile: null,
    warning: false,
  })
  assert.deepEqual(events, [{ kind: 'Scan', image: events[0].image }, { kind: 'Verifying' }])
  assert.match(events[0].image, /^data:image\/svg\+xml;base64,/)
  const svg = Buffer.from(events[0].image.split(',')[1], 'base64').toString()
  assert.match(svg, /<path /)
  assert.doesNotMatch(svg, /href|script|sample|poll|xiaomi/)
  assert.equal(calls.length, 4)
  assert.equal(calls[0].target, account)
  assert.equal(new URL(calls[0].url).searchParams.get('sid'), 'xiaomiio')
  assert.match(calls[0].overrides.Cookie, /^deviceId=android_[\da-f-]+$/)
  assert.equal(calls[1].target, 'https://ak.lp.account.xiaomi.com')
  assert.match(calls[1].url, /\/lp\/s\?k=poll%2Bkey&_=\d+$/)
  assert.equal(calls[1].overrides.Cookie, 'flow=qr')
  assert.equal(calls[2].target, 'https://sts.api.io.mi.com')
  assert.equal(calls[2].overrides.Cookie, undefined)
  assert.equal(calls[3].target, 'https://us.api.io.mi.com')
  assert.match(calls[3].overrides.Cookie, /serviceToken=qr-service;/)
  assert.deepEqual(await invoke('get_devices', { sessionId: 1 }), [])
  assert.equal(calls.length, 4)
  assert.deepEqual(await invoke('get_devices', { sessionId: 1 }), [])
  assert.match(calls[5].overrides.Cookie, /userId=42; passToken=qr-pass$/)
  for (const { url } of calls) assert.doesNotMatch(url, /passToken|qr-pass|sample|qr-service/)
  assert.equal((await invoke('frontend_ready')).session, null)
  await rejects(invoke('get_devices', { sessionId: 1 }), 'StaleSession')
})

test('a stalled QR poll reconnects immediately after the browser deadline', async (t) => {
  let now = 1000
  let expireRequest
  const schedule = globalThis.setTimeout
  const waits = []
  t.mock.method(performance, 'now', () => now)
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay === 30000) {
      const timer = schedule(fn, delay, ...args)
      expireRequest = () => {
        clearTimeout(timer)
        now += delay
        fn(...args)
      }
      return timer
    }
    if (delay === 3000) waits.push(delay)
    return schedule(fn, delay === 3000 ? 0 : delay, ...args)
  })

  const reading = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { calls, invoke } = await fixture(
    t,
    ticket({
      loginUrl: 'https://eu.account.xiaomi.com/longPolling/login?sid=xiaomiio&ticket=sample&dc=eu',
      lp: 'https://eu.lp.account.xiaomi.com/lp/s?k=sample',
      timeInterval: null,
    }),
    () => ({
      arrayBuffer() {
        reading.resolve()
        return pending.promise
      },
    }),
    direct(),
    token(),
    inventory()
  )
  const result = qrLogin(invoke)
  await Promise.race([reading.promise, result.then(() => assert.fail('expected a poll'))])
  expireRequest()
  assert.equal((await result).country, 'us')
  assert.equal(calls[1].init.signal.aborted, true)
  assert.equal(calls[1].target, 'https://eu.lp.account.xiaomi.com')
  assert.equal(calls[2].target, calls[1].target)
  assert.equal(calls[4].target, 'https://us.api.io.mi.com')
  assert.deepEqual(waits, [])
  pending.resolve(new ArrayBuffer(0))
})

test('QR keeps the scan and poll in the same login region', async (t) => {
  const loginUrl = 'https://ru.account.xiaomi.com/longPolling/login?sid=xiaomiio&ticket=sample'
  const { calls, invoke } = await fixture(
    t,
    ticket({ loginUrl, lp: 'https://eu.lp.account.xiaomi.com/lp/s?k=sample' }),
    ticket({ loginUrl, lp: 'https://ru.lp.account.xiaomi.com/lp/s?k=sample' }),
    direct(),
    token(),
    inventory()
  )
  await rejects(qrLogin(invoke), 'LoginFailed')
  assert.equal((await qrLogin(invoke, 2)).country, 'us')
  assert.equal(calls[2].target, 'https://ru.lp.account.xiaomi.com')
})

test('QR rejects untrusted targets, manual redirects, verification and denial without leaking details', async (t) => {
  const { invoke } = await fixture(
    t,
    ticket({ lp: 'https://example.invalid/lp/s?k=secret' }),
    ticket(),
    redirect('https://example.invalid/secret'),
    ticket(),
    response({ status: 'denied', desc: 'secret' }),
    ticket(),
    response({ notificationUrl: 'https://example.invalid/secret' }),
    ticket(),
    direct(),
    redirect('/secret')
  )
  await rejects(qrLogin(invoke), 'LoginFailed')
  await rejects(qrLogin(invoke, 2), 'LoginFailed')
  await rejects(qrLogin(invoke, 3), 'QrRejected')
  await rejects(qrLogin(invoke, 4), 'VerificationRequired')
  await rejects(qrLogin(invoke, 5), 'LoginFailed')
})

test('QR expiry aborts even a stalled body read and ignores a late response', async (t) => {
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) =>
    schedule(fn, delay === 120000 ? 5 : delay, ...args)
  )
  const pending = Promise.withResolvers()
  const { calls, invoke } = await fixture(t, ticket(), () => ({
    arrayBuffer: () => pending.promise,
  }))
  await rejects(qrLogin(invoke), 'QrExpired')
  assert.equal(calls[1].init.signal.aborted, true)
  pending.resolve(new ArrayBuffer(0))
  await rejects(invoke('get_devices', { sessionId: 1 }), 'StaleSession')
})

for (const action of [
  'cancel_login',
  'logout',
  'set_country',
  'frontend_ready',
  'refresh',
  'password',
]) {
  test(action + ' invalidates a QR poll and aborts the pending fetch', async (t) => {
    const started = Promise.withResolvers()
    const pending = Promise.withResolvers()
    const next = action === 'refresh' ? [ticket(), direct(), token(), inventory()] : []
    if (action === 'password') next.push(sign(), direct(), token())
    const { invoke, login } = await fixture(
      t,
      sign(),
      direct(),
      token(),
      ticket(),
      ({ signal }) => {
        started.resolve(signal)
        return pending.promise
      },
      ...next
    )
    const { id: sessionId } = await login().result
    const cancelled = rejects(qrLogin(invoke, 2), 'Cancelled')
    const signal = await started.promise
    if (action === 'refresh') assert.equal((await qrLogin(invoke, 3)).id, 2)
    else if (action === 'password') assert.equal((await login(3).result).id, 2)
    else
      await invoke(action, {
        sessionId,
        country: 'de',
        attempt: attempt(action === 'logout' ? 3 : 2),
      })
    await cancelled
    assert.equal(signal.aborted, true)
    pending.resolve(direct())
  })
}

// Synthetic counterparts to miio/src/tests/e2e_miot.rs through the actual
// web adapter. Only the encoded catalog URN crosses the proxy boundary.
const model = 'dummy.light.demo'
const specType = 'urn:miot-spec-v2:device:light:0000A001:dummy-demo:1'
const index = { instances: [{ model, version: 1, type: specType }] }
const spec = {
  type: specType,
  description: 'Lamp',
  services: [{
    iid: 2,
    type: 'urn:miot-spec-v2:service:light:00007802:dummy-demo:1',
    properties: [{
      iid: 3,
      type: 'urn:miot-spec-v2:property:brightness:0000000D:dummy-demo:1',
      format: 'uint8',
      access: ['read', 'write'],
      unit: 'percentage',
      'value-range': [1, 100, 1],
    }],
  }],
}

test('concurrent public inspections share both unsigned GETs and never send inventory', async (t) => {
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(),
    response(index, ['serviceToken=ignored; Path=/']),
    response(spec)
  )
  const { id: sessionId } = await login().result
  const args = { sessionId, model, specType, did: 'dummy-id', token: 'secret' }
  const [a, b] = await Promise.all([invoke('get_spec', args), invoke('get_spec', args)])
  assert.deepEqual(a, b)
  assert.equal(a.urn, specType)
  assert.deepEqual(a.services[0].properties[0], {
    iid: 3,
    urn: spec.services[0].properties[0].type,
    label: 'brightness',
    format: 'uint8',
    access: ['read', 'write'],
    unit: 'percentage',
    range: [1, 100, 1],
    values: [],
  })
  assert.deepEqual(await invoke('get_spec', { sessionId, model }), a)
  assert.equal(await invoke('get_spec', { sessionId, model: model + '2' }), null)
  assert.equal(await invoke('get_spec', { ...args, specType: 'https://invalid.example/' }), null)
  for (const call of calls.slice(3)) assert.equal(call.target, 'https://miot-spec.org')
  assert.deepEqual(calls.slice(3).map(call => call.url), [
    'http://localhost:1304/miot-spec-v2/instances?status=released',
    'http://localhost:1304/miot-spec-v2/instance?type=' + encodeURIComponent(specType),
  ])
})

test('public spec errors stay local, abort oversized streams and allow retry', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), response(index),
    redirect('https://invalid.example/secret', []),
    new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(512 * 1024))
        controller.enqueue(new Uint8Array(1))
      },
    })),
    response(spec)
  )
  const { id: sessionId } = await login().result
  const args = { sessionId, model }
  await rejects(invoke('get_spec', args), 'RequestFailed')
  await rejects(invoke('get_spec', args), 'RequestFailed')
  assert.equal(calls.length, 5)
  now += 60_000
  await rejects(invoke('get_spec', args), 'RequestFailed')
  assert.ok(calls[5].init.signal.aborted)
  now += 60_000
  assert.equal((await invoke('get_spec', args)).label, 'Lamp')
  assert.ok(calls.slice(4).every(call => call.url === calls[4].url))
})

test('logout suppresses late public metadata and rejects a stale lookup before fetch', async (t) => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { invoke, login } = await fixture(t, sign(), direct(), token(), response(index), () => {
    started.resolve()
    return pending.promise
  })
  const { id: sessionId } = await login().result
  const late = invoke('get_spec', { sessionId, model })
  await started.promise
  await invoke('logout', { attempt: attempt(2) })
  pending.resolve(response(spec))
  await rejects(late, 'StaleSession')
  await rejects(invoke('get_spec', { sessionId, model }), 'StaleSession')
})

test('inventory normalizes invalid spec types before get_spec and retains a valid pin', async (t) => {
  const latest = 'urn:miot-spec-v2:device:light:0000A001:dummy-demo:2'
  const unknown = 'https://invalid.example/never-fetch'
  const devices = [0, 123, false, {}, [], '', null, undefined, specType, unknown].map(
    (spec_type, i) => ({ ...lamp, did: String(i), spec_type })
  )
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory(...devices),
    response({ instances: [...index.instances, { model, version: 2, type: latest }] }),
    response({ ...spec, type: latest }), response(spec)
  )
  const { id: sessionId } = await login().result
  const rows = await invoke('get_devices', { sessionId })
  assert.equal(rows.length, devices.length)
  for (const row of rows) {
    const args = { sessionId, model: row.model, specType: row.spec_type }
    const result = await invoke('get_spec', args)
    const hint = devices[Number(row.did)].spec_type
    if (hint === unknown) {
      assert.equal(row.spec_type, unknown)
      assert.equal(result, null)
    } else {
      assert.equal(Object.hasOwn(row, 'spec_type'), hint === specType)
      assert.equal(result.urn, hint === specType ? specType : latest)
    }
  }
  assert.deepEqual(calls.slice(5).map(call => new URL(call.url).searchParams.get('type')), [
    latest, specType,
  ])
})

test('published int64 bounds reach JavaScript without rounding', async (t) => {
  // Send JSON text so the fixture itself never rounds either endpoint.
  const { invoke, login } = await fixture(t, sign(), direct(), token(), response(index), response(`{
    "type":"${specType}",
    "services":[{"iid":2,"type":"urn:miot-spec-v2:service:light:00007802","properties":[
      {"iid":3,"type":"urn:dummy-spec:property:counter:00000001:dummy-demo:1:1",
       "format":"int64","access":["read","write"],"value-range":[-9223372036854775808,9223372036854775807,1]}
    ]}]
  }`))
  const { id: sessionId } = await login().result
  const data = await invoke('get_spec', { sessionId, model })
  const counter = data.services[0].properties[0]
  assert.deepEqual(counter.access, ['read', 'write'])
  assert.deepEqual(counter.range, ['-9223372036854775808', '9223372036854775807', 1])
})

function publicStorage(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'indexedDB', previous)
    else delete globalThis.indexedDB
  })
}

async function records(operation) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('mi-home-public-miot', 1)
    open.onerror = reject
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('records', 'readwrite')
      const request = operation(tx.objectStore('records'))
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = reject
      db.close()
    }
  })
}

async function inspectAfterReload(t, args) {
  const browser = new Browser()
  t.after(() => browser.free())
  const invoke = (command, args) => browser.invoke({ command, ...args })
  const ready = await invoke('frontend_ready')
  assert.equal(ready.session, null)
  assert.deepEqual(ready.accounts, [])
  await rejects(invoke('get_spec', { sessionId: 1, model }), 'StaleSession')
  const { id: sessionId } = await invoke('login', { ...credentials, attempt: attempt() })
  return invoke('get_spec', { sessionId, model, specType, ...args })
}

test('IndexedDB survives a new WASM instance, with only public fields and no session', async (t) => {
  publicStorage(t)
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(),
    response({ instances: [{ ...index.instances[0], did: 'private-id' }] }),
    response({ ...spec, token: 'private-token', services: [
      { ...spec.services[0], extra: { secret: 'private-metadata' } },
    ] }),
    sign(), direct(), token(),
    sign(), direct(), token(), response({ ...spec, description: 'Repaired' }),
    sign(), direct(), token(), response(index)
  )
  const { id: sessionId } = await login().result
  assert.deepEqual(await indexedDB.databases(), [])
  const first = await invoke('get_spec', { sessionId, model, specType, token: 'private-device' })
  assert.equal(first.stale, false)
  await invoke('logout', { attempt: attempt(2) })
  const saved = await records(store => store.getAll())
  assert.equal(saved.length, 2)
  assert.doesNotMatch(saved.join(''), /private|sample-token|example.invalid|userId|session|credentials/)
  assert.deepEqual(await inspectAfterReload(t), first)

  const keys = await records(store => store.getAllKeys())
  assert.equal(keys[0], 0)
  await records(store => store.put('{"partial":', keys[1]))
  assert.equal((await inspectAfterReload(t)).label, 'Repaired')
  await records(store => store.put('x'.repeat(4 * 1024 * 1024 + 1), 0))
  assert.equal((await inspectAfterReload(t)).label, 'Repaired')
})

for (const failure of ['blocked', 'quota']) {
  test('keeps working in memory when IndexedDB storage fails with ' + failure, async (t) => {
    publicStorage(t)
    if (failure === 'blocked') {
      t.mock.method(indexedDB, 'open', () => { throw new Error('private diagnostic') })
    } else {
      t.mock.method(IDBObjectStore.prototype, 'put', function () {
        this.transaction.abort()
      })
    }
    const { invoke, login } = await fixture(t, sign(), direct(), token(), response(index), response(spec))
    const { id: sessionId } = await login().result
    for (let i = 0; i < 2; i++) {
      const data = await invoke('get_spec', { sessionId, model, specType })
      assert.equal(data.label, 'Lamp')
      assert.equal(data.stale, false)
    }
  })
}

test('the cache is measured and cleared on request, then downloaded again only when needed', async (t) => {
  publicStorage(t)
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(),
    response(index), response(spec),
    response(index), response(spec)
  )
  assert.equal(await invoke('cache_size'), 0)
  const { id: sessionId } = await login().result
  await invoke('get_spec', { sessionId, model, specType })
  const saved = await records(store => store.getAll())
  const size = saved.reduce((total, text) => total + new TextEncoder().encode(text).length, 0)
  assert.equal(saved.length, 2)
  assert.equal(await invoke('cache_size'), size)
  const before = calls.length
  await invoke('clear_cache')
  assert.equal(await invoke('cache_size'), 0)
  assert.deepEqual(await records(store => store.getAllKeys()), [])
  assert.equal(calls.length, before)
  // The session stays. Memory was cleared as well, so both documents load again.
  assert.equal((await invoke('get_spec', { sessionId, model, specType })).label, 'Lamp')
  assert.equal(calls.length, before + 2)
  assert.equal(await invoke('cache_size'), size)
})

test('a cache that cannot be opened is never reported as empty or cleared', async (t) => {
  publicStorage(t)
  t.mock.method(indexedDB, 'open', () => { throw new Error('private diagnostic') })
  const { invoke } = await fixture(t)
  await rejects(invoke('cache_size'), 'RequestFailed')
  await rejects(invoke('clear_cache'), 'RequestFailed')
})

test('preparing the catalog is unsigned, shared with the first lookup and keeps the verified list', async (t) => {
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), response(index), response(spec)
  )
  const { id: sessionId } = await login().result
  const before = calls.length
  const [, data] = await Promise.all([
    invoke('prepare_catalog'),
    invoke('get_spec', { sessionId, model, specType }),
  ])
  assert.equal(data.label, 'Lamp')
  await invoke('prepare_catalog')
  assert.equal(calls.length, before + 2)
})

test('concurrent manual refreshes recheck both documents, label outages and recover', async (t) => {
  publicStorage(t)
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(), response(index), response(spec),
    response(index), new Response('private', { status: 503 }),
    response(index), response({ ...spec, description: 'New labels' }),
    sign(), direct(), token()
  )
  const { id: sessionId } = await login().result
  const args = { sessionId, model, specType }
  await invoke('get_spec', args)
  const refresh = () => invoke('get_spec', { ...args, refresh: true })
  const [a, b] = await Promise.all([refresh(), refresh()])
  assert.deepEqual(a, b)
  assert.equal(a.stale, true)
  assert.deepEqual(a.services[0].properties[0].access, ['read'])
  assert.equal(a.label, 'Lamp')
  const fresh = await refresh()
  assert.equal(fresh.stale, false)
  assert.equal(fresh.label, 'New labels')
  assert.deepEqual(await inspectAfterReload(t), fresh)
})

test('two tabs cannot overwrite a newer successful refresh with a late spec', async (t) => {
  publicStorage(t)
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(), response(index), response(spec),
    response(index), () => { started.resolve(); return pending.promise },
    sign(), direct(), token(), response(index), response({ ...spec, description: 'Latest' }),
    sign(), direct(), token()
  )
  const { id: sessionId } = await login().result
  await invoke('get_spec', { sessionId, model })
  const late = invoke('get_spec', { sessionId, model, refresh: true })
  await started.promise
  assert.equal((await inspectAfterReload(t, { refresh: true })).label, 'Latest')
  pending.resolve(response({ ...spec, description: 'Late' }))
  await late
  assert.equal((await inspectAfterReload(t)).label, 'Latest')
})

test('a changed registry revision supersedes an in-flight lookup for the same URN', async (t) => {
  publicStorage(t)
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(),
    response(index), () => { started.resolve(); return pending.promise },
    response({ instances: [{ ...index.instances[0], ts: 100 }] }),
    response({ ...spec, description: 'Revised' }),
    sign(), direct(), token()
  )
  const { id: sessionId } = await login().result
  const args = { sessionId, model, specType }
  const late = invoke('get_spec', args)
  await started.promise
  const fresh = await invoke('get_spec', { ...args, refresh: true })
  pending.resolve(response(spec))
  await rejects(late, 'RequestFailed')
  assert.equal(fresh.label, 'Revised')
  assert.deepEqual(await inspectAfterReload(t), fresh)
})

test('a null-body 503 leaves exact metadata read-only, including after reload', async (t) => {
  publicStorage(t)
  const outage = () => new Response(null, { status: 503 })
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(), response(index), response(spec),
    response(index), outage(), sign(), direct(), token(), outage()
  )
  const { id: sessionId } = await login().result
  const args = { sessionId, model, specType }
  await invoke('get_spec', args)
  const fallback = await invoke('get_spec', { ...args, refresh: true })
  assert.equal(fallback.label, 'Lamp')
  assert.equal(fallback.stale, true)
  assert.deepEqual(fallback.services[0].properties[0].access, ['read'])
  assert.deepEqual(await inspectAfterReload(t), fallback)
})

test('staggered refreshes share a pending spec across equivalent registries', async (t) => {
  publicStorage(t)
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const replacing = Promise.withResolvers()
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(), response(index), response(spec),
    response(index), () => { started.resolve(); return pending.promise },
    () => { replacing.resolve(); return response(index) },
    sign(), direct(), token()
  )
  const { id: sessionId } = await login().result
  const args = { sessionId, model, specType }
  await invoke('get_spec', args)
  const first = invoke('get_spec', { ...args, refresh: true })
  await started.promise
  const second = invoke('get_spec', { sessionId, model, refresh: true })
  await replacing.promise
  // Join the second registry check and wait for it to publish before replying.
  assert.equal(await invoke('get_spec', { sessionId, model: 'dummy.unknown' }), null)
  pending.resolve(response({ ...spec, description: 'Rechecked' }))
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.label, 'Rechecked')
  assert.equal(a.stale, false)
  assert.deepEqual(b, a)
  assert.deepEqual(await inspectAfterReload(t), a)
})

test('a stalled storage operation costs one timeout and later refresh can persist', async (t) => {
  publicStorage(t)
  let now = 0
  let attempts = 0
  const timer = globalThis.setTimeout
  t.mock.method(performance, 'now', () => now)
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) =>
    timer(fn, delay === 2000 ? 0 : delay, ...args)
  )
  const open = t.mock.method(indexedDB, 'open', () => {
    attempts++
    // The transaction finished, but its completion event is still queued.
    const request = { result: {
      close() {},
      transaction: () => ({
        objectStore: () => ({ get: () => ({}) }),
        abort() { throw new DOMException('Finished', 'InvalidStateError') },
      }),
    } }
    queueMicrotask(() => request.onsuccess())
    return request
  })
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(), response(index), response(spec),
    response(index), response(spec), sign(), direct(), token()
  )
  const { id: sessionId } = await login().result
  const args = { sessionId, model }
  assert.equal((await invoke('get_spec', args)).label, 'Lamp')
  assert.equal(attempts, 1)
  open.mock.restore()
  globalThis.setTimeout.mock.restore()
  now += 60_001
  await invoke('get_spec', { ...args, refresh: true })
  assert.equal((await inspectAfterReload(t)).label, 'Lamp')
})

const target = { did: 'd1', model, specType }
const reading = { did: 'd1', siid: 2, piid: 3, code: 0, value: 75 }

async function switchView(t, pinned, names = ['Left', 'Middle', 'Right'], ...steps) {
  const model = 'dummy.switch.wall'
  const type = 'urn:miot-spec-v2:device:switch:0000A003:dummy-wall:1'
  const target = { did: lamp.did, model, specType: pinned ? type : null }
  const services = names.map((description, i) => ({
    iid: i + 2, description, type: 'urn:miot-spec-v2:service:switch:0000780C:dummy-wall:1',
    properties: [{
      iid: 1, type: 'urn:miot-spec-v2:property:on:00000006:dummy-wall:1',
      format: 'bool', access: ['read', 'write', 'notify'],
    }],
  }))
  const result = [4, 2].map(siid => ({ ...reading, siid, piid: 1, value: siid === 2 }))
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory({ ...lamp, model, spec_type: target.specType }),
    response({ instances: [{ model, type, version: 1 }] }), response({ type, services }),
    response({ code: 0, result }), ...steps
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
  const write = (siid, ticket, value) =>
    invoke('set_property', { sessionId, change: { target, siid, piid: 1, ticket, value } })
  assert.deepEqual(view.services.map(({ siid, label, properties: [row] }) =>
    [siid, label, row.hint, row.state.value]), [
    [2, names[0] ?? 'switch', 'Relay', true],
    [3, names[1] ?? 'switch', 'Relay', undefined],
    [4, names[2] ?? 'switch', 'Relay', false],
  ])
  return { calls, write, controls: view.services.map(s => s.properties[0].control) }
}

test('a pinned switch grants distinct tickets only for reported channels', async (t) => {
  const item = { did: lamp.did, siid: 4, piid: 1 }
  const { calls, write, controls: [left, middle, right] } = await switchView(
    t, true, undefined, response({ code: 0, result: [{ ...item, code: 0 }] }),
    response({ code: 0, result: [{ ...item, code: 0, value: true }] })
  )
  assert.equal(middle, undefined)
  for (const control of [left, right]) {
    assert.deepEqual(control.domain, { kind: 'Toggle' })
    assert.equal(typeof control.ticket, 'string')
  }
  assert.notEqual(left.ticket, right.ticket)
  const before = calls.length
  assert.deepEqual(await write(2, 'forged', false), { kind: 'Stale' })
  assert.deepEqual(await write(3, right.ticket, true), { kind: 'Stale' })
  assert.deepEqual(await write(4, left.ticket, true), { kind: 'Stale' })
  assert.equal(calls.length, before)

  const result = await write(4, right.ticket, true)
  assert.equal(result.kind, 'Acknowledged')
  assert.equal(result.check.kind, 'Matched')
  assert.equal(result.check.ticket, undefined)
  assert.deepEqual(await write(2, left.ticket, false), { kind: 'Stale' })
  assert.deepEqual(await write(4, right.ticket, true), { kind: 'Stale' })
  assert.deepEqual(calls.slice(before).map(c => [new URL(c.url).pathname, JSON.parse(c.fields.get('data'))]), [
    ['/app/miotspec/prop/set', { params: [{ ...item, value: true }] }],
    ['/app/miotspec/prop/get', { datasource: 1, params: [item] }],
  ])
})

for (const label of ['Switch', undefined]) {
  test('a pinned switch reports ambiguous channels read-only, label=' + label, async (t) => {
    const { controls, write, calls } = await switchView(t, true, [label, label, label])
    assert.deepEqual(controls, [undefined, undefined, undefined])
    const before = calls.length
    assert.deepEqual(await write(2, 'forged', false), { kind: 'Stale' })
    assert.equal(calls.length, before)
  })
}

test('an unpinned switch reports its channels without authorizing a load change', async (t) => {
  const { controls, write } = await switchView(t, false)
  assert.deepEqual(controls, [undefined, undefined, undefined])
  assert.deepEqual(await write(2, 'forged', false), { kind: 'Stale' })
})

test('only signed inventory and released readable fields can start a private snapshot', async (t) => {
  publicStorage(t)
  const counter = {
    iid: 4, type: 'urn:dummy-spec:property:counter:00000001',
    format: 'int64', access: ['read'],
  }
  const properties = [
    ...spec.services[0].properties, counter,
    { ...counter, iid: 5, access: ['write'] },
    { ...counter, iid: 6, format: 'unknown' },
    { ...counter, iid: 7, access: ['notify'] },
    { ...counter, iid: 8, type: 'urn:dummy-spec:property:token:00000002', format: 'string' },
    { ...counter, iid: 9, type: 'urn:dummy-spec:property:wifi.ssid:00000003', format: 'string' },
    { ...counter, iid: 10, type: 'urn:dummy-spec:property:pm2.5:00000004', format: 'float' },
  ]
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory(lamp),
    response(index), response({ ...spec, services: [{ ...spec.services[0], properties }] }),
    response(`{"code":0,"result":[
      {"did":"d1","siid":2,"piid":4,"code":0,"value":9223372036854775807},
      {"did":"wrong","siid":2,"piid":3,"code":0,"value":99},
      ${JSON.stringify(reading)}, ${JSON.stringify(reading)}
    ]}`),
    response({ code: 0, result: [reading] })
  )
  const { id: sessionId } = await login().result
  const args = { sessionId, target, refreshSpec: false }
  await rejects(invoke('get_readings', args), 'RequestFailed')
  await invoke('get_devices', { sessionId })
  for (const patch of [{ did: 'd2' }, { model: 'other' }, { specType: null }]) {
    await rejects(invoke('get_readings', { ...args, target: { ...target, ...patch } }), 'RequestFailed')
  }
  await rejects(invoke('get_readings', { ...args, target: { ...target, access: ['read'] } }), 'InvalidParams')
  assert.equal(calls.length, 4)
  const result = await invoke('get_readings', { ...args, method: 'write', params: [{ piid: 5 }] })
  const [brightness, count] = result.services[0].properties
  assert.deepEqual(brightness.state, { kind: 'Unavailable' })
  assert.deepEqual(count.state, { kind: 'Value', value: '9223372036854775807', choice: null })
  const fresh = await invoke('get_readings', args)
  assert.equal(fresh.services[0].properties[0].state.value, 75)
  assert.deepEqual(fresh.services[0].properties[1].state, { kind: 'Unavailable' })
  for (const call of calls.slice(6)) {
    assert.equal(call.method, 'POST')
    assert.equal(call.url, 'http://localhost:1304/app/miotspec/prop/get')
    assert.equal(call.target, 'https://us.api.io.mi.com')
    assert.match(call.overrides.Cookie, /serviceToken=sample-token;/)
    assert.deepEqual([...call.fields.keys()], ['_nonce', 'data', 'signature'])
    assert.deepEqual(JSON.parse(call.fields.get('data')), {
      datasource: 1,
      params: [3, 4, 10].map(piid => ({ did: 'd1', siid: 2, piid })),
    })
  }
  assert.notEqual(calls[6].fields.get('_nonce'), calls[7].fields.get('_nonce'))
  const stored = await records(store => store.getAll())
  assert.equal(stored.length, 2)
  assert.doesNotMatch(JSON.stringify(stored), /9223372036854775807|dummy-token|sample-token|d1"/)
})

test('offline and stale metadata never reach the property endpoint, even on repeated opens', async (t) => {
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory({ ...lamp, isOnline: false }), inventory(lamp),
    response(index), response(spec), response('broken'),
    response(index), response(spec), response({ code: 0, result: [reading] })
  )
  const { id: sessionId } = await login().result
  const read = (refreshSpec = false) => invoke('get_readings', { sessionId, target, refreshSpec })
  await invoke('get_devices', { sessionId })
  assert.deepEqual(await read(), { kind: 'Offline' })
  assert.equal(calls.length, 4)
  await invoke('get_device', { sessionId, did: lamp.did })
  await invoke('get_spec', { sessionId, model })
  assert.deepEqual(await read(true), { kind: 'Stale' })
  assert.deepEqual(await read(), { kind: 'Stale' })
  assert.equal(calls.length, 8)
  assert.equal((await read(true)).kind, 'Available')
})

for (const change of ['logout', 'region', 'account', 'device', 'spec']) {
  test(`pending property responses are discarded after ${change} changes`, async (t) => {
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    const steps = {
      logout: [], region: [], account: [sign(), direct(), token()],
      device: [inventory({ ...lamp, spec_type: 'other' })],
      spec: [response(index), response({ ...spec, description: 'Updated' })],
    }
    const { invoke, login } = await fixture(
      t, sign(), direct(), token(), inventory(lamp), response(index), response(spec),
      () => { started.resolve(); return late.promise }, ...steps[change]
    )
    const { id: sessionId } = await login().result
    await invoke('get_devices', { sessionId })
    const result = invoke('get_readings', { sessionId, target, refreshSpec: false })
    await started.promise
    if (change === 'logout') await invoke('logout', { attempt: attempt(2) })
    if (change === 'region') await invoke('set_country', { sessionId, country: 'de' })
    if (change === 'account') await login(2).result
    if (change === 'device') await invoke('get_device', { sessionId, did: lamp.did })
    if (change === 'spec') await invoke('get_spec', { sessionId, model, refresh: true })
    late.resolve(response({ code: 0, result: [reading] }))
    if (change === 'device' || change === 'spec') assert.deepEqual(await result, { kind: 'Stale' })
    else await rejects(result, 'StaleSession')
  })
}

test('property expiry verifies the new inventory without silently repeating the read', async (t) => {
  const { calls, invoke, login } = await fixture(
    t, sign(), renewable(), token(), inventory(lamp), response(index), response(spec),
    expired(), renewed(), token('fresh'), inventory(lamp), expired()
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const read = () => invoke('get_readings', { sessionId, target, refreshSpec: false })
  assert.deepEqual(await read(), { kind: 'Renewed' })
  assert.equal(calls.length, 10)
  await rejects(read(), 'SessionExpired')
  assert.match(calls.at(-1).overrides.Cookie, /serviceToken=fresh;/)
  await rejects(read(), 'StaleSession')
})

test('a slow inventory cannot reauthorize a device removed by a newer refresh', async (t) => {
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory(lamp),
    () => { started.resolve(); return late.promise }, inventory()
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const old = invoke('get_device', { sessionId, did: lamp.did })
  await started.promise
  await invoke('get_devices', { sessionId })
  late.resolve(inventory(lamp))
  assert.deepEqual(await old, [])
  await rejects(invoke('get_readings', { sessionId, target, refreshSpec: false }), 'RequestFailed')
})

test('four simultaneous cards share metadata, bound cloud traffic and release capacity', async (t) => {
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const devices = Array.from({ length: 5 }, (_, i) => ({ ...lamp, did: String(i) }))
  let active = 0
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory(...devices), response(index), response(spec),
    ...devices.slice(0, 4).map(() => async () => {
      if (++active === 4) started.resolve()
      await gate.promise
      return response({ code: 0, result: [] })
    }),
    response({ code: 0, result: [{ ...reading, did: '4' }] })
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const read = ({ did }) => invoke('get_readings', {
    sessionId, target: { ...target, did }, refreshSpec: false,
  })
  const pending = Promise.all(devices.slice(0, 4).map(read))
  await started.promise
  try {
    assert.deepEqual(await read(devices[4]), { kind: 'Busy' })
    assert.equal(calls.length, 10)
  } finally {
    gate.resolve()
    await pending
  }
  assert.equal((await read(devices[4])).services[0].properties[0].state.value, 75)
})

for (const command of ['get_devices', 'get_device']) {
  test(`a newer absence blocks a late first ${command} before catalog or cloud traffic`, async (t) => {
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    const { calls, invoke, login } = await fixture(
      t, sign(), direct(), token(), () => { started.resolve(); return late.promise },
      inventory(), inventory({ ...lamp, isOnline: false })
    )
    const { id: sessionId } = await login().result
    const read = () => invoke('get_readings', { sessionId, target, refreshSpec: false })
    const old = invoke(command, { sessionId, did: lamp.did })
    await started.promise
    assert.deepEqual(await invoke('get_device', { sessionId, did: lamp.did }), [])
    late.resolve(inventory(lamp))
    assert.deepEqual(await old, [])
    await rejects(read(), 'RequestFailed')
    assert.equal(calls.length, 5)
    await invoke('get_devices', { sessionId })
    assert.deepEqual(await read(), { kind: 'Offline' })
  })
}

for (const reload of [false, true]) {
  test(`registry recovery precedes the hourly miss check (restart=${reload})`, async (t) => {
    publicStorage(t)
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const conflict = {
      instances: [
        ...index.instances,
        { ...index.instances[0], model: 'dummy.conflict' },
        { model: 'dummy.conflict', version: 1, type: specType.replace('dummy-demo', 'other') },
      ],
    }
    const { calls, invoke, login } = await fixture(
      t, sign(), direct(), token(), response(conflict), response(spec),
      response('offline', [], { 'x-uproxy-status': '503' }),
      ...(reload ? [sign(), direct(), token()] : []), response(index),
      sign(), direct(), token()
    )
    const { id: sessionId } = await login().result
    const inspect = (model, refresh = false) => invoke('get_spec', { sessionId, model, refresh })
    const fresh = await inspect(model)
    now += 10_000
    assert.equal((await inspect(model, true)).stale, true)
    now += 59_000
    await rejects(inspect('dummy.missing'), 'RequestFailed')
    await rejects(inspect('dummy.conflict'), 'RequestFailed')
    assert.equal((await inspect(model)).stale, true)
    assert.equal(calls.length, 6)
    now += 1000
    if (reload) {
      assert.equal(await inspectAfterReload(t, { model: 'dummy.conflict', specType: null }), null)
    } else {
      assert.equal(await inspect('dummy.missing'), null)
      assert.equal(await inspect('dummy.conflict'), null)
      assert.deepEqual(await inspect(model), fresh)
    }
    assert.deepEqual(await inspectAfterReload(t), fresh)
    assert.equal(calls.filter(c => c.url.includes('/instances?')).length, 3)
  })
}

for (const failure of [false, true]) {
  test(`inventory changes supersede even empty or failed catalog lookups (failure=${failure})`, async (t) => {
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    const { invoke, login } = await fixture(
      t, sign(), direct(), token(), inventory(lamp),
      () => { started.resolve(); return late.promise }, inventory()
    )
    const { id: sessionId } = await login().result
    await invoke('get_devices', { sessionId })
    const read = invoke('get_readings', { sessionId, target, refreshSpec: false })
    await started.promise
    await invoke('get_device', { sessionId, did: lamp.did })
    late.resolve(response(failure ? 'offline' : { instances: [{ ...index.instances[0], model: 'other' }] }))
    assert.deepEqual(await read, { kind: 'Stale' })
  })
}

test('clearing inventory invalidates a delayed list even when returning to the original region', async (t) => {
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), () => { started.resolve(); return late.promise },
    inventory({ ...lamp, isOnline: false })
  )
  const first = await login().result
  const old = invoke('get_devices', { sessionId: first.id })
  await started.promise
  const other = await invoke('set_country', { sessionId: first.id, country: 'de' })
  const { id: sessionId } = await invoke('set_country', { sessionId: other.id, country: first.country })
  late.resolve(inventory(lamp))
  await rejects(old, 'StaleSession')
  const read = () => invoke('get_readings', { sessionId, target, refreshSpec: false })
  await rejects(read(), 'RequestFailed')
  assert.equal(calls.length, 4)
  await invoke('get_device', { sessionId, did: lamp.did })
  assert.deepEqual(await read(), { kind: 'Offline' })
})

test('missing and unreadable releases give distinct results without private traffic', async (t) => {
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory(lamp),
    response({ instances: [{ ...index.instances[0], model: 'other' }] }), response(index),
    response({ ...spec, services: [{ ...spec.services[0], properties: [
      { ...spec.services[0].properties[0], access: ['notify'] },
    ] }] })
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const read = refreshSpec => invoke('get_readings', { sessionId, target, refreshSpec })
  assert.deepEqual(await read(false), { kind: 'NoSpec' })
  assert.deepEqual(await read(true), { kind: 'Unsupported' })
  assert.deepEqual(await read(false), { kind: 'Unsupported' })
  assert.equal(calls.length, 7)
})

for (const count of [14, 15, 70, 71]) {
  test(`report boundaries with ${count} properties`, async (t) => {
    const properties = Array.from({ length: count }, (_, i) => ({ ...spec.services[0].properties[0], iid: i + 1 }))
    const batches = Array.from({ length: Math.ceil(Math.min(count, 70) / 14) }, (_, i) =>
      response({ code: 0, result: properties.slice(14 * i, 14 * (i + 1)).map(p => ({ ...reading, piid: p.iid })) }))
    const { invoke, login } = await fixture(t, sign(), direct(), token(), inventory(lamp),
      response(index), response({ ...spec, services: [{ ...spec.services[0], properties }] }), ...batches)
    const { id: sessionId } = await login().result
    await invoke('get_devices', { sessionId })
    const report = await invoke('get_readings', { sessionId, target, refreshSpec: false })
    assert.equal(report.omitted ?? 0, Math.max(0, count - 70))
    assert.equal(report.truncated, count > 70)
    assert.ok(!report.batchFailed)
    const rows = report.services[0].properties
    assert.equal(rows.length, Math.min(count, 70))
    assert.ok(rows.every(row => row.state.value === 75))
  })
}

for (const all of [false, true]) {
  test(`offline sibling leaves no tickets, all offline=${all}`, async (t) => {
    const properties = [spec.services[0].properties[0], { ...spec.services[0].properties[0], iid: 4 }]
    const { invoke, login } = await fixture(t, sign(), direct(), token(), inventory(lamp),
      response(index), response({ ...spec, services: [{ ...spec.services[0], properties }] }),
      response({ code: 0, result: [{ ...reading, code: all ? -700000011 : 0 }, { ...reading, piid: 4, code: -700000011 }] }))
    const { id: sessionId } = await login().result
    await invoke('get_devices', { sessionId })
    const report = await invoke('get_readings', { sessionId, target, refreshSpec: false })
    assert.deepEqual(report.services[0].properties.map(p => p.state.kind), [all ? 'Offline' : 'Value', 'Offline'])
    assert.ok(!JSON.stringify(report).includes('ticket'))
  })
}

for (const failure of ['transport', 'expiry', 'region']) {
  test(`a second batch ${failure} failure stops the snapshot`, async (t) => {
    const properties = Array.from({ length: 42 }, (_, i) => ({ ...spec.services[0].properties[0], iid: i + 1 }))
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    const { calls, invoke, login } = await fixture(
      t, sign(), renewable(), token(), inventory(lamp),
      response(index), response({ ...spec, services: [{ ...spec.services[0], properties }] }),
      response({ code: 0, result: [reading] }), () => { started.resolve(); return late.promise },
      ...(failure === 'expiry' ? [renewed(), token('fresh'), inventory(lamp)] : [])
    )
    const { id: sessionId } = await login().result
    await invoke('get_devices', { sessionId })
    const snapshot = invoke('get_readings', { sessionId, target, refreshSpec: false })
    await started.promise
    if (failure === 'expiry') {
      late.resolve(expired())
      assert.deepEqual(await snapshot, { kind: 'Renewed' })
    } else if (failure === 'region') {
      await invoke('set_country', { sessionId, country: 'de' })
      late.reject(new Error('offline'))
      await rejects(snapshot, 'StaleSession')
    } else {
      late.reject(new Error('offline'))
      const report = await snapshot
      assert.equal(report.batchFailed, true)
      assert.equal(report.truncated, false)
      assert.ok(!JSON.stringify(report).includes('ticket'))
      const rows = report.services[0].properties
      assert.equal(rows.length, 42)
      assert.equal(rows[2].state.value, 75)
      assert.ok(rows.slice(14).every(row => row.state.kind === 'Unavailable'))
    }
    assert.equal(calls.filter(c => c.url.endsWith('/miotspec/prop/get')).length, 2)
  })
}

const snapshotReply = (value = 75) => response({ code: 0, result: [{ ...reading, value }] })
const accepted = (code = 0) => response({ code: 0, result: [{ did: 'd1', siid: 2, piid: 3, code }] })

async function writableLamp(t, ...steps) {
  const { invoke, login, calls } = await fixture(
    t, sign(), renewable(), token(), inventory(lamp), response(index), response(spec), snapshotReply(), ...steps
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const read = () => invoke('get_readings', { sessionId, target, refreshSpec: false })
  const { control } = (await read()).services[0].properties[0]
  assert.deepEqual(control.domain, { kind: 'Range', min: 1, max: 100, step: 1 })
  const change = { target, siid: 2, piid: 3, ticket: control.ticket, value: 45 }
  const write = (patch = {}) => invoke('set_property', { sessionId, change: { ...change, ...patch } })
  return { write, read, calls, invoke, sessionId, change }
}

test('release WASM consumes one exact control, excludes overlaps and checks only that property', async (t) => {
  publicStorage(t)
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  const { write, read, calls, change } = await writableLamp(
    t, () => { started.resolve(); return late.promise }, snapshotReply(45)
  )
  await rejects(write({ access: ['write'] }), 'InvalidParams')
  await rejects(write({ target: { ...target, token: 'dummy' } }), 'InvalidParams')
  const applied = write()
  await Promise.race([started.promise, applied.then(result => assert.fail(JSON.stringify(result)))])
  assert.deepEqual(await write(), { kind: 'Busy' })
  assert.deepEqual(await read(), { kind: 'Busy' })
  late.resolve(accepted())
  const result = await applied
  assert.equal(result.kind, 'Acknowledged')
  assert.equal(result.pending, false)
  assert.equal(result.check.kind, 'Matched')
  assert.equal(result.check.state.value, 45)
  assert.equal(typeof result.check.ticket, 'string')
  assert.notEqual(result.check.ticket, change.ticket)
  assert.deepEqual(await write(), { kind: 'Stale' })
  assert.deepEqual(calls.slice(7).map(c => c.url), [
    'http://localhost:1304/app/miotspec/prop/set', 'http://localhost:1304/app/miotspec/prop/get',
  ])
  const item = { did: 'd1', siid: 2, piid: 3 }
  assert.deepEqual(JSON.parse(calls[7].fields.get('data')), { params: [{ ...item, value: 45 }] })
  assert.deepEqual(JSON.parse(calls[8].fields.get('data')), { datasource: 1, params: [item] })
  for (const call of calls.slice(7)) {
    assert.equal(call.method, 'POST')
    assert.equal(call.target, 'https://us.api.io.mi.com')
    assert.match(call.overrides.Cookie, /serviceToken=sample-token;/)
    assert.deepEqual([...call.fields.keys()], ['_nonce', 'data', 'signature'])
  }
  const stored = JSON.stringify(await records(store => store.getAll()))
  assert.ok(!stored.includes(change.ticket))
  assert.doesNotMatch(stored, /dummy-token|sample-token|d1"|reported|ticket|:45[,}]|:75[,}]/)
})

test('control expiry survives sleep, clock rollback and restoration until a new snapshot', async (t) => {
  const start = 1_800_000_000_000
  let wall = start - 60_000
  let mono = 60_000
  t.mock.method(Date, 'now', () => wall)
  t.mock.method(performance, 'now', () => mono)
  const clocks = [
    [start + 12 * 3_600_000, mono],
    [start - 1, mono],
    [start, mono - 1],
    [start, mono + 300_000],
    [NaN, mono],
    [Infinity, mono],
    [-1, mono],
  ]
  const { read, write, calls } = await writableLamp(
    t, ...clocks.map(() => snapshotReply()), snapshotReply(), accepted(), snapshotReply(45)
  )
  wall = start
  for (const [now, monotonic] of clocks) {
    const { ticket } = (await read()).services[0].properties[0].control
    const before = calls.length
    wall = now
    mono = monotonic
    assert.deepEqual(await write({ ticket }), { kind: 'Stale' })
    wall = start
    mono = 60_000
    assert.deepEqual(await write({ ticket }), { kind: 'Stale' })
    assert.equal(calls.length, before)
  }
  const { ticket } = (await read()).services[0].properties[0].control
  assert.equal((await write({ ticket })).check.kind, 'Matched')
})

test('control expiry at 300 seconds includes both the sibling and a ticket rotated at 299', async (t) => {
  let wall = 1_800_000_000_500
  t.mock.method(Date, 'now', () => wall)
  t.mock.method(performance, 'now', () => 60_000)
  const service = spec.services[0]
  const power = { iid: 1, type: 'urn:miot-spec-v2:property:on:00000006', format: 'bool', access: ['read', 'write'] }
  const { invoke, login, calls } = await fixture(
    t, sign(), direct(), token(), inventory(lamp), response(index),
    response({ ...spec, services: [{ ...service, properties: [...service.properties, power] }] }),
    response({ code: 0, result: [reading, { ...reading, piid: 1, value: false }] }),
    accepted(), snapshotReply(45)
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
  const [brightness, sibling] = view.services[0].properties
  const write = (piid, ticket, value) =>
    invoke('set_property', { sessionId, change: { target, siid: 2, piid, ticket, value } })
  wall += 299_999
  const { check } = await write(3, brightness.control.ticket, 45)
  assert.equal(typeof check.ticket, 'string')
  wall += 1
  assert.deepEqual(await write(3, check.ticket, 55), { kind: 'Stale' })
  wall -= 1
  assert.deepEqual(await write(1, sibling.control.ticket, true), { kind: 'Stale' })
  assert.equal(calls.length, 9)
})

test('control expiry during verification preserves the match without issuing a new ticket', async (t) => {
  let wall = 1_800_000_000_000
  t.mock.method(Date, 'now', () => wall)
  const { write } = await writableLamp(t, accepted(), () => {
    wall += 300_000
    return snapshotReply(45)
  })
  const { check, pending } = await write()
  assert.equal(pending, false)
  assert.equal(check.kind, 'Matched')
  assert.ok(!('ticket' in check))
  assert.deepEqual(await write(), { kind: 'Stale' })
})

test('an exact decimal readback can match but pending never grants another write', async (t) => {
  const decimal = response('{"code":0,"result":[{"did":"d1","siid":2,"piid":3,"code":0,"value":60.0}]}')
  const { write, calls } = await writableLamp(t, accepted(), decimal, accepted(1), snapshotReply(45))
  const { check } = await write({ value: 60 })
  assert.equal(check.kind, 'Matched')
  assert.equal(check.state.value, 60)
  assert.equal(typeof check.ticket, 'string')
  const result = await write({ ticket: check.ticket })
  assert.equal(result.pending, true)
  assert.equal(result.check.kind, 'Matched')
  assert.ok(!('ticket' in result.check))
  assert.deepEqual(await write({ ticket: check.ticket }), { kind: 'Stale' })
  assert.equal(calls.length, 11)
})

for (const duringCheck of [false, true]) {
  test(`expiry during ${duringCheck ? 'verification' : 'write'} renews without replay`, async (t) => {
    const { write, read, calls } = await writableLamp(
      t, ...(duringCheck ? [accepted()] : []), expired(), renewed(), token('fresh'), inventory(lamp),
      snapshotReply(45)
    )
    assert.deepEqual(await write(), duringCheck
      ? { kind: 'Acknowledged', pending: false, check: { kind: 'Renewed' } }
      : { kind: 'Renewed' })
    assert.deepEqual(await write(), { kind: 'Stale' })
    assert.equal((await read()).services[0].properties[0].state.value, 45)
    assert.match(calls.at(-1).overrides.Cookie, /serviceToken=fresh;/)
    assert.equal(calls.filter(c => c.url.endsWith('/prop/set')).length, 1)
  })
}

for (const change of ['device', 'spec', 'logout', 'region', 'account', 'renewal']) {
  test(`a late write after ${change} change cannot start verification`, async (t) => {
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    const steps = {
      device: [inventory()], spec: [response(index), response({ ...spec, description: 'Other' })],
      logout: [], region: [], account: [sign(), direct(), token()],
      renewal: [expired(), renewed(), token('fresh'), inventory(lamp)],
    }
    const { write, invoke, sessionId } = await writableLamp(
      t, () => { started.resolve(); return late.promise }, ...steps[change]
    )
    const writing = write()
    await Promise.race([started.promise, writing.then(result => assert.fail(JSON.stringify(result)))])
    if (change === 'device') await invoke('get_device', { sessionId, did: lamp.did })
    if (change === 'spec') await invoke('get_spec', { sessionId, model, refresh: true })
    if (change === 'logout') await invoke('logout', { attempt: attempt(2) })
    if (change === 'region') await invoke('set_country', { sessionId, country: 'de' })
    if (change === 'account') await invoke('login', { ...credentials, attempt: attempt(2) })
    if (change === 'renewal') await invoke('get_devices', { sessionId })
    late.resolve(accepted())
    if (['device', 'spec', 'renewal'].includes(change)) assert.deepEqual(await writing, { kind: 'Unknown' })
    else await rejects(writing, 'StaleSession')
  })
}

test('a new view invalidates old tickets without letting a duplicate consume the new one', async (t) => {
  const { write, read } = await writableLamp(t, snapshotReply(), accepted(), snapshotReply(75))
  const { ticket } = (await read()).services[0].properties[0].control
  assert.deepEqual(await write(), { kind: 'Stale' })
  assert.deepEqual(await write({ ticket }), {
    kind: 'Acknowledged', pending: false,
    check: { kind: 'Different', state: { kind: 'Value', value: 75, choice: null } },
  })
})

test('a same-URN label change during readback discards even a matching cloud value', async (t) => {
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  const { write, invoke, sessionId } = await writableLamp(
    t, accepted(), () => { started.resolve(); return late.promise },
    response(index), response({ ...spec, services: [{ ...spec.services[0], description: 'Other' }] })
  )
  const result = write()
  await started.promise
  await invoke('get_spec', { sessionId, model, refresh: true })
  late.resolve(snapshotReply(45))
  assert.deepEqual(await result, { kind: 'Unknown' })
  assert.deepEqual(await write(), { kind: 'Stale' })
})

test('JavaScript values outside the integer domain cannot trigger a set', async (t) => {
  const values = [NaN, Infinity, 37.5, Number.MAX_SAFE_INTEGER + 1, 0, 101, true, '45']
  const { write, read, change } = await writableLamp(t, ...values.slice(1).map(() => snapshotReply()))
  let ticket = change.ticket
  for (const [i, value] of values.entries()) {
    if (i) ticket = (await read()).services[0].properties[0].control.ticket
    assert.deepEqual(await write({ value, ticket }), { kind: 'Invalid' })
  }
})

// Same numeric PIID and AIID, distinct capabilities. The second parameter
// belongs to this service even though it has no standalone access.
const actionSpec = {
  ...spec,
  services: [{
    ...spec.services[0],
    properties: [...spec.services[0].properties, {
      iid: 2, type: 'urn:miot-spec-v2:property:gradual-duration:0000010A:dummy-demo:1',
      format: 'uint8', unit: 'minutes', access: [], 'value-range': [1, 30, 1],
    }],
    actions: [{
      iid: 3, type: 'urn:miot-spec-v2:action:set-brightness:000028F4:dummy-demo:1',
      description: 'Set Brightness', in: [3, 2], out: [],
    }],
  }],
}
const actionAck = () => response({ code: 0, message: 'ok', result: {
  did: 'd1', miid: 0, siid: 2, aiid: 3, code: 0, exe_time: 32, net_cost: 144,
  ot_cost: 25, otlocalts: 1700000000123456, _oa_rpc_cost: 208, withLatency: 0,
} })

test('a partial snapshot preserves readings but grants no actions or writes until recovery', async (t) => {
  const service = actionSpec.services[0]
  const properties = [...service.properties, ...Array.from({ length: 28 }, (_, i) => ({
    ...service.properties[0], iid: 10 + i, type: 'urn:dummy-spec:property:level-' + i + ':000000FF',
    access: ['read'],
  }))]
  const batch = () => response({ code: 0, result: [] })
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory(lamp), response(index),
    response({ ...actionSpec, services: [{ ...service, properties }] }),
    snapshotReply(), batch(), batch(),
    snapshotReply(50), response({ code: 0, result: [] }, [], { 'x-uproxy-status': '503' }),
    snapshotReply(), batch(), batch(), actionAck()
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const read = async () => (await invoke('get_readings', { sessionId, target, refreshSpec: false })).services[0]
  const run = ticket => invoke('invoke_action', { sessionId, invocation: {
    target, siid: 2, aiid: 3, ticket, inputs: [{ piid: 3, value: 45 }, { piid: 2, value: 5 }],
  } })
  const initial = await read()
  const partial = await read()
  assert.equal(calls.filter(c => c.url.endsWith('/miotspec/prop/get')).length, 5)
  assert.equal(partial.properties.length, 29)
  assert.equal(partial.properties[0].state.value, 50)
  assert.ok(partial.properties.slice(14).every(row => row.state.kind === 'Unavailable'))
  assert.equal(partial.actions, undefined)
  assert.equal(partial.properties[0].control, undefined)
  assert.deepEqual(await run(initial.actions[0].ticket), { kind: 'Stale' })
  const recovered = await read()
  assert.ok(recovered.properties[0].control.ticket)
  assert.deepEqual(await run(recovered.actions[0].ticket), { kind: 'Acknowledged' })
  assert.equal(calls.filter(c => c.url.endsWith('/miotspec/action')).length, 1)
})

async function actionLamp(t, ...steps) {
  const { invoke, login, calls } = await fixture(
    t, sign(), renewable(), token(), inventory(lamp), response(index), response(actionSpec), snapshotReply(), ...steps
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const read = () => invoke('get_readings', { sessionId, target, refreshSpec: false })
  const [service] = (await read()).services
  const [action] = service.actions
  const inputs = [{ piid: 3, value: 45 }, { piid: 2, value: 5 }]
  const run = (patch = {}) => invoke('invoke_action', {
    sessionId, invocation: { target, siid: 2, aiid: 3, ticket: action.ticket, inputs, ...patch },
  })
  const change = { target, siid: 2, piid: 3, ticket: service.properties[0].control.ticket, value: 45 }
  const write = () => invoke('set_property', { sessionId, change })
  return { action, calls, change, invoke, read, run, sessionId, write }
}

test('an outage during Retry keeps live values but retires verified actions and controls', async (t) => {
  const { invoke, sessionId, read, run, write, calls } = await actionLamp(
    t,
    response(index),
    new Response(null, { status: 503 }),
    snapshotReply(51),
    snapshotReply(52),
    response(index),
    response(actionSpec),
    snapshotReply(53)
  )
  const retry = () => invoke('get_readings', { sessionId, target, refreshSpec: true })
  for (const [load, expected] of [
    [retry, 51],
    [read, 52],
  ]) {
    const view = await load()
    assert.equal(view.kind, 'Available')
    assert.equal(view.verifySpec, true)
    assert.equal(view.services[0].properties[0].state.value, expected)
    assert.equal(view.services[0].actions, undefined)
    assert.doesNotMatch(JSON.stringify(view), /ticket/)
    assert.deepEqual(await run(), { kind: 'Stale' })
    assert.deepEqual(await write(), { kind: 'Stale' })
  }
  const fresh = await retry()
  assert.equal(fresh.verifySpec, false)
  assert.ok(fresh.services[0].actions[0].ticket)
  assert.ok(fresh.services[0].properties[0].control.ticket)
  assert.equal(calls.length, 14)
})

test('release WASM signs one ordered action and excludes overlapping reads, writes and actions', async (t) => {
  publicStorage(t)
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  const { action, run, read, write, change, calls } = await actionLamp(
    t, () => { started.resolve(); return late.promise }
  )
  assert.deepEqual(action.inputs.map(input => input.piid), [3, 2])
  assert.deepEqual(action.inputs[1].domain, { kind: 'Range', min: 1, max: 30, step: 1 })
  for (const patch of [
    { url: 'https://invalid.example' }, { access: ['write'] }, { target: { ...target, token: 'secret' } },
    { inputs: [{ piid: 3, value: 45, caller: true }] },
  ]) await rejects(run(patch), 'InvalidParams')
  for (const patch of [{ ticket: change.ticket }, { aiid: 1 }, { siid: 1 }, { target: { ...target, specType: null } }]) {
    assert.deepEqual(await run(patch), { kind: 'Stale' })
  }
  const sent = run()
  await Promise.race([started.promise, sent.then(result => assert.fail(JSON.stringify(result)))])
  for (const other of [run, write, read]) assert.deepEqual(await other(), { kind: 'Busy' })
  late.resolve(actionAck())
  assert.deepEqual(await sent, { kind: 'Acknowledged' })
  for (const other of [run, write]) assert.deepEqual(await other(), { kind: 'Stale' })
  const call = calls.at(-1)
  assert.equal(call.url, 'http://localhost:1304/app/miotspec/action')
  assert.equal(call.method, 'POST')
  assert.equal(call.target, 'https://us.api.io.mi.com')
  assert.match(call.overrides.Cookie, /serviceToken=sample-token;/)
  assert.deepEqual([...call.fields.keys()], ['_nonce', 'data', 'signature'])
  assert.deepEqual(JSON.parse(call.fields.get('data')), { params: { did: 'd1', siid: 2, aiid: 3, in: [45, 5] } })
  const stored = JSON.stringify(await records(store => store.getAll()))
  assert.ok(!stored.includes(action.ticket))
  assert.doesNotMatch(stored, /dummy-token|sample-token|d1"|ticket|:45[,}]/)
})

test('WASM rejects non-integer action values and delayed duplicates cannot consume a new ticket', async (t) => {
  const values = [0, false, true, '5', NaN, Infinity, -Infinity, 1.5, 31, Number.MAX_SAFE_INTEGER + 1]
  const { read, run } = await actionLamp(t, ...values.map(() => snapshotReply()), actionAck())
  let ticket
  for (const value of values) {
    const inputs = [{ piid: 3, value: 50 }, { piid: 2, value }]
    assert.deepEqual(await run(ticket ? { ticket, inputs } : { inputs }), { kind: 'Invalid' })
    ticket = (await read()).services[0].actions[0].ticket
    assert.deepEqual(await run(), { kind: 'Stale' })
  }
  assert.deepEqual(await run({ ticket }), { kind: 'Acknowledged' })
})

for (const end of ['expiry', 'redirect', 'lost', 'device', 'account', 'spec', 'region', 'renewal']) {
  test(`action after ${end} never replays or publishes a stale acknowledgement`, async (t) => {
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    const steps = {
      expiry: [renewed(), token('fresh'), inventory(lamp)], redirect: [], lost: [],
      device: [inventory()], account: [sign(), direct(), token()],
      spec: [response(index), response(actionSpec)], region: [],
      renewal: [expired(), renewed(), token('fresh'), inventory(lamp)],
    }
    const { run, invoke, calls, sessionId } = await actionLamp(
      t, () => { started.resolve(); return late.promise }, ...steps[end]
    )
    const sent = run()
    await Promise.race([started.promise, sent.then(result => assert.fail(JSON.stringify(result)))])
    if (end === 'device') await invoke('get_device', { sessionId, did: lamp.did })
    if (end === 'account') await invoke('login', { ...credentials, attempt: attempt(2) })
    if (end === 'spec') await invoke('get_spec', { sessionId, model, refresh: true })
    if (end === 'region') await invoke('set_country', { sessionId, country: 'de' })
    if (end === 'renewal') await invoke('get_devices', { sessionId })
    if (end === 'lost') late.reject(new Error('private'))
    else if (end === 'redirect') late.resolve(redirect('https://invalid.example/private'))
    else late.resolve(end === 'expiry' ? expired() : actionAck())
    if (end === 'account' || end === 'region') await rejects(sent, 'StaleSession')
    else {
      assert.deepEqual(await sent, { kind: end === 'expiry' ? 'Renewed' : 'Unknown' })
      assert.deepEqual(await run(), { kind: 'Stale' })
    }
    assert.equal(calls.filter(c => c.url.endsWith('/miotspec/action')).length, 1)
  })
}

for (const proxied of [false, true]) {
  test('restored action metadata needs verification and rollback retires the view, proxied=' + proxied, async (t) => {
    publicStorage(t)
    let mono = 60_000
    t.mock.method(performance, 'now', () => mono)
    const outage = () => new Response(null,
      proxied ? { status: 200, headers: { 'x-uproxy-status': '503' } } : { status: 503 }
    )
    const { action } = await actionLamp(t,
      sign(), direct(), token(), inventory(lamp),
      outage(), snapshotReply(), outage(), snapshotReply(), snapshotReply(),
      // The registry comes back while the spec is offline, then fails again.
      response(index), outage(), snapshotReply(), outage(), snapshotReply(),
      response(index), response(actionSpec), snapshotReply()
    )
    const browser = new Browser()
    t.after(() => browser.free())
    await browser.invoke({ command: 'frontend_ready' })
    const { id: sessionId } = await browser.invoke({ command: 'login', ...credentials, attempt: attempt() })
    await browser.invoke({ command: 'get_devices', sessionId })
    const read = refreshSpec => dispatch(browser, { command: 'get_readings', sessionId, target, refreshSpec })
    const run = ticket => dispatch(browser, {
      command: 'invoke_action', sessionId,
      invocation: { target, siid: 2, aiid: 3, ticket, inputs: [{ piid: 3, value: 45 }, { piid: 2, value: 5 }] },
    })
    for (const manual of [false, true, false, true, true]) {
      const restored = await read(manual)
      assert.equal(restored.verifySpec, true)
      assert.equal(restored.services[0].actions, undefined)
      assert.equal(restored.services[0].properties[0].state.kind, 'Value')
      assert.equal(restored.services[0].properties[0].control, undefined)
    }
    assert.deepEqual(await run(action.ticket), { kind: 'Stale' })
    const { ticket } = (await read(true)).services[0].actions[0]
    assert.notEqual(ticket, action.ticket)
    mono--
    assert.deepEqual(await run(ticket), { kind: 'Stale' })
    mono++
    assert.deepEqual(await run(ticket), { kind: 'Stale' })
  })
}

// Synthetic signed cloud RPCs. See miio/src/tests/e2e_yeelight.rs for the
// corresponding HTTP transcripts and the distinction between miIO and LAN.
const color5 = { ...lamp, model: 'yeelink.light.color5', spec_type: undefined }
const lightReply = (...result) => response({ code: 0, message: 'ok', result })
const rpcData = calls => calls.filter(c => c.url.endsWith('/home/rpc/d1')).map(c => {
  assert.equal(c.target, 'https://us.api.io.mi.com')
  assert.equal(c.method, 'POST')
  assert.equal(Buffer.from(c.fields.get('signature'), 'base64').length, 32)
  return JSON.parse(c.fields.get('data'))
})

async function yeelight(t, device, ...steps) {
  const { invoke, login, calls } = await fixture(
    t, sign(), renewable(), token(), inventory(device), ...steps
  )
  const { id: sessionId } = await login().result
  const target = { did: device.did, model: device.model }
  const read = () => invoke('read_lan_control', { sessionId, target })
  assert.deepEqual(await read(), { kind: 'Stale' })
  const [card] = await invoke('get_devices', { sessionId })
  assert.equal(card.lanControl, true)
  const readings = () => invoke('get_readings', { sessionId, target, refreshSpec: false })
  const write = (ticket, value, field = 'Lan', patch = {}) =>
    invoke('set_light', { sessionId, change: { target, field, ticket, value, ...patch } })
  return { invoke, sessionId, calls, read, readings, write }
}

for (const command of ['get_devices', 'get_device', 'call_device']) {
  test(command + ' changes the revision between a sibling’s readings and LAN query', async (t) => {
    const sibling = { ...lamp, did: 'd2' }
    const { browser, login, calls } = await fixture(t,
      sign(), renewable(), token(), inventory(color5, sibling),
      response(index), lightReply('on', '64', '4000', '65280'),
      expired(), renewed(), token('fresh'), inventory(color5, sibling), lightReply('0')
    )
    const session = await login().result
    const sessionId = session.id
    const target = { did: color5.did, model: color5.model }
    const list = await browser.invoke({ command: 'get_devices', sessionId })
    const first = await browser.invoke({ command: 'get_readings', sessionId, target, refreshSpec: false })
    const other = await browser.invoke({
      command, sessionId,
      ...(command !== 'get_devices' ? { did: sibling.did } : {}),
      ...(command === 'call_device' ? { method: 'test', raw: draft(list.inventory.devices[1]) } : {}),
    })
    const lan = await browser.invoke({ command: 'read_lan_control', sessionId, target })
    assert.deepEqual(first.session, session)
    assert.ok(first.result.Ok.lights[0].control.ticket)
    assert.deepEqual(other.session, { ...session, revision: 1 })
    assert.deepEqual(lan.session, other.session)
    assert.ok(lan.result.Ok.ticket)
    if (command === 'call_device') {
      assert.deepEqual(other.result, { Err: { kind: 'CommandInterrupted' } })
      assert.equal(calls.filter(c => c.url.endsWith('/rpc/d2')).length, 1)
    }
    assert.equal(other.inventory.devices.length, 2)
    assert.notEqual(other.inventory.devices[0].rowRef, list.inventory.devices[0].rowRef)
  })
}

test('mixed snapshots rotate MIoT tickets only on a settled match and retire legacy RGB', async (t) => {
  const type = 'urn:miot-spec-v2:device:light:0000A001:yeelink-color5:1'
  const brightness = { ...spec.services[0].properties[0], iid: 2,
    type: 'urn:miot-spec-v2:property:brightness:0000000D:yeelink-color5:1' }
  const service = { iid: 2, type: 'urn:miot-spec-v2:service:light:00007802:yeelink-color5:1',
    properties: [brightness] }
  const row = (value, code = 0) => response({ code: 0, result: [{ ...reading, piid: 2, value, code }] })
  const { invoke, sessionId, readings, write, calls } = await yeelight(t, color5,
    response({ instances: [{ model: color5.model, type, version: 1 }] }),
    response({ type, services: [service] }), row(45), lightReply('on', '4000', '65280'),
    row(),
    row(55),
    row(undefined, 1),
    row(65),
    new Response(null, { status: 503 }),
    row(67)
  )
  const target = { did: color5.did, model: color5.model }
  const apply = (ticket, value) => invoke('set_property', {
    sessionId, change: { target, siid: 2, piid: 2, ticket, value },
  })
  const { lights, services } = await readings()
  const rgb = lights.find(light => light.field === 'Rgb').control.ticket
  const first = services[0].properties[0].control.ticket
  const { check } = await apply(first, 55)
  assert.equal(typeof check.ticket, 'string')
  assert.notEqual(check.ticket, first)
  assert.deepEqual(await write(rgb, 1, 'Rgb'), { kind: 'Stale' })
  const pending = await apply(check.ticket, 65)
  assert.equal(pending.pending, true)
  assert.equal(pending.check.kind, 'Matched')
  assert.equal(pending.check.ticket, undefined)
  assert.deepEqual(await apply(check.ticket, 75), { kind: 'Stale' })
  const fallback = await invoke('get_readings', { sessionId, target, refreshSpec: true })
  assert.equal(fallback.verifySpec, true)
  assert.equal(fallback.services[0].properties[0].state.value, 67)
  assert.equal(fallback.lights, undefined)
  assert.doesNotMatch(JSON.stringify(fallback), /ticket/)
  assert.deepEqual(await write(rgb, 1, 'Rgb'), { kind: 'Stale' })
  assert.deepEqual(rpcData(calls), [{ method: 'get_prop', params: ['power', 'ct', 'rgb'] }])
})

test('classic Wi-Fi LAN reads grant only the exact device and never add lighting controls', async (t) => {
  const classic = { ...color5, model: 'yeelink.light.mono4' }
  const { calls, read, readings, write } = await yeelight(t, classic,
    response(index), lightReply(''), lightReply('1', '0'), lightReply('1'),
    lightReply('ok'), lightReply('0')
  )
  assert.deepEqual(await readings(), { kind: 'NoSpec' })
  assert.deepEqual(rpcData(calls), [])
  assert.deepEqual(await read(), { kind: 'Unavailable' })
  assert.deepEqual(await read(), { kind: 'Unavailable' })
  assert.deepEqual(await write('forged', false), { kind: 'Stale' })
  const { ticket } = await read()
  assert.deepEqual(await write(ticket, false, 'Power'), { kind: 'Stale' })
  assert.equal((await write(ticket, false)).check.kind, 'Matched')
  const get = { method: 'get_prop', params: ['lan_ctrl'] }
  assert.deepEqual(rpcData(calls), [
    get, get, get, { method: 'set_ps', params: ['cfg_lan_ctrl', '0'] }, get,
  ])
})

test('group identity from inventory blocks direct commands and strips private data', async (t) => {
  const extra = { member_list: { status: '1', member_ship: { 'private-member': '1' } } }
  const group = { ...color5, model: 'mijia.light.group3', did: 'group.42', extra }
  const disguised = { ...color5, did: 12345, pid: 17, extra, lanControl: true }
  const instance = { ...index.instances[0], model: color5.model }
  const memberList = { iid: 4, type: 'urn:dummy-spec:property:members:00000004',
    format: 'string', access: ['read'] }
  const service = spec.services[0]
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory(group, disguised),
    response({ instances: [instance] }),
    response({ ...spec, services: [{ ...service, properties: [...service.properties, memberList] }] }),
    response({ code: 0, result: [
      { ...reading, did: '12345' },
      { ...reading, did: '12345', piid: 4, value: 'private-member' },
    ] })
  )
  const { id: sessionId } = await login().result
  const cards = await invoke('get_devices', { sessionId })
  assert.deepEqual(cards.map(d => [d.did, d.pid]), [['group.42', '0'], ['12345', '17']])
  assert.doesNotMatch(JSON.stringify(cards), /dummy-token|private-member|member_list|lanControl/)
  for (const { did, model } of cards) {
    const target = { did, model }
    const args = { sessionId, target }
    const change = { target, ticket: 'forged', value: false }
    const stale = { kind: 'Stale' }
    await rejects(invoke('call_device', { sessionId, raw: draft(cards.find(d => d.did === did)), method: 'set_power' }), 'RawUnavailable')
    assert.deepEqual(await invoke('read_lan_control', args), stale)
    for (const field of ['Lan', 'Power']) {
      assert.deepEqual(await invoke('set_light', { sessionId, change: { ...change, field } }), stale)
    }
    assert.deepEqual(await invoke('set_property', {
      sessionId, change: { ...change, siid: 2, piid: 3, value: 50 },
    }), stale)
    assert.deepEqual(await invoke('invoke_action', {
      sessionId, invocation: { target, ticket: 'forged', siid: 2, aiid: 1, inputs: [] },
    }), stale)
  }
  assert.equal(calls.length, 4)
  const target = { did: '12345', model: color5.model }
  assert.equal((await invoke('get_spec', { sessionId, model: target.model })).urn, specType)
  const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
  assert.equal(view.services[0].properties[0].state.value, 75)
  assert.doesNotMatch(JSON.stringify(view), /ticket|private-member|lights|actions|control/)
  assert.deepEqual(JSON.parse(calls.at(-1).fields.get('data')).params, [
    { did: '12345', siid: 2, piid: 3 },
  ])
})

test('LAN inventory ignores lookalikes and injected flags before any RPC', async (t) => {
  const devices = ['', 'virtual', 'mono4.extra', 'mb1grp'].map((suffix, i) => ({
    ...color5, did: 'd' + i, model: 'yeelink.light.' + suffix, lanControl: true,
  }))
  devices.push({ ...color5, did: 'mesh', pid: 6, lanControl: true })
  const { invoke, login } = await fixture(t, sign(), direct(), token(), inventory(...devices))
  const { id: sessionId } = await login().result
  const cards = await invoke('get_devices', { sessionId })
  assert.equal(cards.length, devices.length)
  for (const { did, model, lanControl } of cards) {
    assert.equal(lanControl, undefined)
    assert.deepEqual(await invoke('read_lan_control', { sessionId, target: { did, model } }),
      { kind: 'Unavailable' })
  }
})

test('an unfamiliar Wi-Fi light needs a valid LAN report, even after a previous grant', async (t) => {
  const device = { ...color5, model: 'yeelink.light.future', pid: 8 }
  const { read, write, calls } = await yeelight(t, device,
    lightReply(''), lightReply('1'), response({ code: -1, result: ['0'] }), lightReply('0')
  )
  assert.deepEqual(await read(), { kind: 'Unavailable' })
  const { enabled, ticket } = await read()
  assert.equal(enabled, true)
  assert.deepEqual(await read(), { kind: 'Unavailable' })
  assert.deepEqual(await write(ticket, false), { kind: 'Stale' })
  assert.equal((await read()).enabled, false)
  assert.deepEqual(rpcData(calls), Array(4).fill({ method: 'get_prop', params: ['lan_ctrl'] }))
})

test('LAN settings use a single signed write, fresh grant and bounded verification', async (t) => {
  const started = Promise.withResolvers()
  const delayed = Promise.withResolvers()
  const { read, readings, write, calls } = await yeelight(t, color5,
    lightReply(false), lightReply('0'),
    () => { started.resolve(); return delayed.promise },
    lightReply('1'), lightReply('ok'), lightReply('private')
  )
  assert.deepEqual(await read(), { kind: 'Unavailable' })
  const { enabled, ticket } = await read()
  assert.equal(enabled, false)
  await rejects(write(ticket, true, 'Lan', { method: 'toggle' }), 'InvalidParams')
  assert.deepEqual(await write(ticket, true, 'Power'), { kind: 'Stale' })
  const applying = write(ticket, true)
  await Promise.race([started.promise, applying.then(() => assert.fail('missing write'))])
  assert.deepEqual(await read(), { kind: 'Busy' })
  assert.deepEqual(await readings(), { kind: 'Busy' })
  assert.deepEqual(await write(ticket, true), { kind: 'Busy' })
  delayed.resolve(lightReply('ok'))
  const { check } = await applying
  assert.equal(check.kind, 'Matched')
  assert.equal(check.state.value, true)
  assert.notEqual(check.ticket, ticket)
  assert.deepEqual(await write(ticket, true), { kind: 'Stale' })
  assert.deepEqual(await write(check.ticket, false), {
    kind: 'Acknowledged', pending: false, check: { kind: 'Unavailable' },
  })
  assert.deepEqual(await write(check.ticket, false), { kind: 'Stale' })
  const get = { method: 'get_prop', params: ['lan_ctrl'] }
  assert.deepEqual(rpcData(calls), [
    get, get, { method: 'set_ps', params: ['cfg_lan_ctrl', '1'] }, get,
    { method: 'set_ps', params: ['cfg_lan_ctrl', '0'] }, get,
  ])
})

test('Lamp15 background uses integer RGB, no HSV or aggregate switch, no replay on renewal', async (t) => {
  const device = { ...color5, model: 'yeelink.light.lamp15' }
  const state = () => lightReply('off', '50', '5000', 'on', '22', '3500', '65280')
  const { calls, readings, write } = await yeelight(t, device, response(index),
    state(), state(), lightReply('ok'), expired(), renewed(), token('fresh'), inventory(device)
  )
  const first = await readings()
  assert.equal(first.lights[0].state.value, false)
  assert.equal(first.lights[1].control, undefined)
  assert.equal(first.lights[3].state.value, true)
  const apply = (ticket, value) => write(ticket, value, 'BackgroundRgb')
  assert.deepEqual(await apply(first.lights[6].control.ticket, '16711680'), { kind: 'Invalid' })
  const { lights } = await readings()
  const { ticket } = lights[6].control
  await rejects(write(ticket, 0, 'BackgroundHsv'), 'InvalidParams')
  assert.deepEqual(await apply(ticket, 16711680), {
    kind: 'Acknowledged', pending: false, check: { kind: 'Renewed' },
  })
  assert.deepEqual(await apply(ticket, 16711680), { kind: 'Stale' })
  const get = {
    method: 'get_prop', params: ['main_power', 'bright', 'ct', 'bg_power', 'bg_bright', 'bg_ct', 'bg_rgb'],
  }
  assert.deepEqual(rpcData(calls), [
    get, get, { method: 'bg_set_rgb', params: [16711680, 'smooth', 300] },
    { method: 'get_prop', params: ['bg_rgb'] },
  ])
})

for (const end of ['renewal', 'inventory', 'region', 'ambiguous']) {
  test('LAN write never falls back or starts a stale check after ' + end, async (t) => {
    const started = Promise.withResolvers()
    const delayed = Promise.withResolvers()
    const steps = {
      renewal: [renewed(), token('fresh'), inventory(color5)],
      inventory: [inventory(color5)], region: [], ambiguous: [],
    }
    const { read, write, calls, sessionId, invoke } = await yeelight(
      t, color5, lightReply('1'), () => { started.resolve(); return delayed.promise }, ...steps[end]
    )
    const { ticket } = await read()
    const applying = write(ticket, false)
    await Promise.race([started.promise, applying.then(() => assert.fail('missing write'))])
    if (end === 'inventory') await invoke('get_devices', { sessionId })
    if (end === 'region') await invoke('set_country', { sessionId, country: 'de' })
    if (end === 'renewal') delayed.resolve(expired())
    else if (end === 'ambiguous') delayed.resolve(lightReply('ok', 'private'))
    else delayed.resolve(lightReply('ok'))
    if (end === 'region') await rejects(applying, 'StaleSession')
    else {
      assert.deepEqual(await applying, { kind: end === 'renewal' ? 'Renewed' : 'Unknown' })
      assert.deepEqual(await write(ticket, false), { kind: 'Stale' })
    }
    assert.deepEqual(rpcData(calls), [
      { method: 'get_prop', params: ['lan_ctrl'] },
      { method: 'set_ps', params: ['cfg_lan_ctrl', '0'] },
    ])
  })
}

test('raw drafts require a unique, current individual row and the original revision', async (t) => {
  const sibling = { ...lamp, did: 'd2' }
  const { invoke, login, calls } = await fixture(t,
    sign(), renewable(), token(), inventory(lamp, sibling),
    inventory(), inventory(lamp, lamp), inventory(lamp), expired(), renewed(), token('fresh'),
    inventory(lamp, sibling), inventory(lamp), response({ result: ['on'] })
  )
  const { id: sessionId } = await login().result
  const list = () => invoke('get_devices', { sessionId })
  const one = (did) => invoke('get_device', { sessionId, did })
  const send = (raw) => invoke('call_device', { sessionId, raw, method: 'get_prop' })
  const [first] = await list()
  const raw = draft(first)
  for (const target of [{ ...raw.target, model: 'other' }, { ...raw.target, specType: undefined }]) {
    await rejects(send({ ...raw, target }), 'RawUnavailable')
  }
  await one(lamp.did)
  await rejects(send(raw), 'RawUnavailable')
  const duplicate = await one(lamp.did)
  assert.equal(duplicate.length, 2)
  await rejects(send(raw), 'RawUnavailable')
  const [next] = await one(lamp.did)
  await rejects(send(raw), 'RawUnavailable')
  await one(sibling.did)
  await rejects(send(draft(next, 1)), 'RawUnavailable')
  assert.equal(calls.filter(c => c.url.includes('/rpc/')).length, 0)
  // Reopen the renewed card with its own row and revision.
  const current = await invoke('get_devices', { sessionId })
  await rejects(send(draft(current[0], 0)), 'RawUnavailable')
  assert.deepEqual(await send(draft(current[0], 1)), ['on'])
  assert.equal(calls.filter(c => c.url.includes('/rpc/')).length, 1)
})

test('duplicate service captions still bind each generic ticket to its own address', async t => {
  const model = 'sample.station.alpine'
  const type = 'urn:miot-spec-v2:device:station:0000ABCD:sample-alpine:3'
  const target = { did: lamp.did, model, specType: type }
  const services = [{
    iid: 71, type: 'urn:miot-spec-v2:service:meter:000078EF:sample-alpine:2',
    properties: [
      { iid: 8, type: 'urn:miot-spec-v2:property:remaining:00000A01', format: 'uint16',
        unit: 'hours', 'value-range': [1, 101, 5], access: ['read'] },
      { iid: 2, type: 'urn:miot-spec-v2:property:stage:00000A02', format: 'uint8',
        'value-list': [{ value: 9, description: '静音' }, { value: 2, description: '快速' }],
        access: ['read', 'write'] },
      { iid: 5, type: 'urn:miot-spec-v2:property:level:00000A03', format: 'uint8',
        unit: 'percentage', 'value-range': [0, 100, 1], access: ['read', 'write'] },
      { iid: 1, type: 'urn:vendor-spec:property:active:00000A10', format: 'bool', access: ['read'] },
    ],
  }, {
    iid: 4, type: 'urn:miot-spec-v2:service:meter:000078EF:sample-alpine:2',
    properties: [{ iid: 2, type: 'urn:miot-spec-v2:property:active:00000A10',
      format: 'bool', access: ['read', 'write'] }],
  }]
  const result = [[4, 2, false], [71, 5, 0], [71, 2, 9], [71, 8, 11], [71, 1, true]]
    .map(([siid, piid, value]) => ({ ...reading, siid, piid, value }))
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory({ ...lamp, model, spec_type: type }),
    response({ instances: [{ model, type, version: 3 }] }), response({ type, services }),
    response({ code: 0, result })
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
  const rows = view.services.flatMap(s => s.properties)
  assert.deepEqual(rows.map(r => r.detail), ['ReadOnly', 'Choice', 'Range', undefined, 'Toggle'])
  assert.equal(rows[1].state.choice, '静音')
  assert.ok(rows.every(r => !r.hint))
  assert.deepEqual(rows.map(r => r.control?.domain.kind), [undefined, 'Choice', 'Range', undefined, 'Toggle'])
  const change = { target, siid: 71, piid: 2, ticket: rows[4].control.ticket, value: 2 }
  assert.deepEqual(await invoke('set_property', { sessionId, change }), { kind: 'Stale' })
  assert.equal(calls.length, 7)
})

test('panel settings send one typed cloud property after exact keyed preflight', async t => {
  const spec = JSON.parse(await readFile(new URL(
    '../../src-tauri/miio/src/tests/e2e_miot/readings/settings.json', import.meta.url)))
  const vendor = JSON.parse(await readFile(new URL(
    '../../src-tauri/miio/src/tests/e2e_miot/readings/vendor-settings.json', import.meta.url)))
  spec.services.push(...vendor.services)
  const model = 'new.station.other'
  const target = { did: 'd1', model, specType: spec.type }
  const result = [
    [71, 29, 9], [71, 37, 10], [71, 6, true], [19, 4, 25], [71, 4, true], [19, 17, false],
    [83, 27, 12], [83, 23, 9], [83, 17, false],
  ].map(([siid, piid, value]) => ({ ...reading, siid, piid, value }))
  const cases = [
    [71, 29, 2, 6], [71, 4, false, 6], [71, 37, 13, 6], [19, 4, 30, 17],
    [83, 17, true], [83, 23, 2], [83, 27, 35],
  ]
  const ok = result => response({ code: 0, result })
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory({ ...lamp, model, spec_type: spec.type }),
    response({ instances: [{ model, type: spec.type, version: 3 }] }), response(spec),
    ...cases.flatMap(([siid, piid, value, peer]) => [
      ok(result), ok(result.filter(r => r.siid === siid && [piid, peer].includes(r.piid))),
      ok([{ did: 'd1', siid, piid, code: 0 }]), ok([{ ...reading, siid, piid, value }]),
    ])
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  for (const [siid, piid, value, peer] of cases) {
    const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
    const service = view.services.find(s => s.siid === siid)
    const row = service.properties.find(r => r.piid === piid)
    if (siid === 83) {
      assert.ok(row.control.vendor)
      assert.equal(service.label, 'status panel')
      assert.equal(row.label, { 17: 'quiet alert', 23: 'style', 27: 'delay' }[piid])
    }
    assert.ok(row.control.setting)
    const ticket = row.control.ticket
    const change = { target, siid, piid, ticket, value }
    const write = patch => invoke('set_property', { sessionId, change: { ...change, ...patch } })
    assert.deepEqual(await write({ siid: 33 }), { kind: 'Stale' })
    const { check } = await write()
    assert.equal(check.kind, 'Matched')
    assert.equal(check.ticket, undefined)
    assert.deepEqual(await write(), { kind: 'Stale' })
    const item = { did: 'd1', siid, piid }
    const keys = peer ? [{ ...item, piid: peer }, item] : [item]
    assert.deepEqual(calls.slice(-3).map(c => [new URL(c.url).pathname, JSON.parse(c.fields.get('data'))]), [
      ['/app/miotspec/prop/get', { datasource: 1, params: keys }],
      ['/app/miotspec/prop/set', { params: [{ ...item, value }] }],
      ['/app/miotspec/prop/get', { datasource: 1, params: [item] }],
    ])
  }
  assert.equal(calls.filter(c => c.url.endsWith('/prop/set')).length, cases.length)
})

test('a single listed mode is evidence only and must survive cloud preflight', async t => {
  const model = 'unseen.console.z'
  const type = 'urn:miot-spec-v2:device:console:0000ABCD:demo-z:4:0000C808'
  const target = { did: 'd1', model, specType: type }
  const spec = { type, services: [{
    iid: 33, type: 'urn:miot-spec-v2:service:palette:00007F91:demo-z:2:0000C808',
    properties: [
      { iid: 8, type: 'urn:miot-spec-v2:property:mode:00000008:demo-z:1',
        format: 'uint8', access: ['read', 'write'], 'value-list': [{ value: 3, description: '自动' }] },
      { iid: 42, type: 'urn:miot-spec-v2:property:chime:00000A19:demo-z:1',
        format: 'bool', access: ['read', 'write'] },
    ],
  }] }
  const result = mode => response({ code: 0, result: [
    { ...reading, siid: 33, piid: 42, value: false },
    { ...reading, siid: 33, piid: 8, value: mode },
  ] })
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory({ ...lamp, model, spec_type: type }),
    response({ instances: [{ model, type, version: 4 }] }), response(spec), result(3), result(4)
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
  const [mode, chime] = view.services[0].properties
  assert.equal(mode.control, undefined)
  assert.equal(chime.control.setting, true)
  const change = { target, siid: 33, piid: 42, ticket: chime.control.ticket, value: true }
  assert.deepEqual(await invoke('set_property', { sessionId, change }), { kind: 'Stale' })
  assert.deepEqual(await invoke('set_property', { sessionId, change }), { kind: 'Stale' })
  assert.equal(calls.filter(c => c.url.endsWith('/prop/set')).length, 0)
  assert.deepEqual(JSON.parse(calls.at(-1).fields.get('data')).params, [
    { did: 'd1', siid: 33, piid: 8 }, { did: 'd1', siid: 33, piid: 42 },
  ])
})

test('optional Wi-Fi telemetry does not block QR verification or refresh of a sibling', async (t) => {
  const first = { ...lamp, rssi: -60 }
  const other = { ...lamp, did: 'd2', isOnline: false, rssi: undefined, bssid: null }
  const { invoke } = await fixture(
    t, ticket(), direct(), token(), inventory(first, other),
    inventory(first, { ...other, rssi: '-60', bssid: {} }),
    inventory(first, { ...other, uid: null })
  )
  const { id: sessionId } = await qrLogin(invoke)
  const rows = await invoke('get_devices', { sessionId })
  assert.deepEqual(rows.map(row => row.did), ['d1', 'd2'])
  assert.equal(rows[0].rssi, -60)
  assert.equal('rssi' in rows[1], false)
  assert.equal('bssid' in rows[1], false)
  const refreshed = await invoke('get_device', { sessionId, did: 'd1' })
  assert.deepEqual(refreshed.map(row => row.did), ['d1'])
  await rejects(invoke('get_devices', { sessionId }), 'RequestFailed')
})

test('localized fan lists and time settings send exact codes and unscaled numbers', async t => {
  const spec = JSON.parse(await readFile(new URL(
    '../../src-tauri/miio/src/tests/e2e_miot/readings/localized-fan.json', import.meta.url)))
  const model = 'demo.fan.locales'
  const target = { did: 'd1', model, specType: spec.type }
  const readings = [
    [2, 1, true], [2, 9, 17], [2, 7, 1], [11, 10, 9], [11, 14, 25], [11, 15, 1],
  ].map(([siid, piid, value]) => ({ ...reading, siid, piid, value }))
  const cases = [
    [2, 9, 0, 1, '強風'], [2, 7, 2, 0, '睡眠'], [11, 10, 3, 60, '60°'],
    [11, 14, 1025, 1000, null], [11, 15, 9, 8, null],
  ]
  const ok = result => response({ code: 0, result })
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory({ ...lamp, model, spec_type: spec.type }),
    response({ instances: [{ model, type: spec.type, version: 1 }] }), response(spec),
    ...cases.flatMap(([siid, piid, value]) => [
      ok(readings), ok(readings),
      ...(siid === 11 ? [ok(readings.filter(r => r.siid === siid && r.piid === piid))] : []),
      ok([{ did: 'd1', siid, piid, code: 0 }]), ok([{ ...reading, siid, piid, value }]),
    ])
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  for (const [siid, piid, value, invalid, choice] of cases) {
    const read = async () => {
      const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
      const service = view.services.find(s => s.siid === siid)
      const row = service.properties.find(p => p.piid === piid)
      if (siid === 11) assert.equal(service.label, '预约、勿扰相关')
      if (!choice) assert.equal(row.unit, piid === 14 ? 'ms' : 'weeks')
      const ticket = row.control.ticket
      return value => invoke('set_property', { sessionId, change: { target, siid, piid, ticket, value } })
    }
    const reject = await read()
    assert.deepEqual(await reject(invalid), { kind: 'Invalid' })
    const send = await read()
    const { check } = await send(value)
    assert.equal(check.kind, 'Matched')
    assert.deepEqual(check.state, { kind: 'Value', value, choice })
    assert.deepEqual(await send(value), { kind: 'Stale' })
    assert.ok(calls.at(-2).url.endsWith('/prop/set'))
    assert.deepEqual(JSON.parse(calls.at(-2).fields.get('data')), {
      params: [{ did: 'd1', siid, piid, value }],
    })
  }
  assert.equal(calls.filter(c => c.url.endsWith('/prop/set')).length, cases.length)
})

test('signed and fractional settings use exact numeric grids on the browser bridge', async t => {
  const spec = JSON.parse(await readFile(new URL(
    '../../src-tauri/miio/src/tests/e2e_miot/readings/numbers.json', import.meta.url)))
  const model = 'demo.station.numbers'
  const target = { did: 'd1', model, specType: spec.type }
  const rows = [
    [2, 1, true], [2, 3, 16], [8, 2, -23], [6, 1, 2], [6, 4, -0.25],
  ].map(([siid, piid, value]) => ({ ...reading, siid, piid, value }))
  const cases = [[2, 3, 16.5, 16], [8, 2, -22, -22.5], [6, 1, 2.012, 2.01],
    [6, 4, 0.25, 0], [6, 4, 0.75, 0.25000000000000006]]
  const ok = result => response({ code: 0, result })
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory({ ...lamp, model, spec_type: spec.type }),
    response({ instances: [{ model, type: spec.type, version: 1 }] }), response(spec),
    ...cases.flatMap(([siid, piid, value]) => [
      ok(rows), ok(rows), ok(rows.filter(r => r.siid === siid && (siid === 2 || r.piid === piid))),
      ok([{ did: 'd1', siid, piid, code: 0 }]), ok([{ ...reading, siid, piid, value }]),
    ])
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  for (const [siid, piid, value, invalid] of cases) {
    const read = async () => {
      const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
      const row = view.services.find(s => s.siid === siid).properties.find(p => p.piid === piid)
      assert.equal(row.control.domain.kind, 'Range')
      const { ticket } = row.control
      return value => invoke('set_property', { sessionId, change: { target, siid, piid, ticket, value } })
    }
    const reject = await read()
    assert.deepEqual(await reject(invalid), { kind: 'Invalid' })
    const send = await read()
    assert.equal((await send(value)).check.kind, 'Matched')
    assert.deepEqual(await send(value), { kind: 'Stale' })
    assert.deepEqual(JSON.parse(calls.at(-2).fields.get('data')), {
      params: [{ did: 'd1', siid, piid, value }],
    })
  }
  assert.equal(calls.filter(c => c.url.endsWith('/prop/set')).length, cases.length)
})

test('pinned generic cloud actions retain service-local signatures and never replay', async t => {
  const spec = JSON.parse(await readFile(new URL(
    '../../src-tauri/miio/src/tests/e2e_miot/readings/generic-actions.json', import.meta.url)))
  const model = 'unseen.station.north'
  const target = { did: lamp.did, model, specType: spec.type }
  const cases = [[13, 6, [[1, -10]]], [7, 6, [[17, 45], [1, 3]]], [7, 4, []]]
  const { calls, invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory({ ...lamp, model, spec_type: spec.type }),
    response({ instances: [{ model, type: spec.type, version: 2 }] }), response(spec),
    ...cases.map(([siid, aiid]) => response({ code: 0, result: { did: lamp.did, siid, aiid, code: 0 } }))
  )
  const { id: sessionId } = await login().result
  await invoke('get_devices', { sessionId })
  for (const [siid, aiid, args] of cases) {
    const read = async () => {
      const view = await invoke('get_readings', { sessionId, target, refreshSpec: false })
      assert.equal(view.unavailableActions, 1)
      const action = view.services.find(s => s.siid === siid).actions.find(a => a.aiid === aiid)
      assert.equal(action.kind, 'Generic')
      const { ticket } = action
      return input => invoke('invoke_action', { sessionId, invocation: {
        target, siid, aiid, ticket, inputs: input.map(([piid, value]) => ({ piid, value })),
      } })
    }
    const reject = await read()
    assert.deepEqual(await reject(args.length === 2 ? args.toReversed() : [[1, -11]]), { kind: 'Invalid' })
    const send = await read()
    assert.deepEqual(await send(args), { kind: 'Acknowledged' })
    assert.deepEqual(await send(args), { kind: 'Stale' })
    assert.deepEqual(JSON.parse(calls.at(-1).fields.get('data')), {
      params: { did: lamp.did, siid, aiid, in: args.map(a => a[1]) },
    })
  }
  assert.equal(calls.filter(c => c.url.endsWith('/miotspec/action')).length, cases.length)
})

test('stopping a cloud reply releases only that attempt and permits a new raw command', async (t) => {
  const late = Promise.withResolvers()
  const started = Promise.withResolvers()
  const { invoke, login } = await fixture(
    t, sign(), direct(), token(), inventory(lamp),
    ({ signal }) => { started.resolve(signal); return late.promise },
    response({ result: ['next'] })
  )
  const { id: sessionId } = await login().result
  const raw = draft((await invoke('get_devices', { sessionId }))[0])
  const args = { sessionId, raw, method: 'first', route: 'Cloud', commandId: 'one' }
  await rejects(invoke('call_device', { ...args, route: 'AutoLan' }), 'InvalidParams')
  const stopped = rejects(invoke('call_device', args), 'Cancelled')
  const signal = await started.promise
  await invoke('stop_command', { sessionId, commandId: 'other' })
  assert.equal(signal.aborted, false)
  await invoke('stop_command', { sessionId, commandId: 'one' })
  await stopped
  assert.equal(signal.aborted, true)
  assert.deepEqual(await invoke('call_device', { ...args, commandId: 'two', method: 'next' }), ['next'])
  late.resolve(response({ result: ['late'] }))
})
