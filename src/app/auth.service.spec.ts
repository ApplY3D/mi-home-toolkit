import { TestBed } from '@angular/core/testing'
import { provideRouter, Router } from '@angular/router'
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query-experimental'
import type { Channel } from '@tauri-apps/api/core'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'
import { loggedInGuardWithRedirect } from './app.routes'
import { AuthService, Prompt } from './auth.service'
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
const credentials = { email: 'sample@example.invalid', password: 'dummy', country: 'cn' }
const first = { id: 1, country: 'cn' }
const second = { id: 2, country: 'us' }

describe('desktop sign-in and devices', () => {
  let auth: AuthService
  let queries: QueryClient
  let navigate: Mock<Router['navigateByUrl']>
  let ipc: Mock<Parameters<typeof mockIPC>[0]>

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
      if (command === 'frontend_ready') return { frontend: 7, session: null }
      if (command === 'get_countries')
        return [
          ['cn', 'China'],
          ['us', 'USA'],
        ]
      return ipc(command, args)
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
    mockIPC((command) => (command === 'frontend_ready' ? { frontend: 8, session: first } : []))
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
})
