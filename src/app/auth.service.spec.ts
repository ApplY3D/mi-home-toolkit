import { TestBed } from '@angular/core/testing'
import { By } from '@angular/platform-browser'
import { provideRouter, Router } from '@angular/router'
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query-experimental'
import type { Channel } from '@tauri-apps/api/core'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { version } from '../../package.json'
import { loggedInGuardWithRedirect } from './app.routes'
import { AuthService, Prompt } from './auth.service'
import { DeviceControls } from './card/device-controls'
import { Layouts } from './card/layouts'
import { ReadQueue } from './card/read-queue'
import { formatBytes } from './dialogs/settings-dialog/settings-dialog.component'
import type { Device } from './types'
import type { QrProgress } from './platform/types'
import { MiService } from './mi.service'
import { platform } from './platform/platform'
import { DevicesPageComponent } from './pages/devices-page.component'
import { LoginPageComponent } from './pages/login-page.component'

function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

type Session = { id: number; country: string }
type Login = { attempt: Prompt['attempt']; prompts: Channel<Prompt> }
const credentials = { email: 'sample@example.invalid', password: 'dummy', country: 'cn', remember: false }
const first = { id: 1, country: 'cn', revision: 0, profile: null as string | null }
const second = { id: 2, country: 'us', revision: 0, profile: null as string | null }

