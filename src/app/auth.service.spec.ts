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
const credentials = { email: 'sample@example.invalid', password: 'dummy', country: 'cn', remember: false }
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
      if (command === 'frontend_ready') return { frontend: 7, session: null, accounts: [] }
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

  function boot(restore: string | null = saved.id) {
    mockIPC((name, args) => {
      if (name === 'frontend_ready')
        return { frontend: 8, session: null, accounts: [saved], restore, warning: false }
      if (name === 'get_countries') return [['us', 'USA']]
      if (name === 'saved_accounts') return [saved]
      return ipc(name, args)
    })
    return auth.init()
  }

  function button(page: HTMLElement, text: string) {
    return Array.from(page.querySelectorAll('button')).find((b) =>
      b.textContent.includes(text)
    )!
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
    const login = pending<Session>()
    ipc
      .mockReturnValueOnce(login.promise)
      .mockResolvedValueOnce(verified)
      .mockResolvedValueOnce([saved, { ...saved, id: 'obsolete', status: 'Removing' }])
      .mockResolvedValueOnce([saved])
    const signingIn = auth.login({ ...credentials, remember: true })
    await auth.cancel()
    login.resolve(verified)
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
