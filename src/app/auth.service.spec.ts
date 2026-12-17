import { TestBed } from '@angular/core/testing'
import { provideRouter, Router } from '@angular/router'
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query-experimental'
import type { Channel } from '@tauri-apps/api/core'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { loggedInGuardWithRedirect } from './app.routes'
import { AuthService, Prompt } from './auth.service'
import { DeviceActionsComponent } from './card/device-actions.component'
import { DeviceReadingsComponent } from './card/device-readings.component'
import type { QrProgress } from './platform/types'
import { MiService } from './mi.service'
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
const first = { id: 1, country: 'cn', revision: 0 }
const second = { id: 2, country: 'us', revision: 0 }

describe('desktop sign-in and devices', () => {
  let auth: AuthService
  let queries: QueryClient
  let navigate: Mock<Router['navigateByUrl']>
  let ipc: Mock<Parameters<typeof mockIPC>[0]>

  const dispatch: Parameters<typeof mockIPC>[0] = async (command, args) => {
    const session = auth.session()
    const value = await ipc(command, args)
    if (['get_devices', 'get_device', 'get_readings', 'set_property', 'invoke_action', 'read_lan_control', 'set_light', 'call_device'].includes(command)) {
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
    ipc = vi.fn()
    mockIPC((command, args) => {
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

  it('clears the password on submission and scopes refresh, submit and Escape to the rendered prompt', async () => {
    const login = pending<Session>()
    ipc.mockImplementation((command) => (command === 'login' ? login.promise : undefined))
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    fixture.componentInstance.form.setValue(credentials)
    page.querySelector('form')!.requestSubmit()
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
    page.querySelector<HTMLButtonElement>('dialog .btn-link')!.click()
    expect(ipc).toHaveBeenCalledWith('answer_challenge', {
      attempt,
      promptId: 1,
      answer: { kind: 'Refresh' },
    })
    prompts.onmessage({ ...captcha, id: 2 })
    await fixture.whenStable()
    const input = page.querySelector<HTMLInputElement>('dialog input')!
    const submit = page.querySelector<HTMLButtonElement>('dialog [type=submit]')!
    expect(submit.disabled).toBe(true)
    input.value = '  abc '
    input.dispatchEvent(new Event('input'))
    await fixture.whenStable()
    expect(submit.disabled).toBe(false)
    input.form!.requestSubmit()
    input.form!.requestSubmit()
    expect(ipc).toHaveBeenCalledTimes(3)
    expect(ipc).toHaveBeenCalledWith('answer_challenge', {
      attempt,
      promptId: 2,
      answer: { kind: 'Submit', code: 'abc' },
    })
    prompts.onmessage({
      attempt,
      id: 3,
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
    verification.form!.requestSubmit()
    expect(ipc).toHaveBeenCalledTimes(3)
    page.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(ipc).toHaveBeenCalledWith('cancel_login', { attempt, promptId: 3 })
    login.resolve(first)
    await fixture.whenStable()
    expect(auth.loading()).toBe(false)
    expect(page.querySelector('dialog')).toBeNull()
    expect(auth.session()).toBeNull()
    expect(navigate).not.toHaveBeenCalled()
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
    await expect(mi.callDevice({ did: '1', method: 'write' })).rejects.toThrow(
      /Request failed/
    )
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'call_device')).toHaveLength(1)
    expect(auth.session()).toEqual(first)
    ipc.mockResolvedValue([])
    page.querySelector<HTMLButtonElement>('[data-tip=Refresh] button')!.click()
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
    await expect(mi.callDevice({ did: '1', method: 'write' })).rejects.toMatchObject({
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
    page.querySelector<HTMLButtonElement>('app-device [data-tip="Refresh"] button')!.click()
    await expect.poll(() => page.textContent).toContain('Device request failed')
    page.querySelector<HTMLButtonElement>('[data-tip="Refresh"] button')!.click()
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
  })

  const lamp = {
    did: 'dummy-id', name: 'Desk lamp', model: 'dummy.light.demo', isOnline: true,
    localip: '192.0.2.1', mac: '02:00:00:00:00:01', token: 'dummy-device-token',
    spec_type: 'urn:miot-spec-v2:device:light:0000A001:dummy-demo:1',
  }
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

  async function renderLamp(device = lamp) {
    ipc.mockReturnValueOnce(first).mockReturnValueOnce([device])
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DevicesPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await expect.poll(() => page.textContent).toContain(device.name)
    return { fixture, page }
  }

  it('omits blank and unknown image sources and keeps the card usable after an image error', async () => {
    const { page } = await renderLamp({ ...lamp, model: 'quhwa.switch.0101' })
    const card = page.querySelector<HTMLElement>('app-device')!
    const refresh = card.querySelector<HTMLButtonElement>('[aria-label="Refresh device"]')!
    expect(card.querySelector('img[src]')).toBeNull()

    ipc.mockReturnValueOnce([{ ...lamp, model: 'lumi.switch.n0acn2' }])
    refresh.click()
    await expect.poll(() => card.querySelector('img')?.src).toMatch(/^https:.*\.png$/)
    const image = card.querySelector('img')!
    expect(image.getAttribute('alt')).toBe('')
    image.dispatchEvent(new Event('error'))

    ipc.mockReturnValueOnce([{ ...lamp, name: 'Replacement' }])
    refresh.click()
    await expect.poll(() => card.textContent).toContain('Replacement')
    expect(card.querySelector('img[src]')).toBeNull()
  })

  const bulb = { ...lamp, model: 'yeelink.light.color5', lanControl: true }
  const bulbTarget = { did: bulb.did, model: bulb.model, specType: bulb.spec_type }

  it('keeps keyboard focus on Read through busy and unavailable LAN states on a classic bulb', async () => {
    const { page, fixture } = await renderLamp({ ...bulb, model: 'yeelink.light.mono4' })
    const section = page.querySelector('app-lan-control')!
    const status = section.querySelector('[role=status]')!
    const read = button(page, 'Read LAN')
    const next = pending<unknown>()
    ipc.mockReturnValueOnce(next.promise)
    read.focus()
    read.click()
    await expect.poll(() => status.textContent).toContain('Reading')
    read.click()
    expect(ipc).toHaveBeenCalledTimes(3)
    expect(read.disabled).toBe(false)
    expect(read.getAttribute('aria-disabled')).toBe('true')
    expect(read.getAttribute('aria-busy')).toBe('true')
    expect(document.activeElement === read).toBe(true)
    next.resolve({ kind: 'Unavailable' })
    await fixture.whenStable()
    expect(status.textContent).toContain('unavailable')
    expect(status.textContent).not.toContain('Off')
    expect(document.activeElement === read).toBe(true)
    expect(read.getAttribute('aria-disabled')).toBe('false')
    const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    expect(read.dispatchEvent(held)).toBe(false)
    expect(section.querySelectorAll('button')).toHaveLength(1)
  })

  it('moves focus before removing a LAN button and leaves outside focus alone', async () => {
    const { page, fixture } = await renderLamp(bulb)
    const read = button(page, 'Read LAN')
    const status = page.querySelector('app-lan-control [role=status]')!
    const pendingWrite = pending<unknown>()
    ipc.mockReturnValueOnce({ kind: 'Available', enabled: false, ticket: 'old' })
      .mockReturnValueOnce(pendingWrite.promise)
    read.click()
    await fixture.whenStable()
    const enable = button(page, 'Enable LAN')
    enable.focus()
    enable.click()
    expect(document.activeElement === read).toBe(true)
    read.click()
    await expect.poll(() => status.textContent).toContain('Enabling')
    expect(ipc).toHaveBeenCalledTimes(4)
    const outside = button(page, 'Details')
    outside.focus()
    pendingWrite.resolve({ kind: 'Acknowledged', pending: false, check: {
      kind: 'Matched', state: { kind: 'Value', value: true }, ticket: 'next',
    } })
    await expect.poll(() => status.textContent).toContain('Cloud reports On')
    expect(document.activeElement === outside).toBe(true)
    ipc.mockReturnValueOnce({ kind: 'Unknown' })
    button(page, 'Disable LAN').click()
    await fixture.whenStable()
    expect(document.activeElement === outside).toBe(true)
    expect(status.textContent).toContain('Outcome unknown')
    expect(status.textContent).not.toContain('Cloud reports')
  })

  it('requires a LAN read, sends an explicit enable once and only rotates after cloud readback', async () => {
    const { page, fixture } = await renderLamp(bulb)
    const section = page.querySelector<HTMLElement>('app-lan-control')!
    expect(section.textContent).toContain('Unknown')
    expect(section.querySelector('input')).toBeNull()
    expect(section.querySelectorAll('button')).toHaveLength(1)
    expect(ipc).toHaveBeenCalledTimes(2)
    const read = button(section, 'Read LAN')
    ipc.mockReturnValueOnce({ kind: 'Unavailable' })
    read.click()
    await fixture.whenStable()
    expect(section.textContent).toContain('unavailable')
    expect(section.textContent).not.toContain('Off')
    expect(section.querySelectorAll('button')).toHaveLength(1)
    expect(ipc).toHaveBeenLastCalledWith('read_lan_control', { sessionId: 1, target: bulbTarget })
    const next = pending<unknown>()
    ipc.mockReturnValueOnce({ kind: 'Available', enabled: false, ticket: 'old' })
      .mockReturnValueOnce(next.promise)
    read.click()
    await fixture.whenStable()
    expect(section.querySelector('[role=status]')!.textContent).toContain('Cloud reports Off')
    const enable = button(section, 'Enable LAN')
    enable.click()
    enable.click()
    read.click()
    await expect.poll(() => section.textContent).toContain('Enabling')
    expect(section.textContent).not.toContain('Cloud reports On')
    expect(ipc).toHaveBeenCalledTimes(5)
    expect(ipc).toHaveBeenLastCalledWith('set_light', { sessionId: 1, change: {
      target: bulbTarget, field: 'Lan', ticket: 'old', value: true,
    } })
    next.resolve({ kind: 'Acknowledged', pending: false, check: {
      kind: 'Matched', state: { kind: 'Value', value: true }, ticket: 'new',
    } })
    await expect.poll(() => section.textContent).toContain('Cloud reports On')
    expect(section.textContent).toContain('Cloud value matches')
    ipc.mockReturnValueOnce({ kind: 'Acknowledged', pending: false, check: {
      kind: 'Different', state: { kind: 'Value', value: true },
    } })
    const disable = button(section, 'Disable LAN')
    disable.focus()
    disable.click()
    await fixture.whenStable()
    expect(document.activeElement === read).toBe(true)
    expect(ipc).toHaveBeenLastCalledWith('set_light', { sessionId: 1, change: {
      target: bulbTarget, field: 'Lan', ticket: 'new', value: false,
    } })
    expect(section.textContent).toContain('different value')
    expect(section.textContent).toContain('Cloud reports On')
    expect(section.querySelectorAll('button')).toHaveLength(1)
  })

  it('drops late LAN replies across list replacement and hides errors without inventing Off', async () => {
    const { page, fixture } = await renderLamp(bulb)
    const late = pending<unknown>()
    ipc.mockReturnValueOnce(late.promise).mockReturnValueOnce([{ ...bulb, name: 'Replacement' }])
    button(page, 'Read LAN').click()
    page.querySelector<HTMLButtonElement>('[data-tip="Refresh"] button')!.click()
    await expect.poll(() => page.textContent).toContain('Replacement')
    late.resolve({ kind: 'Available', enabled: true, ticket: 'old' })
    await fixture.whenStable()
    expect(page.textContent).not.toContain('Disable LAN')
    ipc.mockReturnValueOnce({ kind: 'Available', enabled: true, ticket: 'fresh' })
      .mockRejectedValueOnce(new Error('private'))
    button(page, 'Read LAN').click()
    await fixture.whenStable()
    button(page, 'Disable LAN').click()
    await fixture.whenStable()
    expect(page.textContent).toContain('Outcome unknown')
    expect(page.textContent).not.toMatch(/private|Cloud reports|Disable LAN|Enable LAN/)
    ipc.mockReturnValueOnce([{ ...bulb, isOnline: false }])
    page.querySelector<HTMLButtonElement>('[data-tip="Refresh"] button')!.click()
    await expect.poll(() => page.textContent).toContain('Offline')
    expect(page.querySelector('app-lan-control')).toBeNull()
  })

  it('never infers LAN support from a model prefix', async () => {
    const { page } = await renderLamp({ ...lamp, model: 'yeelink.light.color50' })
    expect(page.querySelector('app-lan-control')).toBeNull()
    expect(ipc.mock.calls.map(([name]) => name)).toEqual(['login', 'get_devices'])
  })

  it('keeps Lamp15 channels distinct and commits a nonzero RGB integer only on Apply', async () => {
    const model = 'yeelink.light.lamp15'
    const { page, fixture } = await renderLamp({ ...lamp, model })
    ipc.mockReturnValueOnce({ ...editable, lights: [
      { field: 'Power', state: { kind: 'Value', value: false },
        control: { ticket: 'front', domain: { kind: 'Toggle' } } },
      { field: 'BackgroundPower', state: { kind: 'Value', value: true },
        control: { ticket: 'rear', domain: { kind: 'Toggle' } } },
      { field: 'Temperature', state: { kind: 'Unavailable' } },
      { field: 'BackgroundRgb', state: { kind: 'Value', value: 255 },
        control: { ticket: 'rgb', domain: { kind: 'Rgb' } } },
    ] })
    button(page, 'Readings').click()
    await fixture.whenStable()
    const color = page.querySelector<HTMLInputElement>('input[type=color]')!
    const apply = page.querySelector<HTMLButtonElement>('[aria-label="Apply Background RGB"]')!
    expect(page.querySelector<HTMLInputElement>('input[aria-label="Main power"]')!.checked).toBe(false)
    expect(page.querySelector<HTMLInputElement>('input[aria-label="Background power"]')!.checked).toBe(true)
    expect(page.querySelector('[aria-label="Apply Main color temperature"]')).toBeNull()
    expect(page.textContent).toContain('#0000FF')
    color.value = '#000000'
    color.dispatchEvent(new Event('input'))
    apply.click()
    await fixture.whenStable()
    expect(apply.getAttribute('aria-disabled')).toBe('true')
    color.value = '#ff0000'
    color.dispatchEvent(new Event('input'))
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledTimes(3)
    ipc.mockReturnValueOnce({ kind: 'Acknowledged', pending: false, check: { kind: 'Renewed' } })
    apply.click()
    apply.click()
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledTimes(4)
    expect(ipc).toHaveBeenLastCalledWith('set_light', { sessionId: 1, change: {
      target: { ...bulbTarget, model }, field: 'BackgroundRgb', ticket: 'rgb', value: 16711680,
    } })
    expect(page.textContent).toContain('Requested #FF0000')
    expect(page.textContent).toContain('Session renewed during verification')
    expect(page.querySelector<HTMLInputElement>('input[type=range]')!.disabled).toBe(true)
    expect(color.disabled).toBe(true)
  })

  it('keeps everyday controls visible and resets the explicit token reveal on close', async () => {
    const { fixture, page } = await renderLamp(bulb)
    expect(page.textContent).toContain('Online')
    expect(page.textContent).toContain('LAN Control')
    expect(page.querySelector('button[aria-label="Execute command"]')).toBeTruthy()
    const details = button(page, 'Details')
    expect(details.getAttribute('aria-expanded')).toBe('false')
    for (const field of [lamp.did, lamp.mac, lamp.localip, bulb.model, lamp.token]) {
      expect(page.textContent).not.toContain(field)
    }
    details.click()
    await fixture.whenStable()
    expect(details.getAttribute('aria-expanded')).toBe('true')
    for (const field of [lamp.did, lamp.mac, lamp.localip, bulb.model]) {
      expect(page.textContent).toContain(field)
    }
    expect(page.textContent).not.toContain(lamp.token)
    const reveal = button(page, 'Reveal token')
    expect(reveal.getAttribute('aria-expanded')).toBe('false')
    reveal.click()
    await fixture.whenStable()
    expect(reveal.getAttribute('aria-expanded')).toBe('true')
    expect(page.textContent).toContain(lamp.token)
    details.click()
    await fixture.whenStable()
    details.click()
    await fixture.whenStable()
    expect(page.textContent).not.toContain(lamp.token)
    expect(button(page, 'Reveal token').getAttribute('aria-expanded')).toBe('false')
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual(['login', 'get_devices'])
  })

  const readings = {
    kind: 'Available', truncated: false,
    services: [{
      siid: 2, label: 'Left light', properties: [
        { piid: 1, label: 'Power', state: { kind: 'Value', value: false } },
        { piid: 2, label: 'Mode', state: { kind: 'Value', value: 0, choice: 'Day' } },
        { piid: 3, label: 'Brightness', unit: 'percentage', state: { kind: 'Value', value: 0 } },
        { piid: 4, label: 'Counter', state: { kind: 'Value', value: '9223372036854775807' } },
      ],
    }, {
      siid: 5, label: 'Right light', properties: [
        { piid: 1, label: 'Power', state: { kind: 'Unavailable' } },
        { piid: 3, label: 'Mode', state: { kind: 'Unsupported' } },
      ],
    }],
  }

  const editable = {
    kind: 'Available', truncated: false, verifySpec: false,
    services: [{
      siid: 2, label: 'Left', properties: [
        { piid: 1, label: 'Power', state: { kind: 'Value', value: false },
          control: { ticket: 'one', domain: { kind: 'Toggle' } } },
        { piid: 3, label: 'Brightness', unit: 'percentage', state: { kind: 'Value', value: 50 },
          control: { ticket: 'three', domain: { kind: 'Range', min: 5, max: 100, step: 5 } } },
        { piid: 4, label: 'Mode', state: { kind: 'Value', value: 2, choice: 'Night' },
          control: { ticket: 'four', domain: { kind: 'Choice', options: [
            { value: 0, label: 'Day' }, { value: 2, label: 'Night' },
          ] } } },
        { piid: 5, label: 'Unknown', state: { kind: 'Unavailable' } },
      ],
    }],
  }

  async function openControls() {
    const { page, fixture } = await renderLamp()
    ipc.mockReturnValueOnce(editable)
    button(page, 'Readings').click()
    await expect.poll(() => page.querySelector('input[type=range]')).toBeTruthy()
    const apply = (name: string) =>
      page.querySelector<HTMLButtonElement>(`button[aria-label="Apply Left · ${name}"]`)!
    return { page, fixture, apply }
  }

  it('keeps reported RGB without a stale picker while MIoT adjustments continue', async () => {
    const { page, fixture } = await renderLamp(bulb)
    ipc.mockReturnValueOnce({ ...editable, lights: [
      { field: 'Rgb', state: { kind: 'Value', value: 65280 },
        control: { ticket: 'rgb', domain: { kind: 'Rgb' } } },
    ] })
    button(page, 'Readings').click()
    await fixture.whenStable()
    expect(page.querySelector('input[type=color]')).toBeTruthy()
    const slider = page.querySelector<HTMLInputElement>('input[type=range]')!
    for (const [ticket, value] of [['three', 55], ['rotated', 65]] as const) {
      slider.value = String(value)
      slider.dispatchEvent(new Event('input'))
      ipc.mockReturnValueOnce({ kind: 'Acknowledged', pending: false, check: {
        kind: 'Matched', state: { kind: 'Value', value }, ticket: 'rotated',
      } })
      page.querySelector<HTMLButtonElement>('[aria-label="Apply Left · Brightness"]')!.click()
      await fixture.whenStable()
      expect(ipc.mock.calls.at(-1)?.[1]).toMatchObject({ change: { ticket, value } })
      expect(page.querySelector('input[type=color]')).toBeNull()
      expect(page.textContent).toContain('#00FF00')
      expect(page.textContent).toContain('Refresh readings to update Yeelight controls')
      expect(slider.disabled).toBe(false)
      expect(page.querySelector<HTMLSelectElement>('app-property-control select')!.disabled).toBe(false)
    }
  })

  const transition = {
    kind: 'Transition', aiid: 3, label: 'Set Brightness', ticket: 'fade',
    inputs: [
      { piid: 3, label: 'Brightness', unit: 'percentage', domain: { kind: 'Range', min: 5, max: 100, step: 5 } },
      { piid: 2, label: 'Gradual Duration', unit: 'minutes', domain: { kind: 'Range', min: 1, max: 30, step: 1 } },
    ],
  }

  const identify = {
    siid: 5, label: 'Identify', properties: [],
    actions: [{ kind: 'Identify', aiid: 3, label: 'Identify', ticket: 'locate', inputs: [] }],
  }

  async function openActions() {
    const { page, fixture } = await renderLamp()
    ipc.mockReturnValueOnce({ ...editable, services: [
      { ...editable.services[0], actions: [transition, {
        kind: 'Adjust', aiid: 4, label: 'Color Temperature Up', ticket: 'increase',
        inputs: [{ piid: 15, label: 'Color Temperature Delta', unit: 'kelvin',
          domain: { kind: 'Range', min: 100, max: 500, step: 100 } }],
      }] },
      identify,
    ] })
    button(page, 'Readings').click()
    await expect.poll(() => page.textContent).toContain('Set Brightness gradually')
    return { page, fixture }
  }

  it('requires explicit confirmation of the displayed service and ordered, stepped values', async () => {
    const { page, fixture } = await openActions()
    const trigger = button(page, 'Set Brightness')
    trigger.focus()
    trigger.click()
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('app-device-actions dialog')!
    expect(dialog.open).toBe(true)
    for (const value of [lamp.name, lamp.model, 'Left', 'SIID 2', 'AIID 3', 'minutes']) {
      expect(dialog.textContent).toContain(value)
    }
    expect(page.textContent).not.toContain(lamp.token)
    const confirm = button(dialog, 'Confirm Set Brightness')
    const [level, minutes] = Array.from(dialog.querySelectorAll('input'))
    const edit = (input: HTMLInputElement, value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input'))
    }
    expect(confirm.disabled).toBe(true)
    edit(minutes, '3')
    for (const value of ['0', '55.5', '56', '105', '']) {
      edit(level, value)
      await fixture.whenStable()
      expect(confirm.disabled).toBe(true)
    }
    edit(level, '55')
    minutes.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await fixture.whenStable()
    expect(confirm.disabled).toBe(false)
    expect(ipc).toHaveBeenCalledTimes(3)
    const next = pending<unknown>()
    const reload = pending<unknown>()
    ipc.mockReturnValueOnce(next.promise).mockReturnValueOnce(reload.promise)
    confirm.focus()
    confirm.click()
    confirm.click()
    button(page, 'Refresh readings').click()
    await expect.poll(() => dialog.open).toBe(false)
    await expect.poll(() => page.textContent).toContain('Sending…')
    expect(document.activeElement === trigger).toBe(true)
    expect(trigger.getAttribute('aria-disabled')).toBe('true')
    expect(trigger.getAttribute('aria-busy')).toBe('true')
    expect(page.querySelector<HTMLInputElement>('input.toggle')!.disabled).toBe(true)
    trigger.click()
    expect(ipc).toHaveBeenCalledTimes(4)
    expect(ipc).toHaveBeenLastCalledWith('invoke_action', { sessionId: 1, invocation: {
      target: { did: lamp.did, model: lamp.model, specType: lamp.spec_type },
      siid: 2, aiid: 3, ticket: 'fade', inputs: [{ piid: 3, value: 55 }, { piid: 2, value: 3 }],
    } })
    next.resolve({ kind: 'Pending' })
    await expect.poll(() => page.textContent).toContain('Loading readings')
    expect(document.activeElement === button(page, 'Refresh readings')).toBe(true)
    reload.resolve(readings)
    await expect.poll(() => page.textContent).toContain('Right light')
    expect(page.textContent).toContain('Gradual Duration 3 min')
    expect(page.textContent).toContain('pending. Completion unverified')
    expect(document.activeElement).toBe(button(page, 'Refresh readings'))
    expect(ipc.mock.calls.slice(3).map(([name]) => name)).toEqual(['invoke_action', 'get_readings'])
  })

  it('immediately reopens a clean draft after Cancel, Escape or backdrop and sends only the new choice', async () => {
    const { page, fixture } = await openActions()
    const fade = button(page, 'Set Brightness')
    const adjust = button(page, 'Color Temperature Up')
    fade.click()
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('app-device-actions dialog[open]')!
    const [level, minutes] = Array.from(dialog.querySelectorAll('input'))
    for (const [field, value] of [[level, '55'], [minutes, '2']] as const) {
      field.value = value
      field.dispatchEvent(new Event('input'))
    }
    await fixture.whenStable()
    expect(button(dialog, 'Confirm').disabled).toBe(false)

    // Leave no intervening render between each dismissal and its next opening.
    button(dialog, 'Cancel').click()
    fade.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect(Array.from(dialog.querySelectorAll('input'), el => el.value)).toEqual(['', ''])
    expect(document.activeElement === dialog.querySelector('input')).toBe(true)
    expect(button(dialog, 'Confirm').disabled).toBe(true)

    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    adjust.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect(document.activeElement === dialog.querySelector('select')).toBe(true)
    const select = dialog.querySelector('select')!
    select.value = '200'
    select.dispatchEvent(new Event('change'))
    dialog.click()
    adjust.click()
    await fixture.whenStable()
    // A native close event can arrive after the new modal is already visible.
    dialog.dispatchEvent(new Event('close'))
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    const choice = dialog.querySelector('select')!
    expect(choice.value).toBe('')
    expect(document.activeElement === choice).toBe(true)
    // The backdrop handler must not cancel a click inside the editor.
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    expect(choice.dispatchEvent(click)).toBe(true)
    const confirm = button(dialog, 'Confirm Color Temperature Up')
    expect(confirm.disabled).toBe(true)
    choice.value = '400'
    choice.dispatchEvent(new Event('change'))
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledTimes(3)
    ipc.mockReturnValueOnce({ kind: 'Rejected' })
    confirm.focus()
    confirm.click()
    confirm.click()
    adjust.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(false)
    expect(document.activeElement === adjust).toBe(true)
    expect(ipc).toHaveBeenCalledTimes(4)
    expect(ipc).toHaveBeenLastCalledWith('invoke_action', { sessionId: 1, invocation: {
      target: { did: lamp.did, model: lamp.model, specType: lamp.spec_type },
      siid: 2, aiid: 4, ticket: 'increase', inputs: [{ piid: 15, value: 400 }],
    } })
    expect(page.textContent).toContain('Refresh before using controls again')
  })

  it('retires an open confirmation on service replacement and focuses safe Cancel without inputs', async () => {
    const fixture = TestBed.createComponent(DeviceActionsComponent)
    const page: HTMLElement = fixture.nativeElement
    fixture.componentRef.setInput('device', lamp)
    fixture.componentRef.setInput('blocked', false)
    fixture.componentRef.setInput('service', identify)
    const run = vi.fn()
    fixture.componentInstance.run.subscribe(run)
    await fixture.whenStable()
    button(page, 'Identify').click()
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('dialog')!
    const oldConfirm = button(dialog, 'Confirm')
    expect(document.activeElement === button(dialog, 'Cancel')).toBe(true)
    fixture.componentRef.setInput('service', { ...identify, siid: 8 })
    await fixture.whenStable()
    expect(dialog.open).toBe(false)
    oldConfirm.click()
    button(page, 'Identify').click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect(dialog.textContent).toContain('SIID 8')
    expect(run).not.toHaveBeenCalled()
  })

  it('keeps keyboard selection local and clears a cancelled action draft', async () => {
    const { page, fixture } = await openActions()
    const trigger = button(page, 'Color Temperature Up')
    trigger.focus()
    trigger.click()
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('app-device-actions dialog[open]')!
    const select = dialog.querySelector('select')!
    expect(Array.from(select.options, item => item.value)).toEqual(['', '100', '200', '300', '400', '500'])
    select.value = '300'
    select.dispatchEvent(new Event('change'))
    await fixture.whenStable()
    expect(button(dialog, 'Confirm').disabled).toBe(false)
    select.value = ''
    select.dispatchEvent(new Event('change'))
    await fixture.whenStable()
    expect(button(dialog, 'Confirm').disabled).toBe(true)
    select.value = '300'
    select.dispatchEvent(new Event('change'))
    const cancel = button(dialog, 'Cancel')
    cancel.focus()
    cancel.click()
    await fixture.whenStable()
    expect(document.activeElement === trigger).toBe(true)
    expect(dialog.hasAttribute('aria-label')).toBe(false)
    trigger.click()
    await fixture.whenStable()
    expect(dialog.querySelector('select')!.value).toBe('')
    expect(button(dialog, 'Confirm').disabled).toBe(true)
    expect(ipc).toHaveBeenCalledTimes(3)
  })

  it('cancels without sending, then submits only the chosen no-input action and redacts failure', async () => {
    const { page, fixture } = await openActions()
    const trigger = button(page, 'Identify')
    trigger.focus()
    trigger.click()
    await fixture.whenStable()
    const dialog = page.querySelector<HTMLDialogElement>('app-device-actions dialog[open]')!
    expect(dialog.textContent).toContain('SIID 5')
    expect(dialog.textContent).toContain('sound or flash')
    for (const event of ['cancel', 'click']) {
      button(dialog, 'Cancel').focus()
      dialog.dispatchEvent(new Event(event, { cancelable: true }))
      await fixture.whenStable()
      expect(dialog.open).toBe(false)
      expect(document.activeElement === trigger).toBe(true)
      expect(ipc).toHaveBeenCalledTimes(3)
      trigger.click()
      await fixture.whenStable()
    }
    ipc.mockRejectedValueOnce(new Error('private'))
    const confirm = button(dialog, 'Confirm Identify')
    confirm.focus()
    confirm.click()
    await expect.poll(() => page.textContent).toContain('Outcome unknown. No retry.')
    expect(ipc).toHaveBeenLastCalledWith('invoke_action', { sessionId: 1, invocation: {
      target: { did: lamp.did, model: lamp.model, specType: lamp.spec_type },
      siid: 5, aiid: 3, ticket: 'locate', inputs: [],
    } })
    expect(document.activeElement === trigger).toBe(true)
    expect(page.textContent).not.toContain('private')
    trigger.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(false)
    expect(ipc).toHaveBeenCalledTimes(4)
  })

  for (const destination of ['Color Temperature Up', 'Apply', 'Refresh readings']) {
    it(`keeps focus on Refresh through reload after moving to ${destination} during Sending`, async () => {
      const { page, fixture } = await openActions()
      const ack = pending<unknown>()
      const reload = pending<unknown>()
      ipc.mockReturnValueOnce(ack.promise).mockReturnValueOnce(reload.promise)
      button(page, 'Identify').click()
      await fixture.whenStable()
      const confirm = button(page, 'Confirm Identify')
      confirm.focus()
      confirm.click()
      await expect.poll(() => page.textContent).toContain('Sending…')
      const refresh = button(page, 'Refresh readings')
      const moved = button(page, destination)
      moved.focus()
      expect(document.activeElement === moved).toBe(true)
      ack.resolve({ kind: destination === 'Apply' ? 'Pending' : 'Acknowledged' })
      await expect.poll(() => page.textContent).toContain('Loading readings')
      expect(document.activeElement === refresh).toBe(true)
      if (destination === 'Apply') reload.reject({ kind: 'RequestFailed' })
      else reload.resolve(readings)
      await expect.poll(() => page.textContent).toContain(
        destination === 'Apply' ? 'Readings unavailable' : 'Right light'
      )
      expect(document.activeElement === refresh).toBe(true)
      expect(ipc.mock.calls.slice(3).map(([name]) => name)).toEqual(['invoke_action', 'get_readings'])
    })
  }

  for (const moved of [false, true]) {
    it(`keeps focus on ${moved ? 'Details' : 'Refresh'} if an action-only reload fails`, async () => {
      const { page, fixture } = await renderLamp()
      const ack = pending<unknown>()
      const reload = pending<unknown>()
      ipc.mockReturnValueOnce({ ...editable, services: [identify] })
        .mockReturnValueOnce(ack.promise).mockReturnValueOnce(reload.promise)
      button(page, 'Readings').click()
      await expect.poll(() => page.textContent).toContain('Identify')
      expect(page.textContent).not.toContain('Values may be cached')
      const trigger = button(page, 'Identify')
      trigger.focus()
      trigger.click()
      await fixture.whenStable()
      const confirm = button(page, 'Confirm Identify')
      confirm.focus()
      confirm.click()
      await expect.poll(() => page.textContent).toContain('Sending…')
      expect(document.activeElement === trigger).toBe(true)
      const focus = button(page, moved ? 'Details' : 'Refresh readings')
      if (moved) focus.focus()
      ack.resolve({ kind: 'Acknowledged' })
      await expect.poll(() => page.textContent).toContain('Loading readings')
      expect(document.activeElement === focus).toBe(true)
      reload.reject({ kind: 'RequestFailed' })
      await expect.poll(() => page.textContent).toContain('Readings unavailable')
      expect(document.activeElement === focus).toBe(true)
      expect(page.textContent).toContain('Completion unverified')
      expect(ipc.mock.calls.slice(3).map(([name]) => name)).toEqual(['invoke_action', 'get_readings'])
    })
  }

  it('a late cloud acknowledgement cannot reopen, refresh or repeat a closed action', async () => {
    const { page, fixture } = await openActions()
    const next = pending<unknown>()
    ipc.mockReturnValueOnce(next.promise)
    button(page, 'Identify').click()
    await fixture.whenStable()
    const confirm = button(page, 'Confirm Identify')
    confirm.focus()
    confirm.click()
    await expect.poll(() => page.textContent).toContain('Sending…')
    const close = button(page, 'Readings')
    close.focus()
    close.click()
    await expect.poll(() => page.querySelector('app-device-readings')).toBeNull()
    next.resolve({ kind: 'Acknowledged' })
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledTimes(4)
    expect(page.textContent).not.toContain('acknowledged')
    expect(document.activeElement === close).toBe(true)
  })

  it('keeps drafts separate and commits only once even on duplicate or competing activation', async () => {
    const { page, fixture, apply } = await openControls()
    expect(page.querySelectorAll('app-property-control')).toHaveLength(3)
    const slider = page.querySelector<HTMLInputElement>('input[type=range]')!
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['5', '100', '5', '50'])
    const submit = apply('Brightness')
    submit.click()
    for (const value of ['55', '60', '65']) {
      slider.value = value
      slider.dispatchEvent(new Event('input'))
    }
    page.querySelector<HTMLInputElement>('app-property-control input[type=checkbox]')!.click()
    await fixture.whenStable()
    expect(page.textContent).toContain('50%')
    expect(page.textContent).toContain('Set to 65')
    expect(ipc).toHaveBeenCalledTimes(3)
    const next = pending<unknown>()
    ipc.mockReturnValueOnce(next.promise)
    submit.focus()
    submit.click()
    submit.click()
    apply('Power').click()
    button(page, 'Refresh readings').click()
    await expect.poll(() => page.textContent).toContain('Requested 65%')
    expect(ipc).toHaveBeenCalledTimes(4)
    expect(ipc).toHaveBeenLastCalledWith('set_property', { sessionId: 1, change: {
      target: { did: lamp.did, model: lamp.model, specType: lamp.spec_type },
      siid: 2, piid: 3, ticket: 'three', value: 65,
    } })
    expect(slider.disabled).toBe(true)
    next.resolve({ kind: 'Acknowledged', pending: false, check: {
      kind: 'Matched', state: { kind: 'Value', value: 65 }, ticket: 'new',
    } })
    await expect.poll(() => page.textContent).toContain('Cloud value matches')
    expect(page.textContent).not.toContain('50%')
    expect(page.querySelector('input[type=range]')).toBe(slider)
    expect(document.activeElement).toBe(submit)
    submit.click()
    expect(ipc).toHaveBeenCalledTimes(4)
    slider.value = '70'
    slider.dispatchEvent(new Event('input'))
    ipc.mockReturnValueOnce({ kind: 'Rejected' })
    submit.click()
    await expect.poll(() => page.textContent).toContain('Cloud rejected')
    expect(ipc.mock.calls.at(-1)?.[1]).toMatchObject({ change: { ticket: 'new', value: 70 } })
    ipc.mockReturnValueOnce(readings)
    button(page, 'Refresh readings').click()
    await expect.poll(() => page.textContent).toContain('Right light')
    expect(page.textContent).not.toContain('Cloud rejected')
  })

  it.each([true, false])('requires refresh after a match without a ticket (pending %s)', async (pending) => {
    const { page, apply } = await openControls()
    const toggle = page.querySelector<HTMLInputElement>('input.toggle')!
    toggle.click()
    ipc.mockReturnValueOnce({ kind: 'Acknowledged', pending, check: {
      kind: 'Matched', state: { kind: 'Value', value: true },
    } })
    apply('Power').click()
    await expect.poll(() => page.textContent).toContain('Cloud value matches')
    expect(page.textContent).toContain(pending ? 'pending' : 'acknowledged')
    expect(page.textContent).toContain('Refresh readings before another change')
    expect(page.querySelector('dd')!.textContent!.trim()).toBe('On')
    expect(toggle.disabled).toBe(true)
    expect(page.querySelector<HTMLInputElement>('input[type=range]')!.disabled).toBe(true)
    toggle.click()
    apply('Power').click()
    expect(ipc).toHaveBeenCalledTimes(4)
    ipc.mockReturnValueOnce(editable)
    button(page, 'Refresh readings').click()
    await expect.poll(() => page.querySelector<HTMLInputElement>('input.toggle')?.disabled).toBe(false)
  })

  it('disables Apply for a non-finite slider draft', async () => {
    const { page, fixture, apply } = await openControls()
    const slider = page.querySelector<HTMLInputElement>('input[type=range]')!
    Object.defineProperty(slider, 'valueAsNumber', { value: NaN })
    slider.dispatchEvent(new Event('input'))
    await fixture.whenStable()
    ipc.mockReturnValueOnce({ kind: 'Invalid' })
    apply('Brightness').click()
    expect(ipc).toHaveBeenCalledTimes(3)
    expect(apply('Brightness').getAttribute('aria-disabled')).toBe('true')
  })

  it('sends choice zero as a number, then displays conflicting cloud data until refresh', async () => {
    const { page, apply } = await openControls()
    const select = page.querySelector<HTMLSelectElement>('app-property-control select')!
    expect(select.value).toBe('2')
    select.value = '0'
    select.dispatchEvent(new Event('change'))
    expect(ipc).toHaveBeenCalledTimes(3)
    ipc.mockReturnValueOnce({ kind: 'Acknowledged', pending: true, check: {
      kind: 'Different', state: { kind: 'Value', value: 2, choice: 'Night' },
    } })
    apply('Mode').click()
    await expect.poll(() => page.textContent).toContain('different value')
    expect(ipc.mock.calls.at(-1)?.[1]).toMatchObject({ change: { piid: 4, value: 0 } })
    expect(page.textContent).toContain('Requested Day (0)')
    expect(page.textContent).toContain('Night (2)')
    expect(page.textContent).toContain('pending')
    apply('Mode').click()
    expect(ipc).toHaveBeenCalledTimes(4)
  })

  it('keeps the old report after an interrupted toggle, hides errors and requires refresh', async () => {
    const { page, apply } = await openControls()
    const toggle = page.querySelector<HTMLInputElement>('input.toggle')!
    toggle.click()
    expect(ipc).toHaveBeenCalledTimes(3)
    ipc.mockRejectedValueOnce(new Error('private'))
    apply('Power').click()
    await expect.poll(() => page.textContent).toContain('Outcome unknown')
    expect(page.textContent).not.toContain('private')
    expect(page.querySelector('dd')!.textContent!.trim()).toBe('Off')
    expect(ipc.mock.calls.at(-1)?.[1]).toMatchObject({ change: { value: true } })
    expect(toggle.disabled).toBe(true)
  })

  it('drops a late write when the input device is replaced', async () => {
    const late = pending<unknown>()
    ipc.mockReturnValueOnce(first).mockReturnValueOnce(editable).mockReturnValueOnce(late.promise)
      .mockReturnValueOnce(readings)
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DeviceReadingsComponent)
    const page: HTMLElement = fixture.nativeElement
    fixture.componentRef.setInput('device', lamp)
    await fixture.whenStable()
    page.querySelector<HTMLInputElement>('input.toggle')!.click()
    page.querySelector<HTMLButtonElement>('button[aria-label^=Apply]')!.click()
    await expect.poll(() => page.textContent).toContain('Sending')
    fixture.componentRef.setInput('device', { ...lamp, did: 'replacement' })
    await expect.poll(() => page.textContent).toContain('Right light')
    late.resolve({ kind: 'Acknowledged', pending: false, check: {
      kind: 'Matched', state: { kind: 'Value', value: true }, ticket: 'new',
    } })
    await fixture.whenStable()
    expect(page.textContent).not.toContain('matches')
    expect(page.querySelector('dd')!.textContent!.trim()).toBe('Off')
  })

  it('opens one cloud snapshot directly and clears it during explicit refresh', async () => {
    const { page, fixture } = await renderLamp()
    const open = button(page, 'Readings')
    expect(open.getAttribute('aria-expanded')).toBe('false')
    expect(ipc).toHaveBeenCalledTimes(2)
    const next = pending<unknown>()
    ipc.mockReturnValueOnce(readings).mockReturnValueOnce(next.promise)
    open.click()
    await expect.poll(() => page.textContent).toContain('Cloud snapshot')
    const target = { did: lamp.did, model: lamp.model, specType: lamp.spec_type }
    expect(ipc).toHaveBeenLastCalledWith('get_readings', { sessionId: 1, target, refreshSpec: false })
    expect(open.getAttribute('aria-expanded')).toBe('true')
    expect(Array.from(page.querySelectorAll('dd'), el => el.textContent?.trim())).toEqual([
      'Off', 'Day (0)', '0%', '9223372036854775807', 'Unavailable', 'Unsupported',
    ])
    for (const hidden of [lamp.did, lamp.model, lamp.localip, lamp.mac, lamp.token, lamp.spec_type]) {
      expect(page.textContent).not.toContain(hidden)
    }
    expect(page.textContent).toContain('Right light')
    expect(ipc).toHaveBeenCalledTimes(3)
    button(page, 'Refresh readings').click()
    await expect.poll(() => page.textContent).toContain('Loading readings')
    expect(page.querySelector('dd')).toBeNull()
    expect(ipc).toHaveBeenLastCalledWith('get_readings', { sessionId: 1, target, refreshSpec: false })
    next.reject({ kind: 'RequestFailed', message: 'private' })
    await expect.poll(() => page.textContent).toContain('Readings unavailable')
    expect(page.textContent).not.toContain('private')
    open.click()
    await fixture.whenStable()
    expect(page.querySelector('app-device-readings')).toBeNull()
    expect(ipc).toHaveBeenCalledTimes(4)
  })

  it('keeps Refresh readings focused during loading, success and failure without stealing focus', async () => {
    const { page } = await renderLamp()
    ipc.mockReturnValueOnce(readings)
    button(page, 'Readings').click()
    await expect.poll(() => page.textContent).toContain('Cloud snapshot')
    const refresh = button(page, 'Refresh readings')
    refresh.focus()
    for (const [i, outcome] of ['success', 'failure', 'moved'].entries()) {
      const next = pending<unknown>()
      ipc.mockReturnValueOnce(next.promise)
      refresh.click()
      expect(document.activeElement === refresh).toBe(true)
      await expect.poll(() => page.textContent).toContain('Loading readings')
      expect(document.activeElement?.tagName).toBe('BUTTON')
      expect(document.activeElement === refresh).toBe(true)
      expect(refresh.getAttribute('aria-disabled')).toBe('true')
      expect(refresh.getAttribute('aria-busy')).toBe('true')
      refresh.click()
      expect(ipc).toHaveBeenCalledTimes(4 + i)
      const focus = outcome === 'moved' ? button(page, 'Details') : refresh
      if (outcome === 'moved') focus.focus()
      if (outcome === 'failure') next.reject({ kind: 'RequestFailed' })
      else next.resolve(readings)
      await expect.poll(() => page.textContent).toContain(
        outcome === 'failure' ? 'Readings unavailable' : 'Cloud snapshot'
      )
      expect(refresh.getAttribute('aria-disabled')).toBe('false')
      expect(refresh.getAttribute('aria-busy')).toBe('false')
      expect(document.activeElement === focus).toBe(true)
    }
  })

  it('only forces discovery for missing specifications and distinguishes a busy reader', async () => {
    const { page } = await renderLamp()
    ipc.mockReturnValueOnce({ kind: 'Unsupported' })
      .mockReturnValueOnce({ kind: 'NoSpec' })
      .mockReturnValueOnce({ kind: 'Busy' })
      .mockReturnValueOnce(readings)
    button(page, 'Readings').click()
    await expect.poll(() => page.textContent).toContain('No supported readable')
    for (const [refreshSpec, message] of [
      [false, 'No matching specification'],
      [true, 'A device request is in progress'],
      [false, 'Cloud snapshot'],
    ] as const) {
      button(page, 'Refresh readings').click()
      await expect.poll(() => page.textContent).toContain(message)
      expect(ipc).toHaveBeenLastCalledWith('get_readings', expect.objectContaining({ refreshSpec }))
    }
  })

  it('consumes a specification retry once even when the input is later reconnected', async () => {
    ipc.mockReturnValueOnce(first).mockReturnValueOnce({ kind: 'SpecUnavailable' })
      .mockReturnValueOnce(readings).mockReturnValueOnce(readings)
    await auth.login(credentials)
    const fixture = TestBed.createComponent(DeviceReadingsComponent)
    const page: HTMLElement = fixture.nativeElement
    fixture.componentRef.setInput('device', lamp)
    await fixture.whenStable()
    button(page, 'Refresh readings').click()
    await fixture.whenStable()
    expect(ipc).toHaveBeenLastCalledWith('get_readings', expect.objectContaining({ refreshSpec: true }))
    fixture.componentRef.setInput('device', { ...lamp, isOnline: false })
    await fixture.whenStable()
    fixture.componentRef.setInput('device', lamp)
    await fixture.whenStable()
    expect(ipc).toHaveBeenLastCalledWith('get_readings', expect.objectContaining({ refreshSpec: false }))
    expect(ipc).toHaveBeenCalledTimes(4)
  })

  it('formats common units and preserves empty strings in labeled choices', async () => {
    const { page } = await renderLamp()
    ipc.mockReturnValueOnce({
      ...readings,
      services: [{ siid: 1, label: 'Conditions', properties: [
        { piid: 1, label: 'Temperature', unit: 'celsius', state: { kind: 'Value', value: -1.5 } },
        { piid: 2, label: 'Mode', unit: 'none', state: { kind: 'Value', value: '', choice: 'Idle' } },
        { piid: 3, label: 'Speed', unit: 'custom', state: { kind: 'Value', value: 2, choice: '' } },
      ] }],
    })
    button(page, 'Readings').click()
    await expect.poll(() => page.textContent).toContain('Conditions')
    expect(Array.from(page.querySelectorAll('dd'), el => el.textContent?.trim())).toEqual([
      '-1.5 °C', 'Idle (“”)', '2 custom',
    ])
  })

  it('does not read an offline device or display an unknown value as Off', async () => {
    const { page } = await renderLamp({ ...lamp, isOnline: false })
    button(page, 'Readings').click()
    await expect.poll(() => page.textContent).toContain('Device offline')
    expect(ipc).toHaveBeenCalledTimes(2)
    expect(page.querySelector('dd')).toBeNull()
  })

  it('explicitly retries stale metadata and keeps unsupported and renewed distinct', async () => {
    const { page } = await renderLamp()
    ipc.mockReturnValueOnce({ kind: 'Stale' })
      .mockReturnValueOnce({ kind: 'Unsupported' })
      .mockReturnValueOnce({ kind: 'Renewed' })
      .mockReturnValueOnce(readings)
    button(page, 'Readings').click()
    await expect.poll(() => page.textContent).toContain('outdated')
    button(page, 'Refresh readings').click()
    await expect.poll(() => page.textContent).toContain('No supported readable')
    expect(ipc).toHaveBeenLastCalledWith('get_readings', expect.objectContaining({ refreshSpec: true }))
    button(page, 'Refresh readings').click()
    await expect.poll(() => page.textContent).toContain('Session renewed')
    expect(ipc).toHaveBeenLastCalledWith('get_readings', expect.objectContaining({ refreshSpec: false }))
    expect(ipc).toHaveBeenCalledTimes(5)
    button(page, 'Refresh readings').click()
    await expect.poll(() => page.textContent).toContain('Right light')
    expect(ipc).toHaveBeenLastCalledWith('get_readings', expect.objectContaining({ refreshSpec: false }))
  })

  for (const change of ['details', 'card refresh', 'region', 'account', 'logout']) {
    it(`discards pending readings after ${change}`, async () => {
      const { page, fixture } = await renderLamp()
      const late = pending<unknown>()
      ipc.mockReturnValueOnce(late.promise)
      button(page, 'Readings').click()
      await expect.poll(() => page.textContent).toContain('Loading readings')
      if (change === 'details') button(page, 'Details').click()
      else if (change === 'card refresh') {
        ipc.mockReturnValueOnce([{ ...lamp, spec_type: 'replacement' }])
        page.querySelector<HTMLButtonElement>('button[aria-label="Refresh device"]')!.click()
      } else if (change === 'logout') await auth.logout()
      else {
        ipc.mockReturnValueOnce(second).mockReturnValueOnce([lamp])
        if (change === 'region') await auth.setCountry(first.id, 'us')
        else await auth.login(credentials)
      }
      await expect.poll(() => page.querySelector('app-device-readings')).toBeNull()
      late.resolve(readings)
      await fixture.whenStable()
      expect(page.textContent).not.toContain('Left light')
      expect(page.textContent).not.toContain('9223372036854775807')
    })
  }

  it('inspects published service metadata only on request, even for an offline device', async () => {
    const { fixture, page } = await renderLamp({ ...lamp, isOnline: false })
    expect(page.textContent).toContain('Offline')
    const lookup = pending<unknown>()
    ipc.mockReturnValueOnce(lookup.promise)
    button(page, 'Details').click()
    await fixture.whenStable()
    expect(ipc).toHaveBeenCalledTimes(2)
    button(page, 'View MIoT capabilities').click()
    await expect.poll(() => page.textContent).toContain('Loading published')
    expect(ipc).toHaveBeenLastCalledWith('get_spec', {
      sessionId: first.id, model: lamp.model, specType: lamp.spec_type, refresh: false,
    })
    lookup.resolve(metadata)
    await fixture.whenStable()
    for (const field of ['unverified', lamp.spec_type, 'Left light', 'SIID 2', 'PIID 3',
      'Published access · read / write', 'percentage', '1 to 100, step 1', '0 Day', '2 Night', 'AIID 1',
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
    button(page, 'Details').click()
    await fixture.whenStable()
    button(page, 'View MIoT capabilities').click()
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
    expect(page.textContent).not.toContain(lamp.token)
  })

  it('retries a failed explicit refresh of a missing pin and resets on reopen', async () => {
    const { fixture, page } = await renderLamp()
    ipc.mockReturnValueOnce(null)
      .mockRejectedValueOnce('offline')
      .mockReturnValueOnce(metadata)
      .mockRejectedValueOnce('offline')
      .mockReturnValueOnce(null)
    button(page, 'Details').click()
    await fixture.whenStable()
    button(page, 'View MIoT capabilities').click()
    await expect.poll(() => page.textContent).toContain('No published MIoT specification')
    button(page, 'Refresh specification').click()
    await expect.poll(() => page.textContent).toContain('Specification unavailable')
    button(page, 'Retry').click()
    await expect.poll(() => page.textContent).toContain(metadata.label)
    const args = { sessionId: first.id, model: lamp.model, specType: lamp.spec_type }
    expect(ipc).toHaveBeenLastCalledWith('get_spec', { ...args, refresh: true })

    button(page, 'Refresh specification').click()
    await expect.poll(() => page.textContent).toContain('Specification unavailable')
    button(page, 'Hide MIoT capabilities').click()
    await fixture.whenStable()
    button(page, 'View MIoT capabilities').click()
    await expect.poll(() => page.textContent).toContain('No published MIoT specification')
    expect(ipc).toHaveBeenLastCalledWith('get_spec', { ...args, refresh: false })
  })

  it('separates an unavailable catalog from an unsupported model and retries explicitly', async () => {
    const { fixture, page } = await renderLamp()
    ipc.mockRejectedValueOnce('secret').mockReturnValueOnce(null)
    button(page, 'Details').click()
    await fixture.whenStable()
    button(page, 'View MIoT capabilities').click()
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

  for (const change of ['card refresh', 'region', 'account', 'logout']) {
    it(`drops a revealed token and late specification after ${change}`, async () => {
      const { fixture, page } = await renderLamp()
      const lookup = pending<unknown>()
      const replacement = { ...lamp, name: 'New lamp', token: 'replacement-token' }
      ipc.mockReturnValueOnce(lookup.promise)
      button(page, 'Details').click()
      await fixture.whenStable()
      button(page, 'Reveal token').click()
      button(page, 'View MIoT capabilities').click()
      await expect.poll(() => page.textContent).toContain('Loading published')
      expect(page.textContent).toContain(lamp.token)
      if (change === 'card refresh') {
        ipc.mockReturnValueOnce([replacement])
        page.querySelector<HTMLButtonElement>('app-device [data-tip="Refresh"] button')!.click()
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
      expect(page.querySelector('app-device-details')).toBeNull()
      if (change !== 'logout') {
        await expect.poll(() => page.textContent).toContain(replacement.name)
        button(page, 'Details').click()
        await fixture.whenStable()
      }
      for (const field of [lamp.token, replacement.token, metadata.label]) {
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
    page.querySelector<HTMLButtonElement>('app-device [data-tip="Refresh"] button')!.click()
    await expect.poll(() => page.textContent).toContain('Device unavailable')
    expect(page.textContent).not.toContain(old.name)
    expect(page.querySelector('app-device [data-tip="Execute command"]')).toBeNull()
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
    page.querySelector<HTMLButtonElement>('[data-tip="Execute command"] button')!.click()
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
            : mi.callDevice({ did: '1', method: 'set' })
      await expect(result).rejects.toMatchObject({ kind: 'SessionExpired' })
      expect(auth.session()).toBeNull()
      expect(auth.notice()).toContain('expired')
      expect(queries.getQueryData(['devices', 1])).toBeUndefined()
      expect(navigate).toHaveBeenCalledWith('/login')
    })
  }

  const saved = {
    id: 'opaque-id',
    suffix: '1234',
    country: 'us',
    status: 'Ready',
  } as const
  const verified = { ...second, account: saved.id, warning: false }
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
    await expect(mi.callDevice({ did: '1', method: 'write' })).rejects.toThrow(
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
      return dispatch(name, args)
    })
    return auth.init()
  }

  function button(page: HTMLElement, text: string) {
    return Array.from(page.querySelectorAll('button')).find((b) =>
      b.textContent.includes(text)
    )!
  }

  it('starts QR only on selection, clears the password and forwards just the region and opt-in', async () => {
    const result = pending<Session>()
    ipc.mockImplementation(() => result.promise)
    const fixture = TestBed.createComponent(LoginPageComponent)
    const page: HTMLElement = fixture.nativeElement
    await fixture.whenStable()
    expect(ipc).not.toHaveBeenCalled()
    fixture.componentInstance.form.setValue({ ...credentials, country: 'us', remember: true })
    button(page, 'Sign in with QR code').click()
    await fixture.whenStable()
    const { prompts } = ipc.mock.calls[0][1] as { prompts: Channel<QrProgress> }
    expect(ipc).toHaveBeenCalledWith('login_qr', {
      attempt: { frontend: 7, sequence: 1 },
      country: 'us',
      remember: true,
      prompts,
    })
    expect(fixture.componentInstance.form.controls.password.value).toBe('')
    expect(page.querySelector('input')).toBeNull()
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
    button(page, 'Sign in with QR code').click()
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
      button(page, 'Sign in with QR code').click()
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
    expect(page.textContent).toContain('••••1234 · USA')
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
    button(page, '••••1234').click()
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
    expect(page.textContent).not.toContain('••••1234')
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
        const other = { ...saved, id: 'other', suffix: '9999' }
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
        if (failure) expect(button(page, '••••9999').disabled).toBe(true)
        else expect(page.textContent).not.toContain('••••9999')
      }
    )
  }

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
