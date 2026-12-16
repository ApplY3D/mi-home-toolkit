import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Window } from 'happy-dom'
import { direct, image, inventory, response, sign, token } from './fixtures.mjs'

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
    direct(),
    token(),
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
  ])
})
