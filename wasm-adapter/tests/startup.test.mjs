import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Window } from 'happy-dom'
import { direct, image, inventory, key, lamp, response, sign, sts, token } from './fixtures.mjs'

const build = new URL('../../dist/mi-home-toolkit-web/browser/', import.meta.url)

async function waitFor(condition, ms = 2000) {
  for (let i = 0; i < ms / 20; i++) {
    if (condition()) return
    await delay(20)
  }
  assert.fail('Browser UI did not settle')
}

test('the production browser bundle starts, signs in and signs out without persistence', async (t) => {
  const window = new Window({
    url: 'http://app.invalid/',
    settings: {
      disableJavaScriptFileLoading: true,
      enableImageFileLoading: false,
      enableCSSFileLoading: false,
    },
  })
  t.after(() => window.happyDOM.close())
  const { document, location, Node, HTMLElement } = window
  document.write(await readFile(new URL('index.html', build), 'utf8'))

  const replies = [
    response({ captchaUrl: '/pass/getCode' }),
    image('sample', 0),
    sign(),
    response({ code: 0, userId: 42, ssecurity: key, location: sts, passToken: 'demo-pass' }),
    token(),
    response({ code: 0, message: 'SERVICETOKEN_EXPIRED' }, [], { 'x-uproxy-status': '426' }),
    direct(),
    token('fresh'),
    inventory(),
  ]
  const requests = []
  // Checked in the background from the first sign-in on, so its place among
  // the signed requests is not fixed.
  let registryChecks = 0
  let loads = 0
  window.fetch = async (input) => {
    const url = new URL(input, location.href)
    if (url.origin === location.origin) {
      if (url.pathname.endsWith('.wasm') && ++loads === 1) throw new Error('Offline')
      const bytes = await readFile(new URL(url.pathname.slice(1), build))
      const type = url.pathname.endsWith('.wasm') ? 'application/wasm' : 'image/svg+xml'
      return new Response(bytes, { headers: { 'content-type': type } })
    }
    if (url.origin !== 'http://localhost:1304') throw new Error('Offline')
    if (url.pathname === '/miot-spec-v2/instances') {
      registryChecks++
      return response({ instances: [{ model: lamp.model, version: 1, type: lamp.spec_type }] })
    }
    requests.push(url.pathname)
    return replies.shift()
  }
  for (const key of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] })
  }
  // Keep Angular and query timers tied to the window so close() cancels them.
  Object.assign(globalThis, {
    window,
    document,
    location,
    Node,
    HTMLElement,
    fetch: window.fetch,
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    setInterval: window.setInterval.bind(window),
    clearInterval: window.clearInterval.bind(window),
  })

  const entry = document.querySelector('script[type="module"]').getAttribute('src')
  await import(new URL(entry, build))
  const ready = () =>
    location.pathname === '/login' && document.querySelector('select option[value="cn"]')
  await waitFor(() => document.body.textContent.includes('Could not load the browser app'))
  assert.equal(loads, 1)
  assert.equal(requests.length, 0)
  document.querySelector('app-root button').click()
  await waitFor(ready)
  assert.equal(loads, 2)
  assert.equal(location.pathname, '/login')
  assert.equal(document.documentElement.dataset.theme, 'light')
  const setup = () => document.querySelector('input[aria-describedby="setup-tip"]')
  assert.equal(document.querySelectorAll('input[type=checkbox]').length, 1)
  assert.equal(setup().checked, false)
  assert.match(document.body.textContent, /trusted proxy at http:\/\/localhost:1304/)
  const checkSetupLabel = () => {
    assert.equal(setup().closest('label').textContent.trim(), 'Set up Yeelight LAN control')
    assert.match(
      document.querySelector('#setup-tip').textContent,
      /confirm to enable LAN control via Xiaomi Cloud/
    )
  }
  checkSetupLabel()
  assert.doesNotMatch(document.body.innerText, /Remember me|Saved accounts/)
  assert.deepEqual([requests.length, registryChecks], [0, 0])

  const [email, password] = document.querySelectorAll('form input')
  email.value = 'sample@example.invalid'
  password.value = 'dummy'
  for (const input of [email, password]) input.dispatchEvent(new window.Event('input'))
  document.querySelector('form').requestSubmit()
  assert.equal(password.value, '')
  await waitFor(() => document.querySelector('dialog[open] input'))
  const code = document.querySelector('dialog input')
  code.value = 'captcha'
  code.dispatchEvent(new window.Event('input'))
  code.form.requestSubmit()
  await waitFor(() => document.body.textContent.includes('No devices found for China'))
  assert.equal(location.pathname, '/devices')
  assert.equal(window.localStorage.length, 0)
  assert.equal(window.sessionStorage.length, 0)
  assert.doesNotMatch(document.body.textContent, /demo-pass|passToken/)
  Array.from(document.querySelectorAll('button'))
    .find((button) => button.textContent.trim() === 'Sign out')
    .click()
  await waitFor(ready)
  assert.equal(location.pathname, '/login')
  assert.equal(window.localStorage.length, 0)
  assert.equal(window.sessionStorage.length, 0)
  assert.deepEqual(requests, [
    '/pass/serviceLogin',
    '/pass/getCode',
    '/pass/serviceLogin',
    '/pass/serviceLoginAuth2',
    '/sts',
    '/app/home/device_list',
    '/pass/serviceLogin',
    '/sts',
    '/app/home/device_list',
  ])

  // Drive the real QR button through the production WASM adapter. Keep the
  // mock poll open until Angular has displayed the local image.
  const poll = Promise.withResolvers()
  replies.push(
    response({
      loginUrl: 'https://c3.account.xiaomi.com/longPolling/login?ticket=scan-only&sid=xiaomiio',
      lp: 'https://c3.lp.account.xiaomi.com/lp/s?k=poll-only',
    }),
    poll.promise,
    token(),
    inventory()
  )
  Array.from(document.querySelectorAll('button'))
    .find((button) => button.textContent.trim() === 'Sign in with QR code')
    .click()
  await waitFor(() => document.querySelector('img[alt="Xiaomi sign-in QR code"]'))
  assert.match(document.querySelector('img').src, /^data:image\/svg\+xml;base64,/)
  assert.doesNotMatch(document.body.innerHTML, /scan-only|poll-only|Remember me/)
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0)
  checkSetupLabel()
  setup().click()
  poll.resolve(direct())
  await waitFor(() => document.body.textContent.includes('No devices found for China'))
  assert.equal(location.pathname, '/devices')
  await waitFor(() => document.querySelector('app-lan-setup dialog[open] footer'))
  assert.match(document.body.textContent, /No supported lights/)
  document.querySelector('app-lan-setup footer button').click()
  await waitFor(() => !document.querySelector('app-lan-setup'))
  assert.deepEqual(requests.slice(9), [
    '/longPolling/loginUrl',
    '/lp/s',
    '/sts',
    '/app/home/device_list',
  ])
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0)

  // The first visible card reads automatically, even without a pinned release.
  replies.push(
    inventory({ ...lamp, spec_type: undefined }),
    response({
      type: lamp.spec_type,
      services: [{
        iid: 2, type: 'urn:miot-spec-v2:service:light:00007802:dummy-demo:1', description: 'Light',
        properties: [{
          iid: 1, type: 'urn:miot-spec-v2:property:on:00000006', description: 'Power',
          format: 'bool', access: ['read', 'write'],
        }, {
          iid: 16, type: 'urn:miot-spec-v2:property:brightness-delta:00000416:dummy-demo:1',
          format: 'uint8', unit: 'percentage', access: [], 'value-range': [1, 20, 1],
        }],
        actions: [{
          iid: 2, type: 'urn:miot-spec-v2:action:brightness-up:00002828:dummy-demo:1',
          description: 'Brightness Up', in: [16], out: [],
        }],
      }],
    }),
    response({ code: 0, result: [{ did: lamp.did, siid: 2, piid: 1, code: 0, value: false }] })
  )
  document.querySelector('[aria-label="Refresh devices"]').click()
  const button = name => Array.from(document.querySelectorAll('button'))
    .find(el => el.textContent.trim() === name)
  const power = () => document.querySelector('article [role=switch]')
  await waitFor(() => power()?.getAttribute('aria-disabled') === 'false')
  assert.equal(power().getAttribute('aria-checked'), 'false')
  assert.deepEqual(requests.slice(13), [
    '/app/home/device_list', '/miot-spec-v2/instance', '/app/miotspec/prop/get',
  ])
  assert.doesNotMatch(document.body.textContent, /dummy-token|dummy.light.demo/)
  const item = { did: lamp.did, siid: 2, piid: 1, code: 0 }
  replies.push(
    response({ code: 0, result: [item] }),
    response({ code: 0, result: [{ ...item, value: true }] }),
    response({ code: 0, result: [{ ...item, value: true }] })
  )
  power().click()
  power().click()
  await waitFor(() =>
    requests.length === 19 && power()?.getAttribute('aria-disabled') === 'false')
  assert.equal(power().getAttribute('aria-checked'), 'true')
  assert.doesNotMatch(document.body.textContent, /Reported value|matches|differs/)
  assert.deepEqual(requests.slice(16), [
    '/app/miotspec/prop/set', '/app/miotspec/prop/get', '/app/miotspec/prop/get',
  ])
  // A lagging check keeps the choice, and the control ready for another one,
  // until a later read confirms it.
  replies.push(
    response({ code: 0, result: [item] }),
    response({ code: 0, result: [{ ...item, value: true }] }),
    response({ code: 0, result: [{ ...item, value: false }] })
  )
  power().click()
  await waitFor(() => requests.length === 21)
  assert.equal(power().getAttribute('aria-checked'), 'false')
  assert.equal(power().getAttribute('aria-disabled'), 'false')
  await waitFor(() => requests.length === 22, 5000)
  assert.equal(power().getAttribute('aria-checked'), 'false')
  assert.doesNotMatch(document.body.textContent, /Reported value|reports|differs/)
  assert.deepEqual(requests.slice(19), [
    '/app/miotspec/prop/set', '/app/miotspec/prop/get', '/app/miotspec/prop/get',
  ])

  document.querySelector('article [aria-haspopup=dialog]').click()
  await waitFor(() => button('Brightness Up'))
  button('Brightness Up').click()
  await waitFor(() => document.querySelector('dialog[open] app-device-actions input'))
  const amount = document.querySelector('app-device-actions input')
  amount.value = '15'
  amount.dispatchEvent(new window.Event('input'))
  await waitFor(() => button('Confirm Brightness Up')?.disabled === false)
  assert.equal(requests.length, 22)
  replies.push(
    response({ code: 0, result: { did: lamp.did, miid: 0, siid: 2, aiid: 2, code: 0, out: [], exe_time: 24 } }),
    response({ code: 0, result: [{ ...item, value: true }] })
  )
  const confirm = button('Confirm Brightness Up')
  confirm.focus()
  confirm.click()
  confirm.click()
  await waitFor(() => document.body.textContent.includes('Completion unconfirmed') &&
    requests.length === 24 && power()?.getAttribute('aria-disabled') === 'false')
  assert.ok(document.activeElement === button('Brightness Up'))
  assert.deepEqual(requests.slice(22), ['/app/miotspec/action', '/app/miotspec/prop/get'])
  assert.doesNotMatch(document.body.textContent, /dummy-token|dummy.light.demo/)
  document.querySelector('dialog[open] [aria-label="Close"]').click()
  button('Sign out').click()
  await waitFor(ready)
  assert.equal(document.querySelector('app-device-readings'), null)
  assert.equal(setup().checked, false)

  // A real WASM LAN grant is usable once. Only confirmation may send set_ps.
  const bulb = { ...lamp, model: 'yeelink.light.color4', spec_type: undefined }
  replies.push(sign(), direct(), token(), inventory(bulb), response({ code: 0, result: ['0'] }))
  for (const field of document.querySelectorAll('form input:not([type=checkbox])')) {
    field.value = 'dummy'
    field.dispatchEvent(new window.Event('input'))
  }
  setup().click()
  const before = requests.length
  document.querySelector('form').requestSubmit()
  await waitFor(() => button('Turn on for 1 light'))
  assert.deepEqual(requests.slice(before), [
    '/pass/serviceLogin',
    '/pass/serviceLoginAuth2',
    '/sts',
    '/app/home/device_list',
    '/app/home/rpc/d1',
  ])
  replies.push(response({ code: 0, result: ['ok'] }), response({ code: 0, result: ['1'] }))
  const enable = button('Turn on for 1 light')
  enable.click()
  enable.click()
  await waitFor(() => document.body.textContent.includes('LAN control is on for 1 light'))
  assert.deepEqual(requests.slice(before + 5), ['/app/home/rpc/d1', '/app/home/rpc/d1'])
  assert.doesNotMatch(document.body.innerText, /dummy-token|sample-token/)
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0)
  // Three sign-ins and all reads shared one check.
  assert.equal(registryChecks, 1)
})
