import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import init, { Browser } from '../pkg/wasm_adapter.js'
import { direct, image, inventory, key, response, sign, sts, token } from './fixtures.mjs'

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
  const invoke = (command, args, notify) => browser.invoke({ command, ...args }, notify)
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
      assert.match(overrides['User-Agent'], /APP\/xiaomi.smarthome/)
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
  return { calls, invoke, login }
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
    extra: { nested: true },
    family_id: 0,
    latitude: '',
    longitude: '',
    localip: '192.0.2.9',
    mac: '',
    p2p_id: '',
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
    inventory(),
    response({ result: ['1'] }),
    response({ result: { status: 'ok' } })
  )
  assert.ok((await invoke('get_countries')).some(([id]) => id === 'us'))
  const session = await login(1, { remember: true }).result
  assert.deepEqual(session, { id: 1, country: 'us', account: null, warning: false })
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

  const args = { sessionId: session.id, did: bulb.did }
  assert.deepEqual(await invoke('get_devices', { sessionId: 1 }), [bulb])
  assert.deepEqual(await invoke('get_device', args), [])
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
  await rejects(
    invoke('call_device', { sessionId: first.id, did: '1', method: 'set_ps' }),
    'StaleSession'
  )
  const staleRpc = invoke('call_device', { sessionId: changed.id, did: '1', method: 'get_prop' })
  const next = await login(2, { email: 'other@example.invalid', country: 'cn' }).result
  previous.resolve(response({ result: ['old'] }))
  await rejects(staleRpc, 'StaleSession')
  assert.equal(calls[4].target, 'https://de.api.io.mi.com')
  assert.deepEqual(await invoke('get_devices', { sessionId: next.id }), [])
  assert.equal(calls[8].target, 'https://api.io.mi.com')
  assert.match(calls[8].overrides.Cookie, /serviceToken=next-token/)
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
  const write = (params) => invoke('call_device', { sessionId, did: '1', method: 'write', params })
  await rejects(write('{'), 'InvalidParams')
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
  await rejects(login(2).result, 'LoginFailed')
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
