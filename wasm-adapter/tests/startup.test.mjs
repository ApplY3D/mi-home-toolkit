import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Window } from 'happy-dom'
import { direct, image, inventory, key, lamp, response, sign, sts, token } from './fixtures.mjs'

const build = new URL('../../dist/mi-home-toolkit-web/browser/', import.meta.url)

async function waitFor(condition) {
  for (let i = 0; i < 100; i++) {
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
  window.fetch = async (input) => {
    const url = new URL(input, location.href)
    if (url.origin === location.origin) {
      const bytes = await readFile(new URL(url.pathname.slice(1), build))
      const type = url.pathname.endsWith('.wasm') ? 'application/wasm' : 'image/svg+xml'
      return new Response(bytes, { headers: { 'content-type': type } })
    }
    requests.push(url.pathname)
    if (url.origin !== 'http://localhost:1304') throw new Error('Offline')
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
  await waitFor(ready)
  assert.equal(location.pathname, '/login')
  assert.equal(document.documentElement.dataset.theme, 'light')
  assert.equal(document.querySelector('input[type=checkbox]'), null)
  assert.doesNotMatch(document.body.innerText, /Remember me|Saved accounts/)
  assert.deepEqual(requests, [])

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
  poll.resolve(direct())
  await waitFor(() => document.body.textContent.includes('No devices found for China'))
  assert.equal(location.pathname, '/devices')
  assert.deepEqual(requests.slice(9), [
    '/longPolling/loginUrl',
    '/lp/s',
    '/sts',
    '/app/home/device_list',
  ])
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0)

  // Explicit refresh after QR verification. No public or property request
  // occurs until the card is opened, including for an unpinned device.
  replies.push(
    inventory({ ...lamp, spec_type: undefined }),
    response({ instances: [{ model: lamp.model, version: 1, type: lamp.spec_type }] }),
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
  document.querySelector('[data-tip="Refresh"] button').click()
  const button = name => Array.from(document.querySelectorAll('button'))
    .find(el => el.textContent.trim() === name)
  await waitFor(() => button('Readings & actions'))
  assert.deepEqual(requests.slice(13), ['/app/home/device_list'])
  button('Readings & actions').click()
  await waitFor(() => document.querySelector('app-device-readings dd'))
  assert.equal(document.querySelector('app-device-readings dd').textContent.trim(), 'Off')
  assert.deepEqual(requests.slice(14), [
    '/miot-spec-v2/instances', '/miot-spec-v2/instance', '/app/miotspec/prop/get',
  ])
  assert.doesNotMatch(document.body.textContent, /dummy-token|dummy.light.demo/)
  const power = document.querySelector('app-property-control input[type=checkbox]')
  assert.equal(power.checked, false)
  power.click()
  await waitFor(() => document.body.textContent.includes('Set to On'))
  assert.equal(requests.length, 17)
  const item = { did: lamp.did, siid: 2, piid: 1, code: 0 }
  replies.push(
    response({ code: 0, result: [item] }),
    response({ code: 0, result: [{ ...item, value: true }] })
  )
  button('Apply').click()
  button('Apply').click()
  await waitFor(() => document.body.textContent.includes('Cloud value matches'))
  assert.equal(document.querySelector('app-device-readings dd').textContent.trim(), 'On')
  assert.deepEqual(requests.slice(17), ['/app/miotspec/prop/set', '/app/miotspec/prop/get'])

  // The action uses a separate ticket from the rotated power control.
  button('Brightness Up').click()
  await waitFor(() => document.querySelector('app-device-actions dialog[open] input'))
  const amount = document.querySelector('app-device-actions input')
  amount.value = '15'
  amount.dispatchEvent(new window.Event('input'))
  await waitFor(() => button('Confirm Brightness Up')?.disabled === false)
  assert.equal(requests.length, 19)
  replies.push(
    response({ code: 0, result: { did: lamp.did, miid: 0, siid: 2, aiid: 2, code: 0, out: [], exe_time: 24 } }),
    response({ code: 0, result: [{ ...item, value: true }] })
  )
  const confirm = button('Confirm Brightness Up')
  confirm.focus()
  confirm.click()
  confirm.click()
  await waitFor(() => document.body.textContent.includes('Completion unverified') &&
    document.querySelector('app-property-control input'))
  assert.ok(document.activeElement === button('Refresh readings'))
  assert.deepEqual(requests.slice(19), ['/app/miotspec/action', '/app/miotspec/prop/get'])
  assert.doesNotMatch(document.body.textContent, /dummy-token|dummy.light.demo/)
  button('Sign out').click()
  await waitFor(ready)
  assert.equal(document.querySelector('app-device-readings'), null)
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0)
})