describe('desktop sign-in and devices', () => {
  let auth: AuthService
  let queries: QueryClient
  let navigate: Mock<Router['navigateByUrl']>
  let ipc: Mock<Parameters<typeof mockIPC>[0]>
  // Fire and forget, so it stays out of each test's scripted replies.
  let prepare: Mock<() => unknown>

  let inventoryVersion = 0
  const raw = { device: { did: '1', model: 'demo', rowRef: 'row' }, revision: 0 }
  const dispatch: Parameters<typeof mockIPC>[0] = async (command, args) => {
    const session = auth.session()
    const order = ++inventoryVersion
    const value = await ipc(command, args)
    if (command === 'get_devices' || command === 'get_device') {
      const did = (args as { did?: string }).did
      const previous = queries.getQueryData<{ did: string }[]>(['devices', session?.id]) ?? []
      const rows = (value as { did: string }[]).map((d) => ({ ...d, rowRef: d.did + order }))
      const devices = command === 'get_devices' ? rows : [
        ...rows.filter((row) => row.did === did),
        ...previous.filter((row) => row.did !== did),
      ]
      return { session, inventory: { version: order, devices }, result: { Ok: null } }
    }
    if (['get_readings', 'set_property', 'invoke_action', 'read_lan_control', 'set_light', 'call_device'].includes(command)) {
      return { session, result: { Ok: value } }
    }
    return value
  }

  beforeEach(() => {
    queries = new QueryClient()
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideTanStackQuery(queries), MiService],
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<svg></svg>'))
    navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true)
    auth = TestBed.inject(AuthService)
    // Card visibility and command-specific read counts are exercised in device.component.spec.
    vi.spyOn(MiService.prototype, 'getReadings').mockResolvedValue({ kind: 'Unsupported' })
    ipc = vi.fn()
    prepare = vi.fn()
    mockIPC((command, args) => {
      if (command === 'prepare_catalog') return prepare()
      if (command === 'frontend_ready') return { frontend: 7, session: null, accounts: [] }
      if (command === 'get_countries')
        return [
          ['cn', 'China'],
          ['us', 'USA'],
        ]
      return dispatch(command, args)
    })
    return auth.init()
  })

  afterEach(() => {
    // Teardown can cancel a pending login, so keep IPC mocked until fixtures are gone.
    TestBed.resetTestingModule()
    queries.clear()
    clearMocks()
    localStorage.removeItem('release-check-v1')
    vi.restoreAllMocks()
  })

  it('redirects guests to login and admits a restored session without navigating', async () => {
    const guard = (url: string) => TestBed.runInInjectionContext(loggedInGuardWithRedirect(url))
    const router = TestBed.inject(Router)
    expect(guard('login')).toEqual(router.parseUrl('/login'))
    expect(guard('welcome')).toEqual(router.parseUrl('/welcome'))
    mockIPC((command) => (command === 'frontend_ready' ? { frontend: 8, session: first, accounts: [] } : []))
    await auth.init()
    expect(guard('login')).toBe(true)
    expect(navigate).not.toHaveBeenCalled()
  })

  it.each(['AlreadyRunning', 'DataUnavailable'])('stops before sign-in on %s', async (kind) => {
    mockIPC(ipc.mockRejectedValue({ kind }))
    await expect(auth.init()).rejects.toMatchObject({ kind })
    expect(ipc.mock.calls.map(([name]) => name)).toEqual(['frontend_ready'])
    expect(auth.session()).toBeNull()
  })

  it('clears the password on submission and scopes refresh, submit and Escape to the rendered prompt', async () => {
    const login = pending<Session>()
    ipc.mockImplementation((command) => (command === 'login' ? login.promise : undefined))
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    fixture.componentInstance.form.setValue({ ...credentials, email: '   ' })
    page.querySelector('form')!.requestSubmit()
    expect(ipc).not.toHaveBeenCalled()
    fixture.componentInstance.form.controls.email.setValue('  ' + credentials.email + ' ')
    page.querySelector('form')!.requestSubmit()
    expect(ipc.mock.calls[0][1]).toMatchObject({ email: credentials.email })
    expect(fixture.componentInstance.form.controls.password.value).toBe('')
    expect(page.querySelector<HTMLInputElement>('[type=password]')!.value).toBe('')
    const { attempt, prompts } = ipc.mock.calls[0][1] as Login
    expect(attempt).toEqual({ frontend: 7, sequence: 1 })
    const captcha: Prompt = {
      attempt,
      id: 1,
      challenge: { kind: 'Captcha', image: 'data:image/png;base64,AA==' },
    }
    prompts.onmessage(captcha)
    await fixture.whenStable()
    expect(page.querySelector('dialog')!.open).toBe(true)
    expect(page.querySelector('dialog')!.textContent).toContain('3 minutes')
    page.querySelector<HTMLButtonElement>('dialog .btn-link')!.click()
    expect(ipc).toHaveBeenCalledWith('answer_challenge', {
      attempt,
      promptId: 1,
      answer: { kind: 'Refresh' },
    })
    prompts.onmessage({ ...captcha, id: 2 })
    await fixture.whenStable()
    expect(page.textContent).not.toContain('another check')
    const input = page.querySelector<HTMLInputElement>('dialog input')!
    const submit = page.querySelector<HTMLButtonElement>('dialog [type=submit]')!
    expect(submit.disabled).toBe(true)
    input.value = '  abc '
    input.dispatchEvent(new Event('input'))
    await fixture.whenStable()
    expect(submit.disabled).toBe(false)
    const backdrop = page.querySelector('dialog')!
    backdrop.dispatchEvent(new Event('pointerdown'))
    backdrop.click()
    await fixture.whenStable()
    expect(page.querySelector('dialog input')).toBe(input)
    expect(input.value).toBe('  abc ')
    input.form!.requestSubmit()
    input.form!.requestSubmit()
    expect(ipc).toHaveBeenCalledTimes(3)
    expect(ipc).toHaveBeenCalledWith('answer_challenge', {
      attempt,
      promptId: 2,
      answer: { kind: 'Submit', code: 'abc' },
    })
    prompts.onmessage({ ...captcha, id: 3 })
    await fixture.whenStable()
    expect(page.textContent).toContain('another check')
    prompts.onmessage({
      attempt,
      id: 4,
      challenge: { kind: 'Verification', channel: 'Sms', retry: true },
    })
    prompts.onmessage(captcha)
    await fixture.whenStable()
    expect(page.textContent).toContain('SMS')
    expect(page.textContent).toContain('Incorrect code')
    const verification = page.querySelector<HTMLInputElement>('dialog input')!
    expect(verification.value).toBe('')
    verification.value = '   '
    verification.dispatchEvent(new Event('input'))
    await fixture.whenStable()
    expect(page.querySelector<HTMLButtonElement>('dialog [type=submit]')!.disabled).toBe(true)
    const sms = page.querySelector('dialog')!
    sms.dispatchEvent(new Event('pointerdown'))
    sms.click()
    await fixture.whenStable()
    expect(page.querySelector('dialog input')).toBe(verification)
    verification.form!.requestSubmit()
    expect(ipc).toHaveBeenCalledTimes(3)
    page.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(ipc).toHaveBeenCalledWith('cancel_login', { attempt, promptId: 4 })
    login.resolve(first)
    await fixture.whenStable()
    expect(auth.loading()).toBe(false)
    expect(page.querySelector('dialog')).toBeNull()
    expect(auth.session()).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('dismisses an unfocused pinned tip so Escape cancels the incoming challenge', async () => {
    const login = pending<Session>()
    ipc.mockImplementation((command) => (command === 'login' ? login.promise : undefined))
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    fixture.componentInstance.form.setValue(credentials)
    page.querySelector('form')!.requestSubmit()
    const { attempt, prompts } = ipc.mock.calls[0][1] as Login
    await fixture.whenStable()

    // Clicking a button in macOS WebKit does not necessarily focus it.
    const tip = page.querySelector<HTMLButtonElement>('button[aria-describedby=setup-tip]')!
    tip.click()
    await fixture.whenStable()
    expect(document.activeElement).not.toBe(tip)
    expect(page.querySelector('#setup-tip:not(.invisible)')).not.toBeNull()

    prompts.onmessage({
      attempt,
      id: 1,
      challenge: { kind: 'ChooseDelivery', options: ['Email', 'Sms'], default: 'Email' },
    })
    await fixture.whenStable()
    const dialog = page.querySelector('dialog[open]')!
    expect(page.querySelector('#setup-tip.invisible')).not.toBeNull()
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    expect(dialog.dispatchEvent(escape)).toBe(true)
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(ipc).toHaveBeenCalledWith('cancel_login', { attempt, promptId: 1 })
    login.resolve(first)
    await fixture.whenStable()
    expect(page.querySelector('dialog')).toBeNull()
  })

  it('keeps sign-in actions in tab order and only submits the chosen delivery method', async () => {
    const login = pending<Session>()
    ipc.mockImplementation((command) => (command === 'login' ? login.promise : undefined))
    const fixture = TestBed.createComponent(LoginPageComponent)
    await fixture.whenStable()
    const page: HTMLElement = fixture.nativeElement
    fixture.componentInstance.form.setValue(credentials)
    page.querySelector('form')!.requestSubmit()
    const { attempt, prompts } = ipc.mock.calls[0][1] as Login
    const challenge: Prompt['challenge'] = {
      kind: 'ChooseDelivery',
      options: ['Email', 'Sms'],
      default: 'Email',
    }
    prompts.onmessage({ attempt, id: 1, challenge })
    await fixture.whenStable()
    const dialog = page.querySelector('dialog[open]')!
    expect(
      dialog.querySelector('#' + dialog.getAttribute('aria-labelledby'))?.textContent
    ).toContain('Send a verification code')
    const actions = Array.from(dialog.querySelectorAll('button'))
    expect(actions.map((button) => button.textContent.trim())).toEqual([
      'Cancel sign-in',
      'SMS',
      'Email (default)',
    ])
    expect(challenge.options).toEqual(['Email', 'Sms'])
    expect(ipc).toHaveBeenCalledTimes(1)
    actions[1].click()
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledWith('answer_challenge', {
      attempt,
      promptId: 1,
      answer: { kind: 'Select', channel: 'Sms' },
    })
    expect(page.querySelector('dialog')).toBeNull()
    login.resolve(first)
    await fixture.whenStable()
  })

  it('reconciles a native success that committed before cancellation without navigating', async () => {
    const delayed = pending<Session>()
    ipc.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(first)
    const login = auth.login(credentials)
    await auth.cancel()
    expect(auth.session()).toEqual(first)
    expect(auth.notice()).toContain('finished')
    delayed.resolve(first)
    await login
    expect(navigate).not.toHaveBeenCalled()
  })

  it('ignores late success, failure, answers and events from superseded attempts', async () => {
    const old = pending<Session>()
    const failed = pending<Session>()
    const current = pending<Session>()
    ipc
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(failed.promise)
      .mockReturnValueOnce(current.promise)
    const a = auth.login(credentials)
    const b = auth.login(credentials)
    const c = auth.login(credentials)
    const stale = ipc.mock.calls[0][1] as Login
    const active = ipc.mock.lastCall![1] as Login
    const prompt: Prompt = {
      attempt: active.attempt,
      id: 1,
      challenge: { kind: 'ChooseDelivery', options: ['Sms', 'Email'], default: 'Email' },
    }
    active.prompts.onmessage(prompt)
    stale.prompts.onmessage({ ...prompt, attempt: stale.attempt })
    auth.answer({ ...prompt }, { kind: 'Select', channel: 'Sms' })
    expect(ipc).toHaveBeenCalledTimes(3)
    expect(auth.prompt()).toBe(prompt)
    old.resolve(first)
    failed.reject({ kind: 'LoginFailed' })
    await Promise.all([a, b])
    expect(auth.loading()).toBe(true)
    expect(auth.notice()).toBe('')
    expect(auth.session()).toBeNull()
    await auth.answer(prompt, { kind: 'Select', channel: 'Sms' })
    current.resolve(second)
    await c
    expect(auth.session()).toEqual(second)
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/devices')
  })

  it('ignores a late answer failure after the next prompt was submitted', async () => {
    const login = pending<Session>()
    const delayed = pending<void>()
    ipc.mockReturnValueOnce(login.promise).mockReturnValueOnce(delayed.promise)
    const result = auth.login(credentials)
    const { attempt, prompts } = ipc.mock.calls[0][1] as Login
    const prompt: Prompt = {
      attempt,
      id: 1,
      challenge: { kind: 'Verification', channel: 'Email', retry: false },
    }
    prompts.onmessage(prompt)
    const old = auth.answer(prompt, { kind: 'Submit', code: '123' })
    const next = { ...prompt, id: 2 }
    prompts.onmessage(next)
    auth.cancel(prompt)
    await auth.answer(next, { kind: 'Submit', code: '456' })
    delayed.reject({ kind: 'StaleChallenge' })
    await old
    expect(auth.loading()).toBe(true)
    expect(ipc).toHaveBeenCalledTimes(3)
    login.resolve(first)
    await result
    expect(auth.session()).toEqual(first)
  })

  for (const order of ['answer first', 'login first']) {
    it('keeps the login timeout when a late answer is cancelled, ' + order, async () => {
      const login = pending<Session>()
      const answer = pending<void>()
      ipc.mockReturnValueOnce(login.promise).mockReturnValueOnce(answer.promise)
      const result = auth.login(credentials)
      const { attempt, prompts } = ipc.mock.calls[0][1] as Login
      const prompt: Prompt = {
        attempt,
        id: 1,
        challenge: { kind: 'Verification', channel: 'Email', retry: false },
      }
      prompts.onmessage(prompt)
      const submission = auth.answer(prompt, { kind: 'Submit', code: '123' })
      if (order === 'answer first') {
        answer.reject({ kind: 'Cancelled' })
        await submission
        login.reject({ kind: 'TimedOut' })
      } else {
        login.reject({ kind: 'TimedOut' })
        await result
        answer.reject({ kind: 'Cancelled' })
      }
      await Promise.all([result, submission])
      expect(ipc).toHaveBeenCalledTimes(2)
      expect(auth.notice()).toBe('Verification timed out. Sign in again.')
      expect(auth.loading()).toBe(false)
      expect(auth.prompt()).toBeNull()
    })
  }

  it('cancels on teardown and renders only safe guidance on failure', async () => {
    const fixture = TestBed.createComponent(LoginPageComponent)
    ipc.mockRejectedValueOnce({ kind: 'VerificationRequired', detail: '<a>SECRET</a>' })
    await auth.login(credentials)
    await fixture.whenStable()
    const alert: HTMLElement = fixture.nativeElement.querySelector('[role=alert]')
    expect(alert.textContent).toContain('Xiaomi Account')
    expect(alert.textContent).not.toContain('SECRET')
    const login = pending<Session>()
    ipc.mockReturnValueOnce(login.promise)
    const result = auth.login(credentials)
    const { attempt, prompts } = ipc.mock.lastCall![1] as Login
    prompts.onmessage({
      attempt,
      id: 1,
      challenge: { kind: 'Verification', channel: 'Email', retry: false },
    })
    await fixture.whenStable()
    fixture.destroy()
    expect(ipc).toHaveBeenCalledWith('cancel_login', { attempt, promptId: undefined })
    login.reject({ kind: 'Cancelled' })
    await result
    expect(auth.prompt()).toBeNull()
  })

  it('keeps a transient error distinct from an empty list and never retries writes', async () => {
    ipc.mockResolvedValueOnce(first)
    await auth.login(credentials)
    ipc.mockRejectedValue({ kind: 'RequestFailed', message: 'SessionExpired SECRET' })
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    // Query notifications can arrive after Angular reports the fixture as stable.
    await expect.poll(() => page.textContent).toContain('Unable to load devices')
    expect(page.textContent).not.toContain('No devices')
    const mi = TestBed.inject(MiService)
    await expect(mi.callDevice({ ...raw, method: 'write' })).rejects.toThrow(
      /Request failed/
    )
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'call_device')).toHaveLength(1)
    expect(auth.session()).toEqual(first)
    ipc.mockResolvedValue([])
    page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!.click()
    await expect.poll(() => page.textContent).toContain('No devices found for China')
    expect(page.textContent).not.toContain('Unable to load devices')
  })

  it('discards cached devices and delayed replies across country changes and logout', async () => {
    ipc.mockResolvedValueOnce(first)
    await auth.login(credentials)
    const mi = TestBed.inject(MiService)
    const expired = pending<never>()
    const delayed = pending<unknown[]>()
    ipc
      .mockReturnValueOnce(expired.promise)
      .mockReturnValueOnce(delayed.promise)
      .mockReturnValueOnce(second)
    queries.setQueryData(['devices', 1], [{ did: '1', name: 'old' }])
    const list = mi.getDevices()
    const card = mi.getDevice('1')
    await auth.setCountry(1, 'us')
    expect(queries.getQueryData(['devices', 1])).toBeUndefined()
    expired.reject({ kind: 'SessionExpired' })
    delayed.resolve([{ did: '1', name: 'old' }])
    await expect(list).rejects.toMatchObject({ kind: 'SessionExpired' })
    await expect(card).rejects.toMatchObject({ kind: 'StaleSession' })
    expect(auth.session()).toEqual(second)
    await expect(mi.callDevice({ ...raw, method: 'write' })).rejects.toMatchObject({
      kind: 'StaleSession',
    })
    expect(ipc).not.toHaveBeenCalledWith('call_device', expect.anything())
    queries.setQueryData(['devices', 2], [])
    await auth.logout()
    expect(auth.session()).toBeNull()
    expect(queries.getQueryData(['devices', 2])).toBeUndefined()
  })

  it('clears a card refresh error when the list supplies fresh data', async () => {
    const device = { did: '1', name: 'Original', model: 'dummy', isOnline: true }
    ipc
      .mockReturnValueOnce(first)
      .mockReturnValueOnce([device])
      .mockRejectedValueOnce({ kind: 'RequestFailed' })
      .mockReturnValueOnce([{ ...device, name: 'Updated' }])
    await auth.login(credentials)
    const page: HTMLElement = TestBed.createComponent(DevicesPageComponent).nativeElement
    await expect.poll(() => page.textContent).toContain(device.name)
    page.querySelector<HTMLButtonElement>('app-device [aria-label="Refresh device"]')!.click()
    await expect.poll(() => page.textContent).toContain('Device request failed')
    page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!.click()
    await expect.poll(() => page.textContent).toContain('Updated')
    expect(page.textContent).not.toContain('Device request failed')
  })

  it('keeps a pending server change open and clears its error on reopen', async () => {
    const change = pending<Session>()
    ipc.mockReturnValueOnce(first).mockReturnValueOnce([]).mockReturnValueOnce(change.promise)
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain('No devices found')
    const open = page.querySelector<HTMLButtonElement>('app-device-list button')!
    open.click()
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('app-set-country-dialog dialog')!
    await auth.setCountry(first.id, first.country)
    expect(ipc).not.toHaveBeenCalledWith('set_country', expect.anything())
    dialog.querySelector('select')!.value = 'us'
    dialog.querySelector('form')!.requestSubmit()
    const submit = dialog.querySelector<HTMLButtonElement>('[type=submit]')!
    await expect.poll(() => submit.disabled).toBe(true)
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    dialog.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    change.reject({ kind: 'InvalidCountry' })
    await expect.poll(() => dialog.textContent).toContain('Could not change server location')
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await fixture.whenStable()
    expect(dialog.open).toBe(false)
    open.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    await expect.poll(() => dialog.querySelector('[role=alert]')).toBeNull()
    expect(dialog.querySelector('select')!.value).toBe(first.country)
  })

  const revealed = 'dummy-device-token'
  const lamp = {
    did: 'dummy-id', name: 'Desk lamp', model: 'dummy.light.demo', isOnline: true,
    localip: '192.0.2.1', mac: '02:00:00:00:00:01', token: '',
    tokenRef: '00000000-0000-4000-8000-000000000001',
    spec_type: 'urn:miot-spec-v2:device:light:0000A001:dummy-demo:1',
  }
  const replacementLamp = { ...lamp, name: 'New lamp', tokenRef: '00000000-0000-4000-8000-000000000002' }
  const metadata = {
    stale: false,
    urn: lamp.spec_type,
    label: 'Published lamp',
    services: [{
      iid: 2,
      label: 'Left light',
      properties: [{
        iid: 3, label: 'Brightness', unit: 'percentage', format: 'uint8',
        access: ['read', 'write'], range: [1, 100, 1], values: [],
      }, {
        iid: 4, label: 'Mode', format: 'uint8', access: ['read'],
        values: [{ value: 0, label: 'Day' }, { value: 2, label: 'Night' }],
      }],
      actions: [{ iid: 1, label: 'Apply', inputs: [4, 3], outputs: [] }],
    }],
  }

  async function tools(page: HTMLElement) {
    page.querySelector<HTMLButtonElement>('article [aria-haspopup]')!.click()
    await expect.poll(() => !!button(page, 'Device info')).toBe(true)
    button(page, 'Device info').click()
    await expect.poll(() => !!page.querySelector('app-device-details')).toBe(true)
  }

  async function openCommand(page: HTMLElement) {
    await tools(page)
    button(page, 'Send raw command').click()
    await expect
      .poll(() => document.querySelector('app-execute-command-dialog dialog[open]') !== null)
      .toBe(true)
    expect(document.querySelectorAll('dialog[open]')).toHaveLength(1)
    expect(document.querySelector('app-execute-command-dialog dialog[open]')!.textContent).toContain('Xiaomi Cloud')
  }

  async function renderLamp(device = lamp) {
    ipc.mockReturnValueOnce(first).mockReturnValueOnce([device])
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain(device.name)
    return { fixture, page }
  }

  it('opens only the public model spec on demand and reports shell failures locally', async () => {
    const { fixture, page } = await renderLamp()
    await tools(page)
    const link = page.querySelector<HTMLButtonElement>('.device-data button.link')!
    const pendingOpen = pending<void>()
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['login', 'get_devices'])
    ipc.mockClear().mockReturnValueOnce(pendingOpen.promise).mockResolvedValueOnce(undefined)
    expect(page.querySelector('.device-data a')).toBeNull()
    link.click()
    link.click()
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledExactlyOnceWith('plugin:shell|open', {
      path: 'https://home.miot-spec.com/spec/' + lamp.model,
      with: undefined,
    })
    expect(link.getAttribute('aria-disabled')).toBe('true')
    pendingOpen.reject('private shell failure')
    await expect.poll(() => page.textContent).toContain('Could not open the spec')
    expect(page.innerHTML).not.toContain('private shell failure')
    link.click()
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledTimes(2)
    expect(page.textContent).not.toContain('Could not open the spec')
  })

  it('offers no external link for an invalid model', async () => {
    const { page } = await renderLamp({ ...lamp, model: 'demo.light.lamp/../bad' })
    await tools(page)
    expect(page.querySelector('.device-data .link')).toBeNull()
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['login', 'get_devices'])
  })

  it('opens Execute command from device info and closes without sending or exposing the token', async () => {
    const { fixture, page } = await renderLamp()
    const opener = page.querySelector<HTMLButtonElement>('article [aria-haspopup]')!
    await tools(page)
    expect(page.innerHTML).not.toContain(revealed)
    button(page, 'Send raw command').click()
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('app-execute-command-dialog dialog[open]')!
    expect(page.querySelectorAll('dialog[open]')).toHaveLength(1)
    expect(dialog.querySelector('input')?.value).toBe('')
    expect(page.innerHTML).not.toContain(revealed)
    dialog.querySelector<HTMLButtonElement>('[aria-label=Close]')!.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(false)
    expect(document.activeElement === opener).toBe(true)
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['login', 'get_devices'])
  })

  it('fills a read-only example without dispatching and rejects invalid JSON before sending', async () => {
    vi.mocked(MiService.prototype.getReadings).mockResolvedValue({
      kind:'Available',verifySpec:false,truncated:false,
      services:[{siid:2,label:'Light',properties:[{piid:1,label:'Power',format:'bool',unit:null,state:{kind:'Value',value:true,choice:null}}]}]
    })
    const { page, fixture } = await renderLamp()
    await openCommand(page)
    const dialog = page.querySelector<HTMLDialogElement>('dialog[open]')!
    button(dialog, 'Read Power').click()
    await fixture.whenStable()
    const method = dialog.querySelector('input')!
    const params = dialog.querySelector('textarea')!
    method.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    dialog.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    dialog.dispatchEvent(new Event('pointerdown'))
    method.dispatchEvent(new Event('pointerup', { bubbles: true }))
    dialog.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect(method.value).toBe('get_properties')
    expect(JSON.parse(params.value)).toEqual([{did:lamp.did,siid:2,piid:1}])
    params.value = '[bad'
    params.dispatchEvent(new Event('input'))
    method.form!.requestSubmit()
    await fixture.whenStable()
    expect(dialog.querySelector('[role=alert]')?.textContent).toContain('valid JSON')
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['login', 'get_devices'])
  })

  it('binds omitted fields to one current row and ignores replacement during IPC', async () => {
    auth.session.set({ ...first, account: null, warning: false })
    auth.lanOnly.set(true)
    const mi = TestBed.inject(MiService)
    const device = { ...lamp, localControl: true, rowRef: 'row', isOnline: true }
    queries.setQueryData(['devices', first.id], [device])
    const row = queries.getQueryData<Device[]>(['devices', first.id])![0]
    const next = pending<unknown>()
    ipc.mockReturnValueOnce(next.promise)
    const result = mi.readOmitted(row, 2)
    expect(ipc).toHaveBeenCalledExactlyOnceWith('read_omitted', {
      sessionId: first.id,
      listed: {
        target: { did: row.did, model: row.model, specType: row.spec_type },
        rowRef: 'row',
        revision: 0,
      },
      page: 2,
    })
    queries.setQueryData(['devices', first.id], [{ ...device, rowRef: 'new' }])
    next.resolve([])
    expect(await result).toBeNull()
    expect(await mi.readOmitted(row, 2)).toBeNull()
    expect(ipc).toHaveBeenCalledTimes(1)
  })

  it('never replaces a card with another, missing or ambiguous device', async () => {
    auth.session.set({ ...first, account: null, warning: false })
    const mi = TestBed.inject(MiService)
    for (const [reply, expected] of [
      [[lamp], lamp],
      [[{ ...lamp, did: 'other' }], null],
      [[lamp, { ...lamp, name: 'Copy' }], null],
      [[{ ...lamp, did: 'other' }, lamp], lamp],
      [[], null],
    ] as const) {
      ipc.mockReturnValueOnce(reply)
      expect(await mi.getDevice(lamp.did)).toEqual(expected && expect.objectContaining(expected))
    }
  })

  it('shows one unavailable card for a repeated identity and counts only known online devices', async () => {
    const other = { ...lamp, did: '2', name: 'Hall lamp' }
    ipc
      .mockReturnValueOnce(first)
      .mockReturnValueOnce([lamp, other, { ...lamp, name: 'Copy' }, { ...lamp, did: '3', isOnline: false }])
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain('1 of 3 online')
    const cards = page.querySelectorAll('app-device')
    expect(cards).toHaveLength(3)
    expect(cards[0].textContent).toContain('Device unavailable')
    expect(cards[0].querySelector('button')).toBeNull()
    expect(page.textContent).not.toContain('Copy')
  })

  it('keeps the online count and commands in sync with the displayed cards', async () => {
    const other = { ...lamp, did: '2', name: 'Hall lamp', isOnline: false }
    ipc.mockReturnValueOnce(first).mockReturnValueOnce([lamp, other])
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain('1 of 2 online')
    expect(page.querySelector('h1')?.textContent).toBe('Devices')
    const refresh = page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!
    const cards = page.querySelectorAll('article')
    expect(cards).toHaveLength(2)
    expect(cards[1].querySelector('[aria-label="Execute command"]')).toBeNull()
    expect(ipc.mock.calls.map(([name]) => name)).toEqual(['login', 'get_devices'])

    const update = cards[1].querySelector<HTMLButtonElement>('[aria-label="Refresh device"]')!
    const renamed = { ...other, name: 'Door light', isOnline: true }
    ipc.mockReturnValueOnce([renamed])
    update.click()
    await expect.poll(() => page.textContent).toContain('2 of 2 online')
    await openCommand(cards[1].parentElement!)
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('dialog[open]')!
    expect(dialog.textContent).toContain(renamed.name)
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await fixture.whenStable()
    expect(dialog.open).toBe(false)

    // Even a failed refetch can carry the preceding successful query's data.
    ipc
      .mockReturnValueOnce([{ ...lamp }, { ...other }])
      .mockRejectedValueOnce({ kind: 'RequestFailed' })
    refresh.click()
    await expect.poll(() => page.textContent).toContain('1 of 2 online')
    update.click()
    await expect.poll(() => cards[1].textContent).toContain('Device request failed')
    expect(cards[1].textContent).toContain(other.name)
    expect(cards[1].querySelector('[aria-label="Execute command"]')).toBeNull()
    expect(page.textContent).toContain('1 of 2 online')
  })

  it('defers inventory replacement until dismissal and clears the result on close', async () => {
    const { page, fixture } = await renderLamp()
    const open = page.querySelector<HTMLButtonElement>('article [aria-haspopup]')!
    await openCommand(page)
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('app-execute-command-dialog dialog')!
    const method = dialog.querySelector('input')!
    const result = dialog.querySelector<HTMLTextAreaElement>('textarea[readonly]')!
    const command = pending<unknown>()
    const refresh = pending<unknown[]>()
    ipc.mockReturnValueOnce(command.promise).mockReturnValueOnce(refresh.promise)
    method.value = 'get_status'
    method.dispatchEvent(new Event('input'))
    method.form!.requestSubmit()
    method.form!.requestSubmit()
    await expect.poll(() => dialog.textContent).toContain('Sending…')
    method.form!.requestSubmit()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'call_device')).toHaveLength(1)
    command.resolve({ message: 'sample'.repeat(200) })
    await expect.poll(() => result.value).toContain('sample')
    expect(ipc.mock.calls.at(-1)?.[0]).toBe('call_device')
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await expect.poll(() => ipc.mock.calls.at(-1)?.[0]).toBe('get_device')
    await fixture.whenStable()
    expect(dialog.open).toBe(false)
    expect(result.value).toBe('')
    expect(open.disabled).toBe(false)
    expect(document.activeElement === open).toBe(true)
    expect(page.querySelector('[aria-label="Refresh device"]')?.getAttribute('aria-busy')).toBe(
      'true'
    )
    expect(dialog.open).toBe(false)
    refresh.resolve([{ ...lamp, name: 'Updated lamp' }])
    await expect.poll(() => page.textContent).toContain('Updated lamp')
    expect(document.activeElement === open).toBe(true)
    await openCommand(page)
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect(method.value).toBe('')
    expect(result.value).toBe('')
  })

  it('retires quick controls immediately and reloads the original card after a forced command close', async () => {
    const command = pending<unknown>()
    const visible = new Map<Element, () => void>()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          visible.set(target, () => this.callback([{ isIntersecting: true }]))
        }
        disconnect() {}
      }
    )
    try {
      const read = vi.mocked(MiService.prototype.getReadings)
      const state = (value: boolean) => ({
        kind: 'Available' as const,
        verifySpec: false,
        truncated: false,
        services: [
          {
            siid: 2,
            label: 'Light',
            properties: [
              {
                piid: 1,
                label: 'Power',
                format: 'bool',
                unit: null,
                hint: 'Power' as const,
                state: { kind: 'Value' as const, value, choice: null },
                control: { domain: { kind: 'Toggle' as const }, ticket: value ? 'new' : 'old' },
              },
            ],
          },
        ],
      })
      read.mockResolvedValueOnce(state(false)).mockResolvedValueOnce(state(true))
      const { fixture, page } = await renderLamp()
      const card = page.querySelector('app-device')!
      visible.get(card)!()
      const power = () => card.querySelector('[role=switch]')
      await expect.poll(() => power()?.getAttribute('aria-checked')).toBe('false')
      await openCommand(page)
      const dialog = page.querySelector<HTMLDialogElement>('dialog[open]')!
      const method = dialog.querySelector('input')!
      ipc.mockReturnValueOnce(command.promise)
      method.value = 'example'
      method.dispatchEvent(new Event('input'))
      method.form!.requestSubmit()
      await expect.poll(() => power()).toBeNull()
      dialog.close()
      await fixture.whenStable()
      expect(read).toHaveBeenCalledTimes(1)
      command.resolve(['private result'])
      await expect.poll(() => power()?.getAttribute('aria-checked')).toBe('true')
      expect(read).toHaveBeenCalledTimes(2)
      expect(read).toHaveBeenLastCalledWith(expect.objectContaining(lamp), false)
      expect(page.innerHTML).not.toContain('private result')
      expect(ipc.mock.calls.map(([name]) => name)).toEqual(['login', 'get_devices', 'call_device'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resets a natively closed server dialog and prevents duplicate server changes', async () => {
    const { fixture, page } = await renderLamp()
    const open = button(page, 'Server')
    const dialog = page.querySelector<HTMLDialogElement>('app-set-country-dialog dialog')!
    const select = dialog.querySelector('select')!
    const change = pending<Session>()
    ipc.mockReturnValueOnce(change.promise)
    open.click()
    await fixture.whenStable()
    select.value = 'us'
    select.form!.requestSubmit()
    select.form!.requestSubmit()
    await expect.poll(() => select.disabled).toBe(true)

    // The browser can force a native close after a cancelled Escape.
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    dialog.close()
    await fixture.whenStable()
    open.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect(select.value).toBe(first.country)
    dialog.dispatchEvent(new Event('close'))
    select.form!.requestSubmit()
    expect(ipc.mock.calls.filter(([name]) => name === 'set_country')).toHaveLength(1)

    change.reject({ kind: 'InvalidCountry' })
    await expect.poll(() => select.disabled).toBe(false)
    expect(dialog.open).toBe(true)
    expect(dialog.querySelector('[role=alert]')).toBeNull()
    expect(auth.session()).toEqual(first)
    ipc.mockReturnValueOnce(second).mockReturnValueOnce([])
    select.value = 'us'
    select.form!.requestSubmit()
    await expect.poll(() => page.textContent).toContain('No devices found for USA')
    button(page, 'Server').click()
    await fixture.whenStable()
    expect(page.querySelector<HTMLSelectElement>('dialog[open] select')?.value).toBe(second.country)
  })

  it('applies a successful server change even if the browser closed its pending dialog', async () => {
    const { fixture, page } = await renderLamp()
    const change = pending<Session>()
    ipc.mockReturnValueOnce(change.promise).mockReturnValueOnce([])
    button(page, 'Server').click()
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('dialog[open]')!
    dialog.querySelector('select')!.value = 'us'
    dialog.querySelector('form')!.requestSubmit()
    await expect.poll(() => dialog.querySelector('select')!.disabled).toBe(true)
    dialog.close()
    await fixture.whenStable()
    expect(dialog.querySelector('select')!.value).toBe(first.country)
    change.resolve(second)
    await expect.poll(() => page.textContent).toContain('No devices found for USA')
    expect(auth.session()).toEqual(second)
    expect(page.querySelector('dialog[open]')).toBeNull()
    expect(ipc.mock.calls.filter(([name]) => name === 'set_country')).toHaveLength(1)
  })

  for (const target of ['same', 'other']) {
    it('isolates a late manual command from a new draft on the ' + target + ' device', async () => {
      const other = { ...lamp, did: '2', name: 'Hall lamp' }
      const firstCommand = pending<unknown>()
      ipc
        .mockReturnValueOnce(first)
        .mockReturnValueOnce([lamp, other])
        .mockReturnValueOnce(firstCommand.promise)
      await auth.login(credentials)
      const fixture = TestBed.createComponent(DevicesPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await expect.poll(() => page.textContent).toContain(other.name)
      const cards = page.querySelectorAll<HTMLElement>('app-device')
      await openCommand(cards[0])
      await fixture.whenStable()
      const dialog = page.querySelector<HTMLDialogElement>('dialog[open]')!
      const method = dialog.querySelector('input')!
      const [params, result] = dialog.querySelectorAll('textarea')
      method.value = 'old_command'
      method.dispatchEvent(new Event('input'))
      params.value = '[1]'
      params.dispatchEvent(new Event('input'))
      method.form!.requestSubmit()
      await expect.poll(() => dialog.textContent).toContain('Sending…')
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      await fixture.whenStable()
      expect(dialog.open).toBe(false)
      expect([method.value, params.value, result.value]).toEqual(['', '', ''])

      const next = target === 'same' ? lamp : other
      await openCommand(cards[target === 'same' ? 0 : 1])
      await fixture.whenStable()
      expect(dialog.open).toBe(true)
      method.value = 'new_command'
      method.dispatchEvent(new Event('input'))
      // A close notification from the previous opening can arrive late.
      dialog.dispatchEvent(new Event('close'))
      const nextCommand = pending<unknown>()
      ipc.mockReturnValueOnce(nextCommand.promise).mockReturnValueOnce([next])
      method.form!.requestSubmit()
      if (target === 'same') {
        // A fresh draft cannot send twice to the same device.
        expect(ipc.mock.calls.filter(([name]) => name === 'call_device')).toHaveLength(1)
        firstCommand.resolve(['old result'])
        await fixture.whenStable()
        expect(result.value).toBe('')
        method.form!.requestSubmit()
      } else {
        // Another device may already have a command of its own in flight.
        await expect.poll(() => dialog.textContent).toContain('Sending…')
        firstCommand.reject({ kind: 'RequestFailed' })
      }
      await fixture.whenStable()
      expect(dialog.open).toBe(true)
      expect(dialog.textContent).toContain('Sending…')
      expect(method.value).toBe('new_command')
      expect(ipc.mock.calls.map(([name]) => name)).toEqual([
        'login', 'get_devices', 'call_device', 'call_device',
      ])
      nextCommand.resolve(['new result'])
      await expect.poll(() => result.value).toContain('new result')
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
      await expect.poll(() => ipc.mock.calls.at(-1)).toEqual([
        'get_device', { sessionId: first.id, did: next.did },
      ])
    })
  }

  it('omits blank and unknown image sources and keeps the card usable after an image error', async () => {
    const { page, fixture } = await renderLamp({ ...lamp, model: 'quhwa.switch.0101' })
    const card = page.querySelector<HTMLElement>('app-device')!
    const refresh = card.querySelector<HTMLButtonElement>('[aria-label="Refresh device"]')!
    const glyph = () => card.querySelector('app-device-thumbnail svg')
    expect(card.querySelector('img[src]')).toBeNull()
    expect(glyph()).toBeTruthy()

    ipc.mockReturnValueOnce([{ ...lamp, model: 'lumi.switch.n0acn2' }])
    refresh.click()
    await expect.poll(() => card.querySelector('img')?.src).toMatch(/^https:.*\.png$/)
    const image = card.querySelector('img')!
    expect(image.getAttribute('alt')).toBe('')
    expect(image.getAttribute('loading')).toBe('lazy')
    expect(image.getAttribute('decoding')).toBe('async')
    expect(image.getAttribute('referrerpolicy')).toBe('no-referrer')
    image.dispatchEvent(new Event('error'))
    await fixture.whenStable()
    expect(glyph()).toBeTruthy()
    await tools(card)
    await fixture.whenStable()
    expect(card.querySelector('img')).toBeNull()
    expect(card.textContent).toContain(lamp.localip)

    // An explicit refresh may retry the same URL. Replacing that model
    // while it loads must detach the previous error handler.
    ipc.mockReturnValueOnce([{ ...lamp, model: 'lumi.switch.n0acn2' }])
    refresh.click()
    await expect.poll(() => card.querySelector('img')?.src).toBe(image.src)
    const retry = card.querySelector('img')!
    ipc.mockReturnValueOnce([{ ...lamp, model: 'jya.light.sla1' }])
    refresh.click()
    await expect.poll(() => card.querySelector('img')?.src).toContain('&amp;')
    retry.dispatchEvent(new Event('error'))
    await fixture.whenStable()
    expect(glyph()).toBeNull()
    expect(card.querySelector('img')).not.toBe(retry)

    ipc.mockReturnValueOnce([{ ...lamp, name: 'Replacement' }])
    refresh.click()
    await expect.poll(() => card.textContent).toContain('Replacement')
    expect(card.querySelector('img[src]')).toBeNull()
    expect(glyph()).toBeTruthy()
  })

  it('inspects published service metadata only on request, even for an offline device', async () => {
    const { fixture, page } = await renderLamp({ ...lamp, isOnline: false })
    expect(page.textContent).toContain('Offline')
    const lookup = pending<unknown>()
    ipc.mockReturnValueOnce(lookup.promise)
    await tools(page)
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledTimes(2)
    button(page, 'Capabilities').click()
    await expect.poll(() => page.textContent).toContain('Loading published')
    expect(ipc).toHaveBeenLastCalledWith('get_spec', {
      sessionId: first.id, model: lamp.model, specType: lamp.spec_type, refresh: false,
    })
    lookup.resolve(metadata)
    await fixture.whenStable()
    for (const field of ['unverified', lamp.spec_type, 'Left light', 'SIID 2', 'PIID 3',
      'RW·', 'read, write', 'percentage', '1 to 100, step 1', '0 Day', '2 Night', 'AIID 1',
      'Input PIIDs · 4, 3', 'Output PIIDs · None']) {
      expect(page.textContent).toContain(field)
    }
    expect(page.querySelector('section input, section details button')).toBeNull()
    expect(ipc).toHaveBeenCalledTimes(3)
  })

  it('refreshes the same pin and labels cached fallback until recovery', async () => {
    const { fixture, page } = await renderLamp()
    ipc.mockReturnValueOnce(metadata)
      .mockReturnValueOnce({ ...metadata, stale: true })
      .mockReturnValueOnce({ ...metadata, label: 'Updated lamp' })
    await tools(page)
    await fixture.whenStable()
    button(page, 'Capabilities').click()
    await expect.poll(() => page.textContent).toContain(metadata.label)
    button(page, 'Refresh specification').click()
    await expect.poll(() => page.textContent).toContain('cached specification may be outdated')
    expect(page.textContent).toContain('read-only')
    expect(page.textContent).toContain(metadata.label)
    expect(ipc).toHaveBeenLastCalledWith('get_spec', {
      sessionId: first.id, model: lamp.model, specType: lamp.spec_type, refresh: true,
    })
    button(page, 'Refresh specification').click()
    await expect.poll(() => page.textContent).toContain('Updated lamp')
    expect(page.textContent).not.toContain('outdated')
    expect(page.textContent).not.toContain(revealed)
  })

  it('retries a failed explicit refresh of a missing pin and resets on reopen', async () => {
    const { fixture, page } = await renderLamp()
    ipc.mockReturnValueOnce(null)
      .mockRejectedValueOnce('offline')
      .mockReturnValueOnce(metadata)
      .mockRejectedValueOnce('offline')
      .mockReturnValueOnce(null)
    await tools(page)
    await fixture.whenStable()
    button(page, 'Capabilities').click()
    await expect.poll(() => page.textContent).toContain('No published MIoT specification')
    button(page, 'Refresh specification').click()
    await expect.poll(() => page.textContent).toContain('Specification unavailable')
    button(page, 'Retry').click()
    await expect.poll(() => page.textContent).toContain(metadata.label)
    const args = { sessionId: first.id, model: lamp.model, specType: lamp.spec_type }
    expect(ipc).toHaveBeenLastCalledWith('get_spec', { ...args, refresh: true })

    button(page, 'Refresh specification').click()
    await expect.poll(() => page.textContent).toContain('Specification unavailable')
    button(page, 'Capabilities').click()
    await fixture.whenStable()
    button(page, 'Capabilities').click()
    await expect.poll(() => page.textContent).toContain('No published MIoT specification')
    expect(ipc).toHaveBeenLastCalledWith('get_spec', { ...args, refresh: false })
  })

  it('separates an unavailable catalog from an unsupported model and retries explicitly', async () => {
    const { fixture, page } = await renderLamp()
    ipc.mockRejectedValueOnce('secret').mockReturnValueOnce(null)
    await tools(page)
    await fixture.whenStable()
    button(page, 'Capabilities').click()
    await expect.poll(() => page.textContent).toContain('Specification unavailable')
    expect(page.textContent).not.toContain('secret')
    button(page, 'Retry').click()
    await expect.poll(() => page.textContent).toContain('No published MIoT specification')
    expect(page.textContent).not.toContain('Retry')
    expect(auth.session()).toEqual(first)
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['login', 'get_devices', 'get_spec', 'get_spec'])
    ipc.mockReturnValueOnce(metadata)
    button(page, 'Refresh specification').click()
    await expect.poll(() => page.textContent).toContain(metadata.label)
    expect(ipc).toHaveBeenLastCalledWith('get_spec', {
      sessionId: first.id, model: lamp.model, specType: lamp.spec_type, refresh: true,
    })
  })

  it('reveals only the requested desktop row and never puts its value in the list cache', async () => {
    const { fixture, page } = await renderLamp()
    await tools(page)
    expect(page.textContent).toContain('••••••••')
    expect(ipc).toHaveBeenCalledTimes(2)
    ipc.mockReturnValueOnce(revealed).mockReturnValueOnce(null)
    button(page, 'Reveal token').click()
    await expect.poll(() => page.textContent).toContain(revealed)
    expect(ipc).toHaveBeenLastCalledWith('reveal_token', {
      sessionId: first.id, tokenRef: lamp.tokenRef,
      target: { did: lamp.did, model: lamp.model, specType: lamp.spec_type },
    })
    expect(JSON.stringify(queries.getQueriesData({}))).not.toContain(revealed)
    button(page, 'Hide token').click()
    await fixture.whenStable()
    expect(page.innerHTML).not.toContain(revealed)
    button(page, 'Reveal token').click()
    await expect.poll(() => page.textContent).toContain('Token unavailable')
    expect(page.innerHTML).not.toContain(revealed)
    expect(ipc).toHaveBeenCalledTimes(4)
  })

  for (const change of ['hide', 'close', 'session renewal', 'device replacement']) {
    it(`ignores an outstanding desktop reveal after ${change}`, async () => {
      const { fixture, page } = await renderLamp()
      const late = pending<string>()
      ipc.mockReturnValueOnce(late.promise)
      await tools(page)
      button(page, 'Reveal token').click()
      await fixture.whenStable()
      if (change === 'hide') button(page, 'Hide token').click()
      else if (change === 'close') {
        page.querySelector<HTMLButtonElement>('app-device dialog [aria-label="Close"]')!.click()
      } else if (change === 'device replacement') {
        ipc.mockReturnValueOnce([replacementLamp])
        page.querySelector<HTMLButtonElement>('app-device [aria-label="Refresh device"]')!.click()
        await expect.poll(() => page.textContent).toContain('New lamp')
        await tools(page)
      } else auth.session.set({ ...auth.session()!, revision: 1 })
      await fixture.whenStable()
      late.resolve(revealed)
      await fixture.whenStable()
      expect(page.innerHTML).not.toContain(revealed)
      if (change !== 'close') expect(button(page, 'Reveal token')).toBeTruthy()
    })
  }

  for (const change of ['card refresh', 'region', 'account', 'logout']) {
    it(`drops a revealed token and late specification after ${change}`, async () => {
      const { fixture, page } = await renderLamp()
      const lookup = pending<unknown>()
      const replacement = replacementLamp
      ipc.mockReturnValueOnce(revealed).mockReturnValueOnce(lookup.promise)
      await tools(page)
      await fixture.whenStable()
      button(page, 'Reveal token').click()
      button(page, 'Capabilities').click()
      await expect.poll(() => page.textContent).toContain('Loading published')
      expect(page.textContent).toContain(revealed)
      if (change === 'card refresh') {
        ipc.mockReturnValueOnce([replacement])
        page.querySelector<HTMLButtonElement>('app-device [aria-label="Refresh device"]')!.click()
      } else if (change === 'logout') {
        await auth.logout()
      } else {
        ipc.mockReturnValueOnce(second).mockReturnValueOnce([replacement])
        if (change === 'region') await auth.setCountry(first.id, 'us')
        else await auth.login(credentials)
      }
      await expect.poll(() => page.textContent).not.toContain(lamp.name)
      lookup.resolve(metadata)
      await fixture.whenStable()
      // Same device, fresh details. A different sign-in still closes the panel.
      if (change === 'card refresh') expect(button(page, 'Reveal token')).toBeTruthy()
      else expect(page.querySelector('app-device-details')).toBeNull()
      if (change !== 'logout' && change !== 'card refresh') {
        await expect.poll(() => page.textContent).toContain(replacement.name)
        await tools(page)
        await fixture.whenStable()
      }
      for (const field of [revealed, replacement.tokenRef, metadata.label]) {
        expect(page.textContent).not.toContain(field)
      }
    })
  }

  it('hides device details when a refresh no longer finds the device', async () => {
    const old = { did: '1', name: 'Removed device', model: 'dummy', isOnline: true }
    ipc.mockReturnValueOnce(first).mockReturnValueOnce([old]).mockReturnValueOnce([])
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain(old.name)
    page.querySelector<HTMLButtonElement>('app-device [aria-label="Refresh device"]')!.click()
    await expect.poll(() => page.textContent).toContain('No devices found')
    expect(page.textContent).not.toContain(old.name)
    expect(page.querySelector('app-device [aria-label="Execute command"]')).toBeNull()
  })

  it('replaces cards and dialogs even when the same device ID recurs in another region', async () => {
    const old = { did: '1', name: 'First device', model: 'dummy', isOnline: true }
    const current = { ...old, name: 'Second device' }
    const list = pending<unknown[]>()
    ipc
      .mockReturnValueOnce(first)
      .mockReturnValueOnce([old])
      .mockReturnValueOnce(second)
      .mockReturnValueOnce(list.promise)
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain(old.name)
    await openCommand(page)
    await fixture.whenStable()
    expect(page.querySelector('dialog[open]')?.textContent).toContain(old.name)
    await auth.setCountry(first.id, 'us')
    await fixture.whenStable()
    expect(page.textContent).not.toContain(old.name)
    expect(page.querySelector('dialog[open]')).toBeNull()
    expect(ipc).toHaveBeenCalledWith('get_devices', { sessionId: 2 })
    list.resolve([current])
    await expect.poll(() => page.textContent).toContain(current.name)
    expect(queries.getQueryData(['device', 1, '1'])).toBeUndefined()
    await auth.logout()
    await fixture.whenStable()
    expect(page.textContent).not.toContain(current.name)
    expect(queries.getQueryData(['device', 2, '1'])).toBeUndefined()
  })

  for (const command of ['get_devices', 'get_device', 'call_device']) {
    it('expires the current session only on typed expiry from ' + command, async () => {
      ipc.mockResolvedValueOnce(first)
      await auth.login(credentials)
      queries.setQueryData(['devices', 1], ['old'])
      ipc.mockRejectedValue({ kind: 'SessionExpired' })
      const mi = TestBed.inject(MiService)
      const result =
        command === 'get_devices'
          ? mi.getDevices()
          : command === 'get_device'
            ? mi.getDevice('1')
            : mi.callDevice({ ...raw, method: 'set' })
      await expect(result).rejects.toMatchObject({ kind: 'SessionExpired' })
      expect(auth.session()).toBeNull()
      expect(auth.notice()).toContain('expired')
      expect(queries.getQueryData(['devices', 1])).toBeUndefined()
      expect(navigate).toHaveBeenCalledWith('/login')
    })
  }

  const saved = {
    id: 'opaque-id',
    mask: '12•••••34',
    country: 'us',
    status: 'Ready',
    profile: 'opaque-profile',
  } as const
  const verified = { ...second, account: saved.id, profile: saved.profile, warning: false }
  const replacement = { ...saved, id: 'new-key' }

  for (const warningFirst of [false, true]) {
    const order = warningFirst ? 'before' : 'after'
    it('keeps a cleanup warning delivered ' + order + ' the interim key change', async () => {
      auth.session.set(verified)
      auth.accounts.set([saved])
      const early = { ...verified, account: replacement.id, revision: 1 }
      const final = { ...early, warning: true, revision: 2 }
      const leader = pending<unknown>()
      const other = pending<unknown>()
      mockIPC((name) => {
        if (name === 'get_devices') return leader.promise
        if (name === 'get_device') return other.promise
        if (name === 'saved_accounts') return [replacement]
        throw new Error('Unexpected command')
      })
      const mi = TestBed.inject(MiService)
      const list = mi.getDevices()
      const device = mi.getDevice('1')
      const finish = async () => {
        leader.resolve({ session: final, result: { Ok: [] } })
        await list
      }
      if (warningFirst) await finish()
      other.resolve({ session: early, result: { Ok: [] } })
      await device
      if (!warningFirst) await finish()
      expect(auth.session()).toEqual(final)
      expect(auth.notice()).toContain('saved accounts could not be updated')
      await expect.poll(() => auth.currentAccount()).toEqual(replacement)
    })
  }

  for (const rotated of [true, false]) {
    const outcome = rotated ? 'rotation' : 'a failed save'
    it('uses the actual saved keys on expiry after ' + outcome, async () => {
      auth.session.set(verified)
      auth.accounts.set([saved])
      const actual = rotated ? [{ ...replacement, status: 'Expired' }] : [saved]
      const late = pending<unknown>()
      mockIPC((name) => {
        if (name === 'get_device') return late.promise
        if (name === 'get_devices') throw { kind: 'SessionExpired' }
        if (name === 'saved_accounts') return actual
        throw new Error('Unexpected command')
      })
      const mi = TestBed.inject(MiService)
      const stale = mi.getDevice('1')
      await expect(mi.getDevices()).rejects.toMatchObject({ kind: 'SessionExpired' })
      const account = rotated ? replacement.id : null
      const session = { ...verified, account, warning: !rotated, revision: 1 }
      late.resolve({ session, result: { Ok: [] } })
      await expect(stale).rejects.toMatchObject({ kind: 'StaleSession' })
      expect(auth.session()).toBeNull()
      expect(auth.accounts()).toEqual(actual)
      expect(auth.notice()).toContain('Sign in again')
    })
  }

  it('reconciles a rotated key when switching to a memory-only account and signing out', async () => {
    auth.session.set(verified)
    auth.accounts.set([saved])
    const late = pending<unknown>()
    mockIPC((name) => {
      if (name === 'get_device') return late.promise
      if (name === 'login') return { ...first, account: null, warning: false }
      if (name === 'saved_accounts') return [replacement]
      if (name === 'logout') return
      throw new Error('Unexpected command')
    })
    const stale = TestBed.inject(MiService).getDevice('1')
    await auth.login(credentials)
    const session = { ...verified, account: replacement.id, revision: 1 }
    late.resolve({ session, result: { Ok: [] } })
    await expect(stale).rejects.toMatchObject({ kind: 'StaleSession' })
    expect(auth.accounts()).toEqual([replacement])
    await auth.logout()
    expect(auth.accounts()).toEqual([replacement])
    expect(auth.session()).toBeNull()
  })

  it('retries a failed picker refresh on sign-out and preserves a sign-out warning', async () => {
    auth.session.set(verified)
    auth.accounts.set([saved])
    ipc
      .mockResolvedValueOnce({ ...first, account: null, warning: false })
      .mockRejectedValueOnce({ kind: 'StorageUnavailable' })
      .mockRejectedValueOnce({ kind: 'StorageUnavailable' })
      .mockResolvedValueOnce([replacement])
    await auth.login(credentials)
    expect(auth.notice()).toContain('Could not refresh saved accounts')
    await auth.logout()
    expect(auth.accounts()).toEqual([replacement])
    expect(auth.notice()).toContain('Automatic sign-in may still be enabled')
    expect(ipc.mock.calls.map(([name]) => name)).toEqual([
      'login',
      'saved_accounts',
      'logout',
      'saved_accounts',
    ])
  })

  it('ignores a delayed picker refresh after expiry and another saved sign-in', async () => {
    auth.session.set(verified)
    auth.accounts.set([saved])
    const delayed = pending<unknown>()
    const other = { ...first, account: replacement.id, warning: false }
    ipc
      .mockRejectedValueOnce({ kind: 'SessionExpired' })
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(other)
      .mockResolvedValueOnce([replacement])
    const expired = TestBed.inject(MiService).getDevices()
    await expect.poll(() => auth.session()).toBeNull()
    await auth.login({ ...credentials, remember: true })
    delayed.resolve([{ ...saved, status: 'Expired' }])
    await expect(expired).rejects.toMatchObject({ kind: 'SessionExpired' })
    expect(auth.accounts()).toEqual([replacement])
    expect(auth.session()).toEqual(other)
    expect(auth.notice()).toBe('')
  })

  for (const command of ['get_devices', 'get_device', 'call_device']) {
    it(
      'keeps a memory-only renewal from ' +
        command +
        ' across a late reply without loading accounts',
      async () => {
        const initial = { ...first, account: null, warning: false }
        auth.session.set(initial)
        const renewed = { ...initial, revision: 1 }
        const late = pending<unknown>()
        const requests: string[] = []
        mockIPC((name) => {
          requests.push(name)
          if (requests.length === 1) return late.promise
          if (name === 'saved_accounts') return []
          return {
            session: renewed,
            result: name === 'call_device' ? { Err: { kind: 'CommandInterrupted' } } : { Ok: [] },
          }
        })
        const mi = TestBed.inject(MiService)
        const old = mi.getDevice('old')
        if (command === 'call_device')
          await expect(mi.callDevice({ ...raw, method: 'write' })).rejects.toMatchObject({
            kind: 'CommandInterrupted',
          })
        else if (command === 'get_device') await mi.getDevice('other')
        else await mi.getDevices()
        expect(auth.session()).toEqual(renewed)
        late.resolve({ session: initial, result: { Ok: [] } })
        await old
        expect(auth.session()).toEqual(renewed)
        expect(requests).toEqual(['get_device', command])
      }
    )
  }

  it('updates the protected account key without replacing the device cache or replaying an RPC', async () => {
    auth.session.set(verified)
    auth.accounts.set([saved])
    const next = { ...saved, id: 'new-key' }
    const rotated = { ...verified, account: next.id, revision: 1 }
    queries.setQueryData(['devices', verified.id], ['cached'])
    const commands: string[] = []
    mockIPC((name) => {
      commands.push(name)
      if (name === 'saved_accounts') return [next]
      if (name === 'call_device')
        return { session: rotated, result: { Err: { kind: 'CommandInterrupted' } } }
      throw new Error('Unexpected command')
    })
    const mi = TestBed.inject(MiService)
    await expect(mi.callDevice({ ...raw, method: 'write' })).rejects.toThrow(
      /command was not repeated/
    )
    await expect.poll(() => auth.currentAccount()).toEqual(next)
    expect(auth.session()).toEqual(rotated)
    expect(queries.getQueryData(['devices', verified.id])).toEqual(['cached'])
    expect(commands).toEqual(['call_device', 'saved_accounts'])
    expect(navigate).not.toHaveBeenCalled()
  })

  it('shows a renewal storage warning and ignores late metadata for the old key', async () => {
    auth.session.set(verified)
    auth.accounts.set([saved])
    const late = pending<unknown>()
    const memory = { ...verified, account: null, warning: true, revision: 1 }
    mockIPC((name) => {
      if (name === 'get_device') return late.promise
      if (name === 'get_devices') return { session: memory, result: { Ok: [] } }
      if (name === 'saved_accounts') return [saved]
      throw new Error('Unexpected command')
    })
    const mi = TestBed.inject(MiService)
    const old = mi.getDevice('1')
    expect(await mi.getDevices()).toEqual([])
    late.resolve({ session: verified, result: { Ok: [] } })
    expect(await old).toBeNull()
    expect(auth.session()).toEqual(memory)
    expect(auth.notice()).toContain('saved accounts could not be updated')
    expect(navigate).not.toHaveBeenCalled()
  })

  function boot(restore: string | null = saved.id) {
    mockIPC((name, args) => {
      if (name === 'frontend_ready')
        return { frontend: 8, session: null, accounts: [saved], restore, warning: false }
      if (name === 'get_countries') return [['us', 'USA']]
      if (name === 'saved_accounts') return [saved]
      if (name === 'prepare_catalog') return prepare()
      return dispatch(name, args)
    })
    return auth.init()
  }

  function button(page: HTMLElement, text: string) {
    return Array.from(page.querySelectorAll('button')).find((b) =>
      b.textContent.includes(text)
    )!
  }

  const light = { ...lamp, model: 'yeelink.light.color4', lanControl: true }

  // The setup row lives in Settings. Opening Settings itself asks nothing of a light.
  const gear = (page: HTMLElement) =>
    page.querySelector<HTMLButtonElement>('header [aria-label^="Settings"]')!
  const settings = (page: HTMLElement) =>
    page.querySelector<HTMLDialogElement>('app-settings-dialog dialog')!
  async function openSettings(page: HTMLElement, fixture: { whenStable(): Promise<unknown> }) {
    const reads = ipc.mock.calls.filter(([cmd]) => cmd === 'read_lan_control').length
    gear(page).focus()
    gear(page).click()
    await fixture.whenStable()
    expect(settings(page).open).toBe(true)
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'read_lan_control')).toHaveLength(reads)
    return button(settings(page), 'Set up Yeelight LAN control')
  }
  const blocked = (row: HTMLElement) => row.getAttribute('aria-disabled') === 'true'

  it('opens once after the selected login and inventory, and hands LAN grants back to the cards on close', async () => {
    const list = pending<unknown[]>()
    const read = vi.mocked(MiService.prototype.getReadings)
    vi.stubGlobal('IntersectionObserver', undefined)
    try {
      ipc.mockImplementation((cmd) => {
        if (cmd === 'login') return first
        if (cmd === 'get_devices') return list.promise
        if (cmd === 'read_lan_control')
          return { kind: 'Available', enabled: true, ticket: 'private' }
        throw new Error('Unexpected command')
      })
      const login = TestBed.createComponent(LoginPageComponent)
      await login.whenStable()
      login.componentInstance.form.setValue(credentials)
      login.nativeElement.querySelector('[aria-describedby=setup-tip]').click()
      await login.componentInstance.login()
      login.destroy()
      const fixture = TestBed.createComponent(DevicesPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await fixture.whenStable()
      expect(page.querySelector('app-lan-setup')).toBeNull()
      list.resolve([light])
      const dialog = () => page.querySelector<HTMLDialogElement>('app-lan-setup dialog[open]')
      await expect.poll(() => dialog()?.textContent).toContain('All set')
      expect(dialog()!.textContent).not.toMatch(/private|dummy-device-token/)
      expect(read).not.toHaveBeenCalled()
      expect(dialog()!.querySelector('details')!.open).toBe(false)
      dialog()!.querySelector('details')!.open = true
      button(dialog()!, 'Done').click()
      await expect
        .poll(() => ipc.mock.calls.filter(([cmd]) => cmd === 'read_lan_control').length)
        .toBe(2)
      await fixture.whenStable()
      expect(page.querySelector('article app-lan-control')).toBeNull()
      expect(document.activeElement === gear(page)).toBe(true)
      ;(await openSettings(page, fixture)).click()
      await expect.poll(() => dialog()?.textContent).toContain('All set')
      expect(settings(page).open).toBe(false)
      expect(dialog()!.querySelector('details')!.open).toBe(false)
      expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual([
        'login',
        'get_devices',
        'read_lan_control',
        'read_lan_control',
        'cache_size',
        'read_lan_control',
      ])
      // A sibling request can renew the session while setup owns the LAN grants.
      const original = dialog()
      auth.session.update((session) => ({ ...session!, revision: 1 }))
      await expect
        .poll(() => ipc.mock.calls.filter(([cmd]) => cmd === 'read_lan_control').length)
        .toBe(4)
      await expect.poll(() => dialog()?.textContent).toContain('All set')
      expect(dialog() === original).toBe(true)
      expect(read).toHaveBeenCalledTimes(1)
      dialog()!.dispatchEvent(new Event('cancel', { cancelable: true }))
      await fixture.whenStable()
      fixture.destroy()
      const next = TestBed.createComponent(DevicesPageComponent)
      await next.whenStable()
      expect(next.nativeElement.querySelector('app-lan-setup')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('waits for every card inventory refresh and opens setup only on a new request', async () => {
    const update = pending<unknown[]>()
    const failure = pending<unknown[]>()
    const { page, fixture } = await renderLampList()
    const open = await openSettings(page, fixture)
    const refresh = page.querySelectorAll<HTMLButtonElement>(
      'article [aria-label="Refresh device"]'
    )
    ipc.mockReturnValueOnce(update.promise).mockReturnValueOnce(failure.promise)
    refresh[0].click()
    refresh[1].click()
    // The button may still look enabled until Angular renders the pending state.
    open.click()
    await fixture.whenStable()
    expect(blocked(open)).toBe(true)
    expect(open.textContent).toContain('once devices finish updating')
    // The blocked click leaves Settings as it is and opens nothing later.
    expect(settings(page).open).toBe(true)
    expect(page.querySelector('app-lan-setup')).toBeNull()
    failure.reject({ kind: 'RequestFailed' })
    await expect.poll(() => page.textContent).toContain('Device request failed')
    expect(blocked(open)).toBe(true)
    update.resolve([{ ...light, name: 'Renamed' }])
    await expect.poll(() => blocked(open)).toBe(false)
    expect(page.querySelector('app-lan-setup')).toBeNull()
    open.click()
    await expect.poll(() => !!button(page, 'Turn on for 2 lights')).toBe(true)
    expect(page.querySelector('app-lan-setup')!.textContent).toContain('Renamed')
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'get_device')).toHaveLength(2)
    expect(ipc.mock.calls.some(([cmd]) => cmd === 'set_light')).toBe(false)
  })

  async function renderLampList() {
    ipc.mockImplementation((cmd) => {
      if (cmd === 'login') return first
      if (cmd === 'get_devices') return [light, { ...light, did: '2', name: 'Hall' }]
      if (cmd === 'read_lan_control') return { kind: 'Available', enabled: false, ticket: 'test' }
      throw new Error('Unexpected command')
    })
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => !!button(page, 'Set up Yeelight LAN control')).toBe(true)
    return { page, fixture }
  }

  it('keeps setup available when Settings hides the switch on cards', async () => {
    const { page, fixture } = await renderLampList()
    const trigger = await openSettings(page, fixture)
    const group = settings(page).querySelector<HTMLElement>('[aria-labelledby=yeelight-title]')!
    try {
      expect(button(group, 'When disabled').getAttribute('aria-pressed')).toBe('true')
      button(group, 'Never').click()
      await fixture.whenStable()
      expect(button(group, 'Never').getAttribute('aria-pressed')).toBe('true')
      expect(localStorage.getItem('yeelight-cards-v1')).toBe('Never')
      const reads = () => ipc.mock.calls.filter(([cmd]) => cmd === 'read_lan_control').length
      const before = reads()
      trigger.click()
      await expect.poll(() => !!button(page, 'Turn on for 2 lights')).toBe(true)
      expect(reads()).toBe(before + 2)
      expect(ipc.mock.calls.some(([cmd]) => cmd === 'set_light')).toBe(false)
    } finally {
      localStorage.removeItem('yeelight-cards-v1')
    }
  })

  it('returns from LAN setup to the Settings trigger without applying a selection', async () => {
    const { page, fixture } = await renderLampList()
    const trigger = await openSettings(page, fixture)
    const sheet = settings(page).querySelector<HTMLElement>('.modal-box')!
    sheet.scrollTop = 42
    trigger.click()
    await expect.poll(() => !!button(page, 'Turn on for 2 lights')).toBe(true)
    const lan = page.querySelector<HTMLDialogElement>('app-lan-setup dialog[open]')!
    expect(page.querySelectorAll('dialog[open]')).toHaveLength(1)
    expect(lan.querySelectorAll('[title=Back]')).toHaveLength(1)
    button(lan, 'Back').click()
    await fixture.whenStable()
    expect(page.querySelectorAll('dialog[open]')).toHaveLength(1)
    expect(settings(page).open).toBe(true)
    expect(document.activeElement === trigger).toBe(true)
    expect(sheet.scrollTop).toBe(42)
    expect(ipc.mock.calls.some(([cmd]) => cmd === 'set_light')).toBe(false)
    trigger.click()
    await expect.poll(() => !!button(page, 'Turn on for 2 lights')).toBe(true)
    const nested = page.querySelector<HTMLDialogElement>('app-lan-setup dialog[open]')!
    expect(nested.textContent).not.toContain('Not now')
    nested.dispatchEvent(new Event('cancel', { cancelable: true }))
    await fixture.whenStable()
    expect(page.querySelector('dialog[open]')).toBeNull()
    expect(document.activeElement === gear(page)).toBe(true)
  })

  it('keeps startup setup standalone and returns from its server picker without switching', async () => {
    ipc.mockReturnValueOnce(first).mockReturnValueOnce([])
    await auth.login(credentials, () => true)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain('No supported lights')
    const lan = page.querySelector<HTMLDialogElement>('app-lan-setup dialog[open]')!
    expect(lan.querySelector('[title=Back]')).toBeNull()
    const trigger = button(lan, 'Change server')
    trigger.click()
    await fixture.whenStable()
    const country = page.querySelector<HTMLDialogElement>('app-set-country-dialog dialog[open]')!
    expect(page.querySelectorAll('dialog[open]')).toHaveLength(1)
    const select = country.querySelector('select')!
    select.value = 'us'
    button(country, 'Back').click()
    await fixture.whenStable()
    expect(select.value).toBe('cn')
    expect(lan.open).toBe(true)
    expect(document.activeElement === trigger).toBe(true)
    expect(country.open).toBe(false)
    trigger.click()
    await fixture.whenStable()
    expect(country.textContent).not.toContain('Cancel')
    country.dispatchEvent(new Event('cancel', { cancelable: true }))
    await fixture.whenStable()
    expect(page.querySelector('dialog[open]')).toBeNull()
    button(page, 'Server').click()
    await fixture.whenStable()
    expect(country.open).toBe(true)
    expect(country.querySelector('[title=Back]')).toBeNull()
    button(country, 'Cancel').click()
    await fixture.whenStable()
    expect(country.open).toBe(false)
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['login', 'get_devices'])
  })

  it('blocks Back during a server change and restores it after failure', async () => {
    const change = pending<Session>()
    ipc.mockReturnValueOnce(first).mockReturnValueOnce([]).mockReturnValueOnce(change.promise)
    await auth.login(credentials, () => true)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain('No supported lights')
    const lan = page.querySelector<HTMLDialogElement>('app-lan-setup dialog[open]')!
    button(lan, 'Change server').click()
    await fixture.whenStable()
    const picker = page.querySelector<HTMLDialogElement>('app-set-country-dialog dialog[open]')!
    const select = picker.querySelector('select')!
    select.value = 'us'
    const back = button(picker, 'Back')
    select.form!.requestSubmit()
    back.click()
    await fixture.whenStable()
    expect(back.disabled).toBe(true)
    expect(picker.open).toBe(true)
    change.reject({ kind: 'InvalidCountry' })
    await expect.poll(() => back.disabled).toBe(false)
    back.click()
    await fixture.whenStable()
    expect(lan.open).toBe(true)
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'set_country')).toHaveLength(1)
  })

  it('counts a verified local reading even when cloud inventory says offline', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    try {
      const desk = { ...light, localControl: true, isOnline: false }
      vi.mocked(MiService.prototype.getReadings).mockResolvedValue({
        kind: 'Available',
        verifySpec: false,
        truncated: false,
        local: 'Active',
        services: [],
        lights: [
          {
            field: 'Power',
            state: { kind: 'Value', value: true, choice: null },
            control: { ticket: 'on', domain: { kind: 'Toggle' } },
          },
        ],
      })
      ipc.mockReturnValueOnce(first).mockReturnValueOnce([desk])
      await auth.login(credentials)
      const fixture = TestBed.createComponent(DevicesPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await expect.poll(() => !!page.querySelector('article [role=switch]')).toBe(true)
      await fixture.whenStable()
      expect(page.textContent).toContain('1 of 1 online')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('filters cards locally, keeps the full setup list and clears search in place', async () => {
    const { page, fixture } = await renderLampList()
    const search = page.querySelector<HTMLInputElement>('[aria-label="Search devices"]')!
    const cards = [...page.querySelectorAll<HTMLElement>('app-device')]
    const filter = async (value: string) => {
      search.value = value
      search.dispatchEvent(new Event('input'))
      await fixture.whenStable()
      return cards.map((card) => card.hidden)
    }
    expect(await filter('  deSK ')).toEqual([false, true])
    expect(page.textContent).toContain('2 of 2 online')
    expect(await filter('COLOR4')).toEqual([false, false])
    expect(await filter('192.0.2.1')).toEqual([false, false])
    expect(await filter('dummy-id')).toEqual([false, true])
    expect(await filter(light.tokenRef)).toEqual([true, true])
    expect(page.textContent).toContain('No matching devices.')
    page.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click()
    await fixture.whenStable()
    expect(document.activeElement).toBe(search)
    expect(search.value).toBe('')
    expect(await filter('hall')).toEqual([true, false])
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await fixture.whenStable()
    expect(cards.every((card) => !card.hidden)).toBe(true)
    expect([...page.querySelectorAll('app-device')]).toEqual(cards)
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'get_devices')).toHaveLength(1)
    await filter('hall')
    const setup = await openSettings(page, fixture)
    setup.click()
    await expect.poll(() => !!button(page, 'Turn on for 2 lights')).toBe(true)
  })

  it.each([
    ['Rejected', 'Request rejected'],
    ['Unknown', 'Delivery uncertain'],
  ] as const)('keeps the %s outcome visible beside search results', async (kind, notice) => {
    vi.stubGlobal('IntersectionObserver', undefined)
    try {
      vi.mocked(MiService.prototype.getReadings).mockResolvedValue({
        kind: 'Available',
        verifySpec: false,
        truncated: false,
        services: [],
        lights: [
          {
            field: 'Power',
            state: { kind: 'Value', value: true, choice: null },
            control: { ticket: 'on', domain: { kind: 'Toggle' } },
          },
        ],
      })
      const reply = pending<{ kind: typeof kind }>()
      const send = vi.spyOn(MiService.prototype, 'setLight').mockReturnValue(reply.promise)
      const { page, fixture } = await renderLampList()
      const card = page.querySelector<HTMLElement>('app-device')!
      const power = () => card.querySelector<HTMLButtonElement>('article [role=switch]')
      await expect.poll(() => !!power()).toBe(true)
      power()!.click()
      await expect.poll(() => send.mock.calls.length).toBe(1)
      const search = page.querySelector<HTMLInputElement>('[aria-label="Search devices"]')!
      search.value = 'hall'
      search.dispatchEvent(new Event('input'))
      fixture.detectChanges()
      expect(card.hidden).toBe(false)
      reply.resolve({ kind })
      await expect.poll(() => card.querySelector('article [role=status]')?.textContent).toContain(notice)
      expect(card.hidden).toBe(false)
      expect(page.textContent).toContain('Devices found: 1')
      const refresh = card.querySelector<HTMLButtonElement>('[aria-label="Refresh device"]')!
      ipc.mockRejectedValueOnce({ kind: 'RequestFailed' })
      refresh.click()
      await expect.poll(() => card.textContent).toContain('Device request failed')
      expect(card.hidden).toBe(false)
      expect(card.textContent).toContain(notice)
      ipc.mockResolvedValueOnce([light])
      refresh.click()
      await expect.poll(() => card.hidden).toBe(true)
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('searches refreshed values and drops stale results when an identity is ambiguous', async () => {
    const { page, fixture } = await renderLampList()
    const search = page.querySelector<HTMLInputElement>('[aria-label="Search devices"]')!
    const card = page.querySelector<HTMLElement>('app-device')!
    search.value = 'desk'
    search.dispatchEvent(new Event('input'))
    await fixture.whenStable()
    ipc.mockResolvedValueOnce([{ ...light, name: 'Лампа' }])
    card.querySelector<HTMLButtonElement>('[aria-label="Refresh device"]')!.click()
    await expect.poll(() => card.hidden).toBe(true)
    search.value = 'ЛАМПА'
    search.dispatchEvent(new Event('input'))
    await fixture.whenStable()
    expect(card.hidden).toBe(false)
    queries.setQueryData(['devices', first.id], [light, { ...light, name: 'Лампа' }])
    await expect.poll(() => card.textContent).toContain('Device unavailable')
    expect(card.hidden).toBe(false)
    expect(page.querySelectorAll('app-device')).toHaveLength(1)
  })

  it('keeps setup blocked after closing a command until its refresh finishes', async () => {
    const update = pending<unknown[]>()
    const { page, fixture } = await renderLampList()
    await openCommand(page)
    const dialog = page.querySelector<HTMLDialogElement>('app-execute-command-dialog dialog')!
    const method = dialog.querySelector('input')!
    ipc.mockReturnValueOnce([]).mockReturnValueOnce(update.promise)
    method.value = 'get_status'
    method.dispatchEvent(new Event('input'))
    method.form!.requestSubmit()
    await expect.poll(() => dialog.querySelectorAll('textarea')[1].value).toBe('[]')
    dialog.querySelector<HTMLButtonElement>('[aria-label=Close]')!.click()
    await expect.poll(() => ipc.mock.calls.at(-1)?.[0]).toBe('get_device')
    await fixture.whenStable()
    const open = await openSettings(page, fixture)
    expect(blocked(open)).toBe(true)
    open.click()
    expect(page.querySelector('app-lan-setup')).toBeNull()
    update.resolve([])
    await expect.poll(() => blocked(open)).toBe(false)
    open.click()
    await expect.poll(() => !!button(page, 'Turn on for 1 light')).toBe(true)
    expect(page.querySelector('app-lan-setup')!.textContent).not.toContain(light.name)
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'call_device')).toHaveLength(1)
  })

  it('ignores a superseded refresh during a batch but still stops for a real replacement', async () => {
    const late = pending<unknown[]>()
    const sent = pending<unknown>()
    const { page, fixture } = await renderLampList()
    ipc.mockReturnValueOnce(late.promise)
    page.querySelector<HTMLButtonElement>('article [aria-label="Refresh device"]')!.click()
    await fixture.whenStable()
    queries.setQueryData(
      ['devices', first.id],
      [
        { ...light, name: 'Current' },
        { ...light, did: '2' },
        { ...light, did: '3' },
      ]
    )
    await expect.poll(() => page.textContent).toContain('Current')
    ;(await openSettings(page, fixture)).click()
    await expect.poll(() => !!button(page, 'Turn on for 3 lights')).toBe(true)
    const setup = page.querySelector<HTMLDialogElement>('app-lan-setup dialog')!
    ipc.mockReturnValueOnce(sent.promise).mockReturnValueOnce(sent.promise)
    button(setup, 'Turn on for 3 lights').click()
    await expect.poll(() => !!button(setup, 'Stop')).toBe(true)
    late.resolve([{ ...light, name: 'Superseded' }])
    await fixture.whenStable()
    expect(setup.open).toBe(true)
    expect(page.textContent).not.toContain('Superseded')
    queries.setQueryData(['devices', first.id], [light])
    await expect.poll(() => page.querySelector('app-lan-setup')).toBeNull()
    sent.resolve({ kind: 'Unknown' })
    await fixture.whenStable()
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'set_light')).toHaveLength(2)
  })

  it('keeps setup out of an open device panel and dismisses it if inventory is replaced', async () => {
    ipc.mockImplementation((cmd) => {
      if (cmd === 'login') return first
      if (cmd === 'get_devices') return [light]
      if (cmd === 'read_lan_control') return { kind: 'Available', enabled: false, ticket: 'test' }
      throw new Error('Unexpected command')
    })
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    const open = () => button(page, 'Set up Yeelight LAN control')
    await expect.poll(() => !!open()).toBe(true)
    page.querySelector<HTMLButtonElement>('article [aria-haspopup]')!.click()
    await fixture.whenStable()
    expect(blocked(open())).toBe(true)
    open().click()
    expect(page.querySelector('app-lan-setup')).toBeNull()
    page.querySelector<HTMLDialogElement>('app-device dialog[open]')!.close()
    await expect.poll(() => blocked(open())).toBe(false)
    ;(await openSettings(page, fixture)).click()
    await expect.poll(() => !!button(page, 'Turn on for 1 light')).toBe(true)
    queries.setQueryData(['devices', first.id], [light, { ...light, did: 'new' }])
    await expect.poll(() => page.querySelectorAll('article').length).toBe(2)
    await fixture.whenStable()
    expect(!!page.querySelector('app-lan-setup')).toBe(false)
    expect(ipc.mock.calls.some(([cmd]) => cmd === 'set_light')).toBe(false)
    expect(document.activeElement === gear(page)).toBe(true)
    ;(await openSettings(page, fixture)).click()
    await expect.poll(() => !!button(page, 'Turn on for 2 lights')).toBe(true)
  })

  it('keeps LAN-only cards usable after reconnect until an explicit inventory refresh', async () => {
    const { page, fixture } = await renderLampList()
    auth.lanOnly.set(true)
    await fixture.whenStable()
    const count = () => ipc.mock.calls.filter(([name]) => name === 'get_devices').length
    expect(count()).toBe(1)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000)
    try {
      window.dispatchEvent(new Event('offline'))
      window.dispatchEvent(new Event('online'))
      await fixture.whenStable()
      expect(count()).toBe(1)
      page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!.click()
      await expect.poll(count).toBe(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('explains that setup needs Auto, and never opens a dropped request later', async () => {
    const { page, fixture } = await renderLampList()
    auth.lanOnly.set(true)
    const row = await openSettings(page, fixture)
    expect(blocked(row)).toBe(true)
    expect(row.textContent).toContain('Choose Auto first')
    row.click()
    auth.lanOnly.set(false)
    await fixture.whenStable()
    expect(page.querySelector('app-lan-setup')).toBeNull()
    expect(blocked(row)).toBe(false)
    expect(ipc.mock.calls.some(([cmd]) => cmd === 'read_lan_control')).toBe(false)
  })

  for (const route of [false, true]) {
    it('keeps setup from sign-in off open Settings, route changed ' + route, async () => {
      const list = pending<unknown[]>()
      ipc.mockImplementation((cmd) => {
        if (cmd === 'login') return first
        if (cmd === 'get_devices') return list.promise
        if (cmd === 'cache_size') return 0
        return { kind: 'Available', enabled: false, ticket: 'test' }
      })
      await auth.login(credentials, () => true)
      const fixture = TestBed.createComponent(DevicesPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await fixture.whenStable()
      gear(page).focus()
      gear(page).click()
      list.resolve([light])
      await expect.poll(() => page.textContent).toContain(light.name)
      await fixture.whenStable()
      expect(page.querySelectorAll('dialog[open]')).toHaveLength(1)
      if (route) {
        auth.lanOnly.set(true)
        await fixture.whenStable()
        auth.lanOnly.set(false)
      }
      button(settings(page), '✕').click()
      await fixture.whenStable()
      const setup = () => page.querySelector<HTMLDialogElement>('app-lan-setup dialog[open]')
      if (route) return expect(setup()).toBeNull()
      await expect.poll(() => !!button(page, 'Turn on for 1 light')).toBe(true)
      expect(page.querySelectorAll('dialog[open]')).toHaveLength(1)
      setup()!.dispatchEvent(new Event('cancel', { cancelable: true }))
      await fixture.whenStable()
      expect(page.querySelector('dialog[open]')).toBeNull()
      expect(document.activeElement === gear(page)).toBe(true)
    })
  }

  it('starts with the saved route before any device request and drops cloud-only choices', async () => {
    mockIPC((command) =>
      command === 'frontend_ready'
        ? { frontend: 8, session: null, accounts: [], lanOnly: true }
        : []
    )
    await auth.init()
    expect(auth.lanOnly()).toBe(true)
    const login = TestBed.createComponent(LoginPageComponent)
    await login.whenStable()
    expect(login.nativeElement.textContent).toContain('Remember me')
    expect(login.nativeElement.querySelector('[aria-describedby=setup-tip]')).toBeNull()
  })

  it('keeps one sign-in tip open across hover, pointer and keyboard input', async () => {
    auth.accounts.set([saved])
    const fixture = TestBed.createComponent(LoginPageComponent)
    await fixture.whenStable()
    const page: HTMLElement = fixture.nativeElement
    const [accounts, setup] = page.querySelectorAll<HTMLButtonElement>('app-help-tip button')
    const visible = async () => {
      await fixture.whenStable()
      return Array.from(page.querySelectorAll('[role=tooltip]:not(.invisible)'), (tip) => tip.id)
    }
    accounts.click()
    expect(await visible()).toEqual(['accounts-tip'])
    setup.closest('app-help-tip')!.dispatchEvent(new MouseEvent('mouseenter'))
    expect(await visible()).toEqual(['setup-tip'])
    setup.click()
    setup.querySelector('svg')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    expect(await visible()).toEqual(['setup-tip'])
    accounts.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    expect(await visible()).toEqual([])
    accounts.focus()
    expect(await visible()).toEqual(['accounts-tip'])
    const escape = () =>
      accounts.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    expect(escape()).toBe(false)
    expect(await visible()).toEqual([])
    expect(document.activeElement).toBe(accounts)
    expect(escape()).toBe(true)
    setup.focus()
    expect(await visible()).toEqual(['setup-tip'])
    setup.blur()
    expect(await visible()).toEqual([])
    expect(ipc).not.toHaveBeenCalled()
  })

  async function openThreeLightSetup() {
    const pendingWrite = pending<unknown>()
    ipc.mockImplementation((cmd) => {
      if (cmd === 'login') return first
      if (cmd === 'get_devices') return ['1', '2', '3'].map((did) => ({ ...light, did }))
      if (cmd === 'read_lan_control') return { kind: 'Available', enabled: false, ticket: 'test' }
      if (cmd === 'set_light') return pendingWrite.promise
      throw new Error('Unexpected command')
    })
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => !!button(page, 'Set up Yeelight LAN control')).toBe(true)
    expect(page.querySelector('app-lan-setup')).toBeNull()
    ;(await openSettings(page, fixture)).click()
    await expect.poll(() => !!button(page, 'Turn on for 3 lights')).toBe(true)
    const dialog = page.querySelector<HTMLDialogElement>('app-lan-setup dialog')!
    return { fixture, page, dialog, pendingWrite }
  }

  for (const [count, changed, sibling] of [
    [1, false, null], [3, false, null], [3, true, null],
    [1, false, 'supported'], [1, false, 'unsupported'],
  ] as const) {
    const outcome = changed ? 'retires setup for a different target' : 'keeps the LAN outcome'
    it(`${outcome} on verification renewal, lights ${count}, offline sibling ${sibling}`, async () => {
      ipc.mockResolvedValueOnce(first)
      await auth.login(credentials, () => !sibling)
      if (sibling) {
        vi.stubGlobal('IntersectionObserver', undefined)
        vi.mocked(MiService.prototype.getReadings).mockImplementation(async (device) =>
          device.did === '1' ? { kind: 'Offline' } : { kind: 'Unsupported' }
        )
      }
      const initial = auth.session()!
      const renewed = { ...initial, revision: 1 }
      const inventory = (revision: number) => ({
        version: 1,
        devices: Array.from({ length: count + Number(!!sibling) }, (_, i) => ({
          ...light,
          did: String(i),
          lanControl: i < count || sibling === 'supported',
          name: i >= count && sibling === 'unsupported' && revision ? 'Renamed' : light.name,
          rowRef: 'row' + i + revision,
          tokenRef: 'token' + i + revision,
          spec_type: changed && i === 2 && revision ? 'different' : light.spec_type,
        })),
      })
      const writes = vi.fn()
      mockIPC((cmd, args) => {
        if (cmd === 'cache_size') return 0
        if (cmd === 'get_devices')
          return { session: initial, inventory: inventory(0), result: { Ok: null } }
        if (cmd === 'read_lan_control')
          return {
            session: auth.session(),
            result: { Ok: { kind: 'Available', enabled: !!auth.session()?.revision, ticket: 'off' } },
          }
        if (cmd === 'set_light') {
          writes(args)
          return {
            session: renewed,
            inventory: inventory(1),
            result: { Ok: { kind: 'Acknowledged', pending: false, check: { kind: 'Renewed' } } },
          }
        }
        throw new Error('Unexpected command')
      })
      const fixture = TestBed.createComponent(DevicesPageComponent)
      const page: HTMLElement = fixture.nativeElement
      if (sibling) {
        try {
          await expect.poll(() => page.textContent).toContain('1 of 2 online')
          ;(await openSettings(page, fixture)).click()
        } finally {
          vi.unstubAllGlobals()
        }
      }
      const label = 'Turn on for ' + count + (count === 1 ? ' light' : ' lights')
      await expect.poll(() => !!button(page, label)).toBe(true)
      const dialog = page.querySelector<HTMLDialogElement>('app-lan-setup dialog')!
      button(dialog, label).click()
      await expect.poll(() => auth.session()?.revision).toBe(1)
      await expect
        .poll(() => queries.getQueryData<Device[]>(['devices', first.id])?.[0].rowRef)
        .toBe('row01')
      await fixture.whenStable()
      // Two slots can already be in flight. A third light must never be sent.
      expect(writes).toHaveBeenCalledTimes(Math.min(count, 2))
      expect(dialog.open).toBe(!changed)
      if (changed) return
      expect(dialog.textContent).toContain('may have changed')
      expect(dialog.textContent).toContain('Sent. Not confirmed')
      button(dialog, 'Check again').click()
      await expect.poll(() => dialog.textContent).toContain('All set')
      expect(writes).toHaveBeenCalledTimes(Math.min(count, 2))
    })
  }

  it('keeps focus in LAN setup after Stop while pending requests finish', async () => {
    const { fixture, dialog, pendingWrite } = await openThreeLightSetup()
    const tip = dialog.querySelector<HTMLButtonElement>('app-help-tip button')!
    tip.focus()
    await fixture.whenStable()
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    expect(tip.dispatchEvent(escape)).toBe(false)
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect(document.activeElement).toBe(tip)
    button(dialog, 'Turn on for 3 lights').click()
    await fixture.whenStable()
    const status = dialog.querySelector('[role=status]')
    const stop = button(dialog, 'Stop')
    expect(button(dialog, 'Back').disabled).toBe(true)
    button(dialog, 'Back').click()
    expect(dialog.open).toBe(true)
    stop.focus()
    stop.click()
    stop.click()
    await fixture.whenStable()
    expect(stop.disabled).toBe(true)
    expect(status?.textContent).toContain('Stopping')
    expect(document.activeElement).toBe(status)
    pendingWrite.resolve({ kind: 'Unknown' })
    await expect.poll(() => !!button(dialog, 'Done')).toBe(true)
    expect(document.activeElement).toBe(status)
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'set_light')).toHaveLength(2)
  })

  it('blocks Escape and duplicate confirmation, but a native close drops every unsent light', async () => {
    const { fixture, page, dialog, pendingWrite } = await openThreeLightSetup()
    const enable = button(dialog, 'Turn on for 3 lights')
    enable.click()
    enable.click()
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(dialog.open).toBe(true)
    dialog.close()
    pendingWrite.resolve({ kind: 'Unknown' })
    await fixture.whenStable()
    await expect.poll(() => page.querySelector('app-lan-setup') === null).toBe(true)
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'set_light')).toHaveLength(2)
    expect(page.textContent).not.toContain('Not confirmed')
  })

  it('offers the existing server picker without carrying setup across a region change', async () => {
    ipc
      .mockReturnValueOnce(first)
      .mockReturnValueOnce([])
      .mockReturnValueOnce(second)
      .mockReturnValueOnce([light])
    await auth.login(credentials, () => true)
    const page: HTMLElement = TestBed.createComponent(DevicesPageComponent).nativeElement
    await expect.poll(() => page.textContent).toContain('No supported lights on China')
    button(page.querySelector('app-lan-setup')!, 'Change server').click()
    await expect.poll(() => !!page.querySelector('app-set-country-dialog dialog[open]')).toBe(true)
    expect(page.querySelectorAll('dialog[open]')).toHaveLength(1)
    const select = page.querySelector<HTMLSelectElement>('dialog[open] select')!
    select.value = 'us'
    select.form!.requestSubmit()
    await expect.poll(() => page.textContent).toContain(light.name)
    expect(page.querySelector('app-lan-setup')).toBeNull()
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'set_light')).toHaveLength(0)
  })

  it('drops an unsubmitted setup choice on sign-out while already on the login page', async () => {
    auth.session.set({ ...first, account: null, warning: false })
    const fixture = TestBed.createComponent(LoginPageComponent)
    await fixture.whenStable()
    const checkbox = fixture.nativeElement.querySelector('[aria-describedby=setup-tip]')
    checkbox.click()
    await fixture.whenStable()
    expect(fixture.componentInstance.setupLan()).toBe(true)
    button(fixture.nativeElement, 'Sign out').click()
    await fixture.whenStable()
    expect(fixture.componentInstance.setupLan()).toBe(false)
    expect(checkbox.checked).toBe(false)
  })

  it('explains optional Yeelight setup for password and QR sign-in', async () => {
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    const checkSetup = () => {
      const setup = page.querySelector<HTMLInputElement>('input[aria-describedby=setup-tip]')!
      expect(setup.closest('label')?.textContent?.trim()).toBe('Set up Yeelight LAN control')
      expect(setup.checked).toBe(false)
      expect(page.querySelector('#setup-tip')?.textContent).toMatch(
        /confirm to enable LAN control via Xiaomi Cloud/
      )
    }
    checkSetup()
    auth.notice.set('Old password error')
    button(page, 'Sign in with QR code').click()
    expect(auth.notice()).toBe('')
    await fixture.whenStable()
    checkSetup()
    expect(ipc).not.toHaveBeenCalled()
  })

  async function showCode(page: HTMLElement, fixture: { whenStable(): Promise<unknown> }) {
    button(page, 'Sign in with QR code').click()
    await fixture.whenStable()
    button(page, 'Show QR code').click()
  }

  for (const remember of [false, true]) {
    it('binds the final desktop preferences to a QR ticket, remember ' + remember, async () => {
      const result = pending<Session>()
      ipc.mockImplementation((cmd) => (cmd === 'saved_accounts' ? [saved] : result.promise))
      const fixture = TestBed.createComponent(LoginPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await fixture.whenStable()
      const [save, setup] = page.querySelectorAll<HTMLInputElement>('[type=checkbox]')
      expect(setup.checked).toBe(false)
      if (!remember) save.click()
      setup.click()
      button(page, 'Sign in with QR code').click()
      await fixture.whenStable()
      expect(ipc).not.toHaveBeenCalled()
      expect(save.checked).toBe(!remember)
      expect(setup.checked).toBe(true)
      save.click()
      button(page, 'Use password').click()
      await fixture.whenStable()
      expect(save.checked).toBe(remember)
      expect(setup.checked).toBe(true)
      await showCode(page, fixture)
      await fixture.whenStable()
      expect(ipc).toHaveBeenCalledExactlyOnceWith('login_qr', {
        attempt: { frontend: 7, sequence: 1 },
        country: 'cn',
        remember,
        prompts: expect.anything(),
      })
      expect(save.closest('fieldset')!.disabled).toBe(true)
      if (!remember) setup.click()
      result.resolve(remember ? verified : first)
      await expect.poll(() => navigate.mock.calls.length).toBe(1)
      expect(auth.takeLanSetup(auth.session()!.id)).toBe(remember)
      expect(auth.takeLanSetup(auth.session()!.id)).toBe(false)
    })
  }

  it('leaves the public catalog on demand when starting in LAN only', async () => {
    const calls: string[] = []
    mockIPC((name) => {
      calls.push(name)
      if (name === 'frontend_ready')
        return { frontend: 8, session: first, accounts: [], lanOnly: true }
      if (name === 'restore_account') return first
      return []
    })
    await auth.init()
    await auth.restore('saved')
    expect(calls).toContain('restore_account')
    expect(calls).not.toContain('prepare_catalog')
    await TestBed.inject(MiService).getSpec(lamp as Device, false)
    expect(calls).toContain('get_spec')
  })

  it('checks for catalog updates only during an active visible session outside LAN only', async () => {
    vi.useFakeTimers()
    try {
      const service = TestBed.runInInjectionContext(() => new AuthService())
      const hour = 60 * 60_000
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
      await vi.advanceTimersByTimeAsync(hour)
      service.session.set({ ...first, account: null, warning: false })
      service.lanOnly.set(true)
      await vi.advanceTimersByTimeAsync(hour)
      service.lanOnly.set(false)
      hidden.mockReturnValue(true)
      await vi.advanceTimersByTimeAsync(hour)
      expect(prepare).not.toHaveBeenCalled()
      hidden.mockReturnValue(false)
      await vi.advanceTimersByTimeAsync(hour)
      expect(prepare).toHaveBeenCalledTimes(1)
      TestBed.resetTestingModule()
      await vi.advanceTimersByTimeAsync(hour)
      expect(prepare).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('prepares the catalog only once for a successful automatic restore', async () => {
    ipc.mockReturnValueOnce(verified)
    await boot()
    await expect.poll(() => navigate.mock.calls.length).toBe(1)
    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it('checks the public catalog during a restore or after sign-in, never when signed out', async () => {
    expect(prepare).not.toHaveBeenCalled()
    const restore = pending<Session>()
    ipc.mockReturnValue(restore.promise)
    prepare.mockRejectedValue({ kind: 'RequestFailed' })
    const restored = auth.restore('saved')
    await expect.poll(() => prepare.mock.calls.length).toBe(1)
    restore.reject({ kind: 'RestoreFailed' })
    await restored
    expect(prepare).toHaveBeenCalledTimes(1)
    // Its own failure is never shown.
    expect(auth.notice()).toContain('Could not verify this account')

    const login = pending<Session>()
    ipc.mockReset().mockReturnValueOnce(login.promise)
    const signedIn = auth.login(credentials)
    await Promise.resolve()
    expect(prepare).toHaveBeenCalledTimes(1)
    // It does not hold up the device list.
    prepare.mockReturnValue(new Promise(() => {}))
    login.resolve(first)
    await signedIn
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(navigate).toHaveBeenCalledWith('/devices')
    await auth.logout()
    expect(prepare).toHaveBeenCalledTimes(2)
  })

  describe('settings', () => {
    const setup = async () => {
      const session = { ...first, account: null, warning: false }
      auth.session.set(session)
      let size: unknown = 2_345_678
      let clear: unknown
      let route: unknown = true
      ipc.mockImplementation((name) => {
        if (name === 'get_devices')
          return [{ did: '1', name: 'Desk lamp', model: 'dummy', isOnline: true }]
        if (name === 'cache_size') return size
        if (name === 'clear_cache') return clear
        if (name === 'set_lan_only') return route
        throw new Error('Unexpected ' + name)
      })
      const fixture = TestBed.createComponent(DevicesPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await expect.poll(() => page.textContent).toContain('Desk lamp')
      const calls = (name: string) => ipc.mock.calls.filter(([c]) => c === name).length
      expect(calls('cache_size')).toBe(0)
      gear(page).click()
      await fixture.whenStable()
      const dialog = page.querySelector<HTMLDialogElement>('app-settings-dialog dialog')!
      expect(dialog.open).toBe(true)
      return {
        queue: fixture.debugElement.query(By.css('app-device-list')).injector.get(ReadQueue),
        fixture,
        session,
        dialog,
        calls,
        clear: button(dialog, 'Clear cache'),
        reply: (next: { size?: unknown; clear?: unknown; route?: unknown }) => {
          if ('route' in next) route = next.route
          if ('size' in next) size = next.size
          if ('clear' in next) clear = next.clear
        },
      }
    }

    it('badges Settings after a background check without opening it or repeating on navigation', async () => {
      const endpoint = 'https://api.github.com/repos/ApplY3D/mi-home-toolkit/releases/latest'
      const requests = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === endpoint)
      vi.mocked(fetch).mockImplementation(async (url) =>
        url === endpoint
          ? Response.json({
              tag_name: 'v99.0.0',
              draft: false,
              prerelease: false,
              published_at: '2026-12-01T12:00:00Z',
            })
          : new Response('<svg></svg>')
      )
      ipc.mockImplementation((name) => (name === 'get_devices' ? [] : 0))
      const fixture = TestBed.createComponent(DevicesPageComponent)
      await fixture.whenStable()
      expect(requests()).toHaveLength(0)
      auth.session.set({ ...first, account: null, warning: false })
      const page = fixture.nativeElement
      await expect.poll(() => gear(page)?.title).toBe('Settings · Update available')
      expect(gear(page).getAttribute('aria-label')).toBe('Settings · Update available')
      expect(gear(page).querySelector(':scope > svg[aria-hidden=true]')).not.toBeNull()
      expect(page.querySelector('dialog[open]')).toBeNull()
      fixture.destroy()

      auth.session.set({ ...first, id: first.id + 1, account: 'another', warning: false })
      const next = TestBed.createComponent(DevicesPageComponent)
      await next.whenStable()
      gear(next.nativeElement).click()
      await next.whenStable()
      const dialog = next.nativeElement.querySelector('app-settings-dialog dialog')
      expect(dialog.textContent).toContain('v99.0.0 is available')
      expect(button(dialog, 'View on GitHub')).toBeDefined()
      expect(requests()).toHaveLength(1)
    })

    it.each([
      ['v' + version, 'Latest'],
      ['v0.0.0', 'Ahead of stable'],
    ])('shows %s inline and allows another check on reopen', async (tag, label) => {
      const { fixture, dialog } = await setup()
      const check = button(dialog, 'Check for updates')
      const row = check.closest('[role=status]')!
      expect(dialog.textContent).not.toContain('Couldn’t check GitHub')
      const reply = (tag_name: string) =>
        Response.json({
          tag_name,
          draft: false,
          prerelease: false,
          published_at: '2026-12-01T12:00:00Z',
        })
      vi.mocked(fetch).mockResolvedValueOnce(reply('invalid')).mockResolvedValueOnce(reply(tag))
      check.focus()
      check.click()
      await expect.poll(() => dialog.textContent).toContain('Couldn’t check GitHub')
      expect(document.activeElement).toBe(check)
      check.click()
      await expect.poll(() => row.textContent).toContain(label)
      expect(row.textContent).toContain('Mi Home Toolkit v' + version)
      expect(button(dialog, 'Check for updates')).toBe(check)
      expect(dialog.textContent).not.toMatch(/No newer stable release|Couldn’t check GitHub/)
      expect(document.activeElement).toBe(check)
      button(dialog, '✕').click()
      await fixture.whenStable()
      gear(fixture.nativeElement).click()
      await fixture.whenStable()
      expect(button(dialog, 'Check for updates')).toBeDefined()
      expect(dialog.textContent).not.toContain(label)
    })

    it.each(['desktop', 'browser'])(
      'shares a pending check and keeps the release link on %s',
      async (kind) => {
        const original = platform.openRelease
        const open = vi.fn().mockRejectedValue(new Error('offline'))
        platform.automaticUpdateChecks = kind === 'desktop'
        platform.openRelease = kind === 'desktop' ? open : undefined
        try {
          const endpoint = 'https://api.github.com/repos/ApplY3D/mi-home-toolkit/releases/latest'
          const requests = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === endpoint)
          const response = pending<Response>()
          vi.mocked(fetch).mockImplementation(async (url) =>
            url === endpoint ? response.promise : new Response('<svg></svg>')
          )
          expect(requests()).toHaveLength(0)
          const { fixture, dialog } = await setup()
          expect(requests()).toHaveLength(kind === 'desktop' ? 1 : 0)
          expect(dialog.textContent).not.toContain('Checking GitHub')
          const check = button(dialog, 'Check for updates')
          check.click()
          check.click()
          await fixture.whenStable()
          expect(requests()).toHaveLength(1)
          expect(dialog.textContent).toContain('Checking GitHub')
          response.resolve(
            Response.json({
              tag_name: 'v99.0.0',
              prerelease: false,
              draft: false,
              published_at: '2026-12-01T12:00:00Z',
              html_url: 'https://example.invalid',
            })
          )
          await expect.poll(() => dialog.textContent).toContain('v99.0.0 is available')
          expect(open).not.toHaveBeenCalled()
          button(dialog, '✕').click()
          await fixture.whenStable()
          gear(fixture.nativeElement).click()
          await fixture.whenStable()
          expect(requests()).toHaveLength(1)
          expect(button(dialog, 'Check for updates')).toBeDefined()
          if (kind === 'desktop') {
            button(dialog, 'View on GitHub').click()
            expect(open).toHaveBeenCalledExactlyOnceWith('v99.0.0')
            await expect.poll(() => dialog.textContent).toContain('Couldn’t open GitHub')
            const row = button(dialog, 'View on GitHub').parentElement!
            expect(row.nextElementSibling?.textContent).toContain('Couldn’t open GitHub')
          } else {
            const link = dialog.querySelector('a')!
            expect(link.href).toBe(
              'https://github.com/ApplY3D/mi-home-toolkit/releases/tag/v99.0.0'
            )
            expect(link.target).toBe('_blank')
            expect(link.rel).toBe('noopener noreferrer')
          }
        } finally {
          platform.automaticUpdateChecks = true
          platform.openRelease = original
        }
      }
    )

    it('ignores a GitHub failure from an earlier click or visit to Settings', async () => {
      const original = platform.openRelease
      const attempts = [pending<void>(), pending<void>(), pending<void>()]
      const open = vi.fn()
      for (const { promise } of attempts) open.mockReturnValueOnce(promise)
      platform.openRelease = open
      localStorage.setItem('release-check-v1', JSON.stringify({ at: Date.now(), tag: 'v99.0.0' }))
      try {
        const { fixture, dialog } = await setup()
        const view = () => button(dialog, 'View on GitHub').click()
        const reject = async (index: number) => {
          attempts[index].reject(new Error('offline'))
          await new Promise((resolve) => setTimeout(resolve))
          await fixture.whenStable()
        }
        view()
        button(dialog, '✕').click()
        await fixture.whenStable()
        gear(fixture.nativeElement).click()
        await fixture.whenStable()
        await reject(0)
        expect(dialog.textContent).not.toContain('Couldn’t open GitHub')
        view()
        view()
        await reject(1)
        expect(dialog.textContent).not.toContain('Couldn’t open GitHub')
        await reject(2)
        expect(dialog.textContent).toContain('Couldn’t open GitHub')
      } finally {
        platform.openRelease = original
        localStorage.removeItem('release-check-v1')
      }
    })

    it('shows the measured size and clears only after a click, then reads visible cards again', async () => {
      const { fixture, session, dialog, calls, clear, reply } = await setup()
      await expect.poll(() => dialog.textContent).toContain('2.3 MB')
      expect(calls('clear_cache')).toBe(0)
      const reload = vi.spyOn(DeviceControls.prototype, 'reload')
      const layouts = { ...localStorage }
      const clearing = pending<void>()
      reply({ clear: clearing.promise })
      clear.click()
      clear.click()
      await fixture.whenStable()
      expect(calls('clear_cache')).toBe(1)
      expect(reload).not.toHaveBeenCalled()
      reply({ size: 0 })
      clearing.resolve()
      await expect.poll(() => dialog.textContent).toContain('0 B')
      await fixture.whenStable()
      expect(reload).toHaveBeenCalledTimes(1)
      expect(clear.getAttribute('aria-disabled')).toBe('true')
      clear.click()
      expect(calls('clear_cache')).toBe(1)
      expect({ ...localStorage }).toEqual(layouts)
      expect(auth.session()).toEqual(session)
      button(dialog, '✕').click()
      await fixture.whenStable()
      expect(dialog.open).toBe(false)
    })

    it('remeasures once when the visible reads finish refilling an empty cache', async () => {
      const { fixture, dialog, calls, clear, reply, queue } = await setup()
      const first = pending<void>()
      const last = pending<void>()
      vi.spyOn(DeviceControls.prototype, 'reload').mockImplementation(() => {
        queue.enqueue('one', () => first.promise)
        queue.enqueue('two', () => last.promise)
      })
      reply({ size: 0 })
      clear.click()
      await expect.poll(() => dialog.textContent).toContain('0 B')
      expect(clear.getAttribute('aria-disabled')).toBe('true')
      first.resolve()
      await fixture.whenStable()
      expect(calls('cache_size')).toBe(2)
      reply({ size: 1908 })
      last.resolve()
      await expect.poll(() => dialog.textContent).toContain('2 KB')
      expect(clear.getAttribute('aria-disabled')).toBe('false')
      expect(calls('cache_size')).toBe(3)
      expect(calls('get_devices')).toBe(1)
      expect(calls('clear_cache')).toBe(1)
    })

    it('ignores delayed measurements across clears, close and reopen', async () => {
      const { fixture, dialog, calls, clear, reply, queue } = await setup()
      const stale = pending<number>()
      reply({ size: stale.promise })
      queue.enqueue('one', async () => {})
      await expect.poll(() => calls('cache_size')).toBe(2)
      reply({ size: 0 })
      clear.click()
      await expect.poll(() => dialog.textContent).toContain('0 B')
      stale.resolve(999)
      await fixture.whenStable()
      expect(dialog.textContent).toContain('0 B')
      const late = pending<number>()
      reply({ size: late.promise })
      queue.enqueue('two', async () => {})
      await expect.poll(() => calls('cache_size')).toBe(4)
      button(dialog, '✕').click()
      await fixture.whenStable()
      queue.enqueue('hidden', async () => {})
      await fixture.whenStable()
      expect(calls('cache_size')).toBe(4)
      reply({ size: 3200 })
      gear(fixture.nativeElement).click()
      await expect.poll(() => dialog.textContent).toContain('3 KB')
      late.resolve(0)
      await fixture.whenStable()
      expect(dialog.textContent).toContain('3 KB')
      reply({ size: 0 })
      clear.click()
      await expect.poll(() => dialog.textContent).toContain('0 B')
      expect(calls('clear_cache')).toBe(2)
    })

    it('drops a pending clear and read notifications when the session changes', async () => {
      const { fixture, calls, clear, reply, queue, session } = await setup()
      const clearing = pending<void>()
      const read = pending<void>()
      const reload = vi.spyOn(DeviceControls.prototype, 'reload')
      queue.enqueue('old', () => read.promise)
      reply({ clear: clearing.promise })
      clear.click()
      auth.session.set({ ...session, id: session.id + 1 })
      await fixture.whenStable()
      clearing.resolve()
      read.resolve()
      await fixture.whenStable()
      expect(calls('clear_cache')).toBe(1)
      expect(calls('cache_size')).toBe(1)
      expect(reload).not.toHaveBeenCalled()
    })

    it('offers Auto and LAN only on the desktop, applied only after the backend agrees', async () => {
      const { fixture, dialog, calls, reply, session } = await setup()
      expect(dialog.textContent).toContain(`Mi Home Toolkit v${version}`)
      const route = (name: string) => button(dialog, name)
      const chosen = () => ['Auto', 'LAN only'].map((n) => route(n).getAttribute('aria-pressed'))
      expect(chosen()).toEqual(['true', 'false'])
      expect(dialog.textContent).toContain('otherwise Xiaomi Cloud')
      route('Auto').click()
      expect(calls('set_lan_only')).toBe(0)
      const choice = pending<boolean>()
      reply({ route: choice.promise })
      route('LAN only').click()
      route('LAN only').click()
      await fixture.whenStable()
      expect(ipc.mock.calls.filter(([c]) => c === 'set_lan_only')).toEqual([
        ['set_lan_only', { only: true }],
      ])
      expect(auth.lanOnly()).toBe(false)
      choice.resolve(true)
      await expect.poll(chosen).toEqual(['false', 'true'])
      expect(dialog.textContent).toContain('Sign-in and the device list still use Xiaomi Cloud')
      expect(auth.session()).toEqual(session)
      expect(dialog.querySelector('[role=alert]')).toBeNull()
      // A choice that could not be saved still applies, and can be tried again.
      reply({ route: false })
      route('Auto').click()
      await expect.poll(() => dialog.textContent).toContain('It applies until the app closes')
      expect(chosen()).toEqual(['true', 'false'])
      button(dialog, 'Clear cache').click()
      await fixture.whenStable()
      button(dialog, '✕').click()
      await fixture.whenStable()
      gear(fixture.nativeElement).click()
      await fixture.whenStable()
      expect(dialog.textContent).toContain('It applies until the app closes')
      reply({ route: true })
      route('Auto').click()
      await expect.poll(() => dialog.querySelector('[role=alert]')).toBeNull()
      expect(calls('set_lan_only')).toBe(3)
      reply({ route: Promise.reject({ kind: 'RequestFailed' }) })
      route('LAN only').click()
      await expect.poll(() => dialog.textContent).toContain('Could not change this')
      expect(chosen()).toEqual(['true', 'false'])
    })

    it('has no route choice in the browser and shows no setup without a compatible light', async () => {
      const supported = platform.supportsLocalLights
      platform.supportsLocalLights = false
      try {
        const { dialog } = await setup()
        expect(button(dialog, 'LAN only')).toBeUndefined()
        expect(dialog.textContent).not.toContain('Device control')
        expect(button(dialog, 'Set up Yeelight LAN control')).toBeUndefined()
        expect(dialog.textContent).toContain('Cache')
        expect(dialog.textContent).toContain(`Mi Home Toolkit v${version}`)
      } finally {
        platform.supportsLocalLights = supported
      }
    })

    it('never shows a failed clear or an unreadable size as empty', async () => {
      const { fixture, dialog, clear, reply, queue, calls } = await setup()
      await expect.poll(() => dialog.textContent).toContain('2.3 MB')
      reply({ clear: Promise.reject({ kind: 'RequestFailed' }), size: 1_200 })
      clear.click()
      await expect.poll(() => dialog.textContent).toContain('Could not clear the cache')
      expect(dialog.textContent).toContain('1 KB')
      reply({ size: 4000 })
      queue.enqueue('partial', async () => {})
      await expect.poll(() => dialog.textContent).toContain('4 KB')
      expect(dialog.textContent).toContain('Could not clear the cache')
      const size = pending<number>()
      reply({ size: size.promise, clear: undefined })
      clear.click()
      await expect.poll(() => calls('cache_size')).toBe(4)
      size.reject({ kind: 'RequestFailed' })
      await expect.poll(() => dialog.textContent).toContain('Size unavailable')
      await fixture.whenStable()
      expect(dialog.textContent).not.toContain('Could not clear')
    })

    it('formats sizes without calling a partly full cache empty', () => {
      expect([0, 1, 999, 1000, 999_499, 999_500, 2_100_000].map(formatBytes)).toEqual([
        '0 B', '1 B', '999 B', '1 KB', '999 KB', '1.0 MB', '2.1 MB',
      ])
    })
  })

  describe('a rejected password', () => {
    const typed = ' pass word '
    const setup = async () => {
      const results: ReturnType<typeof pending<Session>>[] = []
      ipc.mockImplementation((name) => {
        if (name !== 'login' && name !== 'login_qr' && name !== 'restore_account') return null
        const result = pending<Session>()
        results.push(result)
        return result.promise
      })
      const fixture = TestBed.createComponent(LoginPageComponent)
      const page: HTMLElement = fixture.nativeElement
      document.body.append(page)
      await fixture.whenStable()
      const { form } = fixture.componentInstance
      const { password } = form.controls
      form.setValue({ ...credentials, password: typed })
      await fixture.whenStable()
      const submit = async () => {
        page.querySelector('form')!.requestSubmit()
        await fixture.whenStable()
        expect(password.value).toBe('')
      }
      await submit()
      const reject = async (kind = 'InvalidCredentials', at = results.length - 1) => {
        results[at].reject({ kind })
        await settled()
        await fixture.whenStable()
      }
      return { fixture, page, form, password, results, submit, reject }
    }
    const settled = () => new Promise((resolve) => setTimeout(resolve))

    it('returns to the field unchanged, masked and selected for another try', async () => {
      const { page, password, reject, submit, results } = await setup()
      await reject()
      const input = page.querySelector<HTMLInputElement>('[formcontrolname=password]')!
      expect(password.value).toBe(typed)
      expect([input.value, input.type]).toEqual([typed, 'password'])
      expect(document.activeElement).toBe(input)
      expect(auth.notice()).toBe('Sign-in failed. Check your account and password.')
      // Only the field has it. Nothing is stored or sent until the next submit.
      expect(JSON.stringify([auth.notice(), auth.session(), auth.accounts()])).not.toContain(typed)
      expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(typed)
      expect(results).toHaveLength(1)
      await submit()
      await reject()
      expect(password.value).toBe(typed)
    })

    for (const kind of ['LoginFailed', 'RateLimited', 'VerificationRequired', 'TimedOut', 'RequestFailed'])
      it('is dropped after ' + kind, async () => {
        const { password, reject } = await setup()
        await reject(kind)
        expect(auth.notice()).not.toBe('')
        expect(password.value).toBe('')
      })

    it('is dropped by a cancellation, even if the rejection arrives late or after a new try', async () => {
      const { password, reject, form, submit, fixture } = await setup()
      void auth.cancel()
      await fixture.whenStable()
      await reject()
      expect(password.value).toBe('')
      form.setValue({ ...credentials, password: 'second' })
      await submit()
      void auth.cancel()
      form.setValue({ ...credentials, password: 'third' })
      await submit()
      await reject('InvalidCredentials', 1)
      expect(password.value).toBe('')
      await reject('InvalidCredentials', 2)
      expect(password.value).toBe('third')
    })

    it('does not follow a changed account or server, but keeps a correction', async () => {
      const { password, reject, form, submit, page } = await setup()
      for (const change of [{ email: 'other' }, { country: 'us' }]) {
        await reject()
        expect(password.value).not.toBe('')
        form.patchValue(change)
        expect(password.value).toBe('')
        password.setValue(typed)
        await submit()
      }
      await reject()
      const input = page.querySelector<HTMLInputElement>('[formcontrolname=password]')!
      input.value = 'corrected'
      input.dispatchEvent(new Event('input'))
      form.patchValue({ email: 'mistyped account' })
      expect(password.value).toBe('corrected')
    })

    it('is dropped by QR sign-in, a saved account, sign-out and leaving the page', async () => {
      for (const leave of ['qr', 'restore', 'signOut', 'destroy']) {
        const { password, reject, fixture } = await setup()
        await reject()
        expect(password.value).toBe(typed)
        const page = fixture.componentInstance
        if (leave === 'qr') page.chooseQr()
        if (leave === 'restore') void auth.restore('saved')
        if (leave === 'signOut') void page.signOut()
        if (leave === 'destroy') fixture.destroy()
        else await fixture.whenStable()
        expect(password.value).toBe('')
        auth.cancel()
        if (leave !== 'destroy') fixture.destroy()
      }
    })
  })

  it('starts QR only on selection, clears the password and forwards just the region and opt-in', async () => {
    const result = pending<Session>()
    ipc.mockImplementation(() => result.promise)
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    expect(ipc).not.toHaveBeenCalled()
    fixture.componentInstance.form.setValue({ ...credentials, country: 'us', remember: true })
    await showCode(page, fixture)
    await fixture.whenStable()
    const { prompts } = ipc.mock.calls[0][1] as { prompts: Channel<QrProgress> }
    expect(ipc).toHaveBeenCalledWith('login_qr', {
      attempt: { frontend: 7, sequence: 1 },
      country: 'us',
      remember: true,
      prompts,
    })
    expect(fixture.componentInstance.form.controls.password.value).toBe('')
    expect(page.querySelector('[type=password]')).toBeNull()
    expect(page.querySelectorAll('[type=checkbox]')).toHaveLength(2)
    expect(page.textContent).toContain('Getting a code')
    const image = 'data:image/svg+xml;base64,PHN2Zy8+'
    prompts.onmessage({ kind: 'Scan', image })
    await fixture.whenStable()
    expect(page.querySelector('img')?.src).toBe(image)
    expect(page.textContent).toContain('Device server · USA')
    expect(page.textContent).toContain('Xiaomi Home')
    expect(page.querySelector('a')).toBeNull()
    prompts.onmessage({ kind: 'Verifying' })
    await fixture.whenStable()
    expect(page.querySelector('img')).toBeNull()
    expect(page.textContent).toContain('Approved')
    expect(navigate).not.toHaveBeenCalled()
    result.resolve(second)
    await expect.poll(() => auth.session()).toEqual(second)
    expect(auth.qr()).toBeNull()
    expect(navigate).toHaveBeenCalledWith('/devices')
  })

  it('ignores old QR images and approvals after refresh or cancellation', async () => {
    const old = pending<Session>()
    const next = pending<Session>()
    ipc.mockImplementationOnce(() => old.promise).mockImplementationOnce(() => next.promise)
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    fixture.componentInstance.setupLan.set(true)
    await showCode(page, fixture)
    const { prompts } = ipc.mock.calls[0][1] as { prompts: Channel<QrProgress> }
    prompts.onmessage({ kind: 'Scan', image: 'data:image/svg+xml;base64,AA==' })
    await fixture.whenStable()
    button(page, 'Get a new code').click()
    const current = ipc.mock.calls[1][1] as { prompts: Channel<QrProgress> }
    prompts.onmessage({ kind: 'Verifying' })
    old.resolve(first)
    await fixture.whenStable()
    expect(auth.qr()?.kind).toBe('Loading')
    expect(auth.session()).toBeNull()
    button(page, 'Cancel and use password').click()
    expect(ipc).toHaveBeenLastCalledWith('cancel_login', {
      attempt: { frontend: 7, sequence: 2 },
      promptId: undefined,
    })
    current.prompts.onmessage({ kind: 'Scan', image: 'data:image/svg+xml;base64,AA==' })
    next.resolve(second)
    await fixture.whenStable()
    expect(page.querySelector('[type=password]')).toBeTruthy()
    expect(page.querySelector('img')).toBeNull()
    expect(auth.takeLanSetup(second.id)).toBe(false)
    expect(auth.qr()).toBeNull()
    expect(auth.session()).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
  })

  for (const [kind, message] of [
    ['QrExpired', 'expired'],
    ['QrRejected', 'not approved'],
    ['VerificationRequired', 'Complete verification'],
    ['LoginFailed', 'Check your connection'],
  ]) {
    it('discards the QR image and safely offers retry or password on ' + kind, async () => {
      const result = pending<Session>()
      ipc.mockImplementation(() => result.promise)
      const fixture = TestBed.createComponent(LoginPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await fixture.whenStable()
      await showCode(page, fixture)
      const { prompts } = ipc.mock.calls[0][1] as { prompts: Channel<QrProgress> }
      prompts.onmessage({ kind: 'Scan', image: 'data:image/svg+xml;base64,AA==' })
      result.reject({ kind, message: 'SENTINEL' })
      await expect.poll(() => auth.notice()).toContain(message)
      await fixture.whenStable()
      expect(page.querySelector('img')).toBeNull()
      expect(page.textContent).not.toContain('SENTINEL')
      expect(button(page, 'Get a new code')).toBeTruthy()
      button(page, 'Use password').click()
      await fixture.whenStable()
      expect(page.querySelector('[type=password]')).toBeTruthy()
      expect(page.querySelector('[role=alert]')).toBeNull()
      expect(navigate).not.toHaveBeenCalled()
    })
  }

  for (const remember of [false, true]) {
    it('submits an explicit Remember me choice of ' + remember, async () => {
      ipc.mockImplementation((cmd) => {
        if (cmd === 'saved_accounts') return [saved]
        return remember ? verified : first
      })
      const fixture = TestBed.createComponent(LoginPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await fixture.whenStable()
      fixture.componentInstance.form.setValue(credentials)
      const checkbox = page.querySelector<HTMLInputElement>('input[type=checkbox]')!
      expect(checkbox.checked).toBe(false)
      if (remember) checkbox.click()
      await fixture.componentInstance.login()
      expect(ipc).toHaveBeenCalledWith('login', expect.objectContaining({ remember }))
      expect(auth.accounts()).toEqual(remember ? [saved] : [])
      expect(fixture.componentInstance.form.controls.password.value).toBe('')
      expect(navigate).toHaveBeenCalledExactlyOnceWith('/devices')
    })
  }

  it('waits for verified startup, shows masked metadata and accepts an empty account', async () => {
    const restore = pending<Session>()
    ipc.mockReturnValueOnce(restore.promise).mockResolvedValue([])
    await boot()
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    expect(auth.session()).toBeNull()
    expect(page.textContent).toContain('12•••••34 · USA')
    expect(page.textContent).toContain('Checking saved session')
    expect(page.textContent).not.toContain(saved.id)
    expect(ipc).toHaveBeenCalledExactlyOnceWith('restore_account', {
      attempt: { frontend: 8, sequence: 1 },
      accountId: saved.id,
    })
    restore.resolve(verified)
    await expect.poll(() => auth.session()).toEqual(verified)
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/devices')
    const devices: HTMLElement =
      TestBed.createComponent(DevicesPageComponent).nativeElement
    await expect.poll(() => devices.textContent).toContain('No devices found for USA')
    expect(devices.querySelector('a')?.getAttribute('href')).toBe('/login')
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['restore_account', 'get_devices'])
    button(devices, 'Sign out').click()
    await fixture.whenStable()
    expect(auth.session()).toBeNull()
    expect(auth.accounts()).toEqual([saved])
    expect(ipc).toHaveBeenLastCalledWith('logout', {
      attempt: { frontend: 8, sequence: 2 },
    })
  })

  for (const error of ['RestoreFailed', 'StorageUnavailable']) {
    it('keeps the saved account for retry after ' + error, async () => {
      ipc
        .mockRejectedValueOnce({ kind: error, detail: 'SECRET' })
        .mockResolvedValueOnce(verified)
      await boot()
      const fixture = TestBed.createComponent(LoginPageComponent)
      const page: HTMLElement = fixture.nativeElement
      await expect.poll(() => page.textContent).toContain('Retry')
      expect(page.textContent).toContain(
        error === 'RestoreFailed' ? 'connection' : 'credential store'
      )
      expect(page.textContent).not.toContain('SECRET')
      expect(auth.accounts()).toEqual([saved])
      expect(auth.session()).toBeNull()
      expect(page.querySelector<HTMLInputElement>('[type=password]')).toBeTruthy()
      button(page, 'Retry').click()
      await expect.poll(() => auth.session()).toEqual(verified)
      expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual([
        'restore_account',
        'restore_account',
      ])
    })
  }

  it('offers password sign-in after expiry and keeps forget available after deletion fails', async () => {
    ipc.mockRejectedValueOnce({ kind: 'SessionExpired' })
    await boot(null)
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    expect(ipc).not.toHaveBeenCalled()
    button(page, '12•••••34').click()
    await expect.poll(() => page.textContent).toContain('Sign in again')
    expect(button(page, 'Expired').disabled).toBe(true)
    mockIPC((cmd, args) => {
      if (cmd === 'saved_accounts') return [{ ...saved, status: 'Removing' }]
      return ipc(cmd, args)
    })
    ipc
      .mockRejectedValueOnce({ kind: 'StorageUnavailable', message: 'SECRET' })
      .mockResolvedValueOnce([])
    button(page, 'Forget').click()
    await expect.poll(() => page.textContent).toContain('Could not forget')
    expect(page.textContent).not.toContain('SECRET')
    expect(button(page, 'Unavailable').disabled).toBe(true)
    await auth.forget(saved.id)
    await fixture.whenStable()
    expect(auth.accounts()).toEqual([])
    expect(page.textContent).not.toContain('12•••••34')
    expect(ipc).toHaveBeenLastCalledWith('forget_account', {
      attempt: { frontend: 8, sequence: 3 },
      accountId: saved.id,
    })
  })

  it('shows useful guidance when the account index is unavailable', async () => {
    mockIPC((cmd) =>
      cmd === 'frontend_ready'
        ? { frontend: 8, session: null, accounts: [], warning: true }
        : []
    )
    await auth.init()
    const fixture = TestBed.createComponent(LoginPageComponent)
    await fixture.whenStable()
    const page: HTMLElement = fixture.nativeElement
    expect(page.textContent).toContain('Could not load saved accounts')
    expect(page.querySelector('input[type=password]')).toBeTruthy()
  })

  for (const failure of [false, true]) {
    it(
      'reconciles ' + (failure ? 'denied' : 'successful') + ' forget after sign-out',
      async () => {
        const other = { ...saved, id: 'other', mask: '99•••••99' }
        const deletion = pending<(typeof saved)[]>()
        const remaining = failure ? [saved, { ...other, status: 'Removing' }] : [saved]
        mockIPC((cmd) => {
          if (cmd === 'frontend_ready')
            return { frontend: 8, session: verified, accounts: [saved, other] }
          if (cmd === 'get_countries') return [['us', 'USA']]
          if (cmd === 'forget_account') return deletion.promise
          if (cmd === 'saved_accounts') return remaining
          if (cmd === 'logout') return
          throw new Error('Unexpected command')
        })
        await auth.init()
        const fixture = TestBed.createComponent(LoginPageComponent)
        const page: HTMLElement = fixture.nativeElement
        await fixture.whenStable()
        const forgetting = auth.forget(other.id)
        await fixture.whenStable()
        button(page, 'Sign out').click()
        expect(auth.session()).toBeNull()
        if (failure) deletion.reject({ kind: 'StorageUnavailable' })
        else deletion.resolve([saved])
        await forgetting
        await fixture.whenStable()
        expect(auth.accounts()).toEqual(remaining)
        expect(auth.notice()).toBe('')
        if (failure) expect(button(page, '99•••••99').disabled).toBe(true)
        else expect(page.textContent).not.toContain('99•••••99')
      }
    )
  }

  it('prunes saved layouts only from a complete list and keeps session ones until sign-out', async () => {
    const layouts = TestBed.inject(Layouts)
    const other = { ...saved, id: 'other', profile: 'other-profile' }
    const key = (profile: string) => 'card-layouts-v1:' + profile
    const stored = () => Object.keys(localStorage).filter((k) => k.startsWith('card-layouts'))
    let listed: unknown = [saved, other]
    let forgotten: unknown = [saved]
    let frontend = 8
    const start = (accounts: unknown[], warning: boolean) => {
      mockIPC((cmd) => {
        if (cmd === 'frontend_ready')
          return { frontend: frontend++, session: verified, accounts, warning }
        if (cmd === 'get_countries') return [['us', 'USA']]
        if (cmd === 'saved_accounts')
          return listed instanceof Error ? Promise.reject(listed) : listed
        if (cmd === 'forget_account')
          return forgotten instanceof Error ? Promise.reject(forgotten) : forgotten
        if (cmd === 'set_country') return { ...verified, id: 3, country: 'cn' }
        if (cmd === 'logout') return
        throw new Error('Unexpected command')
      })
      return auth.init()
    }
    localStorage.clear()
    for (const profile of [saved.profile, other.profile, 'forgotten'])
      localStorage.setItem(key(profile), '{}')
    await start([], true)
    expect(stored()).toHaveLength(3)
    await start([saved, other], false)
    expect(stored().sort()).toEqual([key(saved.profile), key(other.profile)])

    listed = new Error('offline')
    forgotten = new Error('denied')
    await auth.forget(other.id)
    expect(stored()).toHaveLength(2)
    forgotten = [saved]
    await auth.forget(other.id)
    expect(stored()).toEqual([key(saved.profile)])

    const scope = { profile: null, country: 'us', did: '1', model: 'm', group: false }
    layouts.set(scope, [])
    listed = [saved]
    await auth.setCountry(verified.id, 'cn')
    expect(layouts.get(scope)).toEqual([])
    expect(stored()).toEqual([key(saved.profile)])
    await auth.logout()
    expect(layouts.get(scope)).toBeNull()
    localStorage.clear()
  })

  it('keeps every stored layout while the account index cannot be read', async () => {
    const other = { ...saved, id: 'other', profile: 'other-profile' }
    const stored = () =>
      Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('card-layouts')))
    const unavailable = { kind: 'StorageUnavailable', message: 'Saved accounts are unavailable.' }
    const calls: string[] = []
    let readable = false
    let forgotten: unknown = unavailable
    localStorage.clear()
    for (const profile of [saved.profile, other.profile, 'orphan-profile'])
      localStorage.setItem(
        'card-layouts-v1:' + profile,
        JSON.stringify({ abc: { spec: 'def', layout: [{ key: profile.slice(0, 5) }] } })
      )
    const before = stored()
    const unsaved = { ...first, account: null, profile: null, warning: true }
    mockIPC((cmd) => {
      calls.push(cmd)
      if (cmd === 'frontend_ready')
        return readable
          ? { frontend: 21, session: null, accounts: [saved, other], warning: false }
          : { frontend: 20, session: null, accounts: [], warning: true }
      if (cmd === 'get_countries') return [['us', 'USA']]
      // Even an empty answer for an unreadable index must not count as a list.
      if (cmd === 'saved_accounts') return readable ? [saved, other] : []
      if (cmd === 'login') return unsaved
      if (cmd === 'login_qr') return { ...unsaved, id: 4, warning: false }
      if (cmd === 'set_country') return { ...unsaved, id: 4, country: 'cn', warning: false }
      if (cmd === 'logout') return readable ? undefined : Promise.reject(unavailable)
      if (cmd === 'forget_account')
        return forgotten === unavailable ? Promise.reject(unavailable) : forgotten
      throw new Error('Unexpected command')
    })
    await auth.init()
    await auth.login({ ...credentials, remember: true })
    await auth.logout()
    await auth.loginQr('us', false)
    await auth.setCountry(4, 'cn')
    await auth.logout()
    await auth.forget(other.id)
    expect(stored()).toEqual(before)
    // The unknown list is never requested, so no refresh error appears.
    expect(calls).not.toContain('saved_accounts')
    expect(auth.notice()).not.toContain('refresh')

    // The next start reads the index again. Only a complete list or a real removal deletes.
    readable = true
    await auth.init()
    expect(Object.keys(stored()).sort()).toEqual(
      [saved.profile, other.profile].map((p) => 'card-layouts-v1:' + p).sort()
    )
    expect(stored()['card-layouts-v1:' + other.profile]).toBe(
      before['card-layouts-v1:' + other.profile]
    )
    await auth.forget(other.id)
    expect(stored()['card-layouts-v1:' + other.profile]).toBeDefined()
    forgotten = [saved]
    await auth.forget(other.id)
    expect(Object.keys(stored())).toEqual(['card-layouts-v1:' + saved.profile])
    expect(stored()['card-layouts-v1:' + saved.profile]).toBe(
      before['card-layouts-v1:' + saved.profile]
    )
  })

  it('keeps the storage warning if cancel races with a completed sign-in', async () => {
    const login = pending<Session>()
    ipc
      .mockReturnValueOnce(login.promise)
      .mockResolvedValueOnce({ ...first, warning: true, account: null })
      .mockResolvedValueOnce([])
    const signingIn = auth.login({ ...credentials, remember: true })
    await auth.cancel()
    login.resolve(first)
    await signingIn
    expect(auth.notice()).toContain('saved accounts could not be updated')
  })

  it('refreshes the picker when cleanup finishes after late cancellation', async () => {
    const login = pending<typeof verified>()
    ipc
      .mockReturnValueOnce(login.promise)
      .mockResolvedValueOnce(verified)
      .mockResolvedValueOnce([saved, { ...saved, id: 'obsolete', status: 'Removing' }])
      .mockResolvedValueOnce([saved])
    const signingIn = auth.login({ ...credentials, remember: true })
    await auth.cancel()
    login.resolve({ ...verified, revision: 1 })
    await signingIn
    expect(auth.accounts()).toEqual([saved])
    expect(navigate).not.toHaveBeenCalled()
  })

  it('keeps devices usable and clearly warns when saving fails', async () => {
    ipc
      .mockResolvedValueOnce({ ...first, account: null, warning: true })
      .mockResolvedValue([])
    await auth.login({ ...credentials, remember: true })
    const page: HTMLElement = TestBed.createComponent(DevicesPageComponent).nativeElement
    await expect.poll(() => page.textContent).toContain('No devices found for China')
    expect(page.textContent).toContain('saved accounts could not be updated')
    expect(auth.accounts()).toEqual([])
    expect(page.textContent).not.toContain(credentials.email)
    expect(page.textContent).not.toContain(credentials.password)
    ipc.mockRejectedValueOnce({ kind: 'StorageUnavailable' })
    await auth.logout()
    expect(auth.session()).toBeNull()
    expect(auth.notice()).toContain('Automatic sign-in may still be enabled')
  })

  it('switches accounts only on success and invalidates old queries and delayed device reads', async () => {
    await boot(null)
    const delayed = pending<unknown[]>()
    ipc
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(delayed.promise)
      .mockRejectedValueOnce({ kind: 'RestoreFailed' })
      .mockResolvedValueOnce(verified)
    await auth.login(credentials)
    queries.setQueryData(['devices', first.id], ['old'])
    const old = TestBed.inject(MiService).getDevices()
    await auth.restore(saved.id)
    expect(auth.session()).toEqual(first)
    expect(queries.getQueryData(['devices', first.id])).toEqual(['old'])
    await auth.restore(saved.id)
    expect(auth.session()).toEqual(verified)
    expect(queries.getQueryData(['devices', first.id])).toBeUndefined()
    delayed.resolve([{ did: '1', name: 'old' }])
    await expect(old).rejects.toMatchObject({ kind: 'StaleSession' })
    expect(auth.session()).toEqual(verified)
  })

  it('does not start a deferred startup restore after logout', async () => {
    const countries = pending<[string, string][]>()
    mockIPC((name, args) => {
      if (name === 'frontend_ready')
        return { frontend: 8, session: null, accounts: [saved], restore: saved.id }
      if (name === 'get_countries') return countries.promise
      return ipc(name, args)
    })
    const startup = auth.init()
    await expect.poll(() => auth.accounts()).toEqual([saved])
    await auth.logout()
    countries.resolve([['us', 'USA']])
    await startup
    expect(ipc.mock.calls.map(([name]) => name)).toEqual(['logout'])
    expect(auth.session()).toBeNull()
  })

  for (const action of ['logout', 'login', 'cancel']) {
    it('ignores a late restore after ' + action, async () => {
      await boot(null)
      const delayed = pending<Session>()
      ipc
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValueOnce(action === 'login' ? first : null)
      const restore = auth.restore(saved.id)
      if (action === 'cancel') await auth.cancel()
      if (action === 'logout') await auth.logout()
      if (action === 'login') await auth.login(credentials)
      delayed.resolve(verified)
      await restore
      expect(auth.session()).toEqual(action === 'login' ? first : null)
      expect(navigate).toHaveBeenCalledTimes(action === 'cancel' ? 0 : 1)
      expect(auth.loading()).toBe(false)
    })
  }
})
