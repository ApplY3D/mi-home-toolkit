import { Component } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { provideRouter, Router, RouterOutlet } from '@angular/router'
import { provideTanStackQuery, QueryClient } from '@tanstack/angular-query-experimental'
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks'
import { afterEach, expect, it, vi } from 'vitest'
import { routes } from './app.routes'
import { AuthService } from './auth.service'
import { MiService } from './mi.service'
import type { Device } from './types'

@Component({ imports: [RouterOutlet], template: '<router-outlet />' })
class Host {}

const desk = {
  did: '1',
  name: 'Desk',
  model: 'demo.light',
  isOnline: true,
  token: '',
  tokenRef: 'first',
  rowRef: 'a',
}
const hall = { ...desk, did: '2', name: 'Hall', tokenRef: 'second', rowRef: 'b' }
const refreshed = { ...desk, tokenRef: 'new', rowRef: 'c' }
const initial = { id: 1, revision: 0, country: 'cn', profile: null, account: null, warning: false }
const queries = new QueryClient()
function list(devices: (typeof desk)[], revision = 0, version = 1) {
  return {
    session: { ...initial, revision },
    inventory: { devices, version },
    result: { Ok: null },
  }
}

afterEach(() => {
  TestBed.resetTestingModule()
  clearMocks()
  queries.clear()
  vi.restoreAllMocks()
})

async function mount(local = false, only = false) {
  TestBed.configureTestingModule({
    providers: [provideRouter(routes), provideTanStackQuery(queries), MiService],
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<svg></svg>'))
  TestBed.inject(AuthService).session.set(initial)
  TestBed.inject(AuthService).lanOnly.set(only)
  const first = local ? { ...desk, localControl: true, model: 'yeelink.light.color5' } : desk
  const full = vi.fn().mockResolvedValue(list([first, hall]))
  const one = vi.fn()
  const raw = vi.fn()
  const stop = vi.fn()
  const send = vi.fn()
  const read = vi.fn().mockReturnValue({ session: initial, result: { Ok: { kind: 'NoSpec' } } })
  if (local)
    read.mockReturnValue({
      session: initial,
      result: { Ok: { kind: 'Available', local: 'Active', truncated: false, services: [] } },
    })
  const reveal = vi.fn()
  mockIPC((name, args) => {
    if (name === 'get_devices') return full()
    if (name === 'get_device') return one()
    if (name === 'get_readings') return read(args)
    if (name === 'set_property' || name === 'invoke_action') return send(name, args)
    if (name === 'reveal_token') return reveal(args)
    if (name === 'stop_command') return stop(args)
    if (name === 'call_device') return raw(args)
    throw new Error(name)
  })
  const fixture = TestBed.createComponent(Host)
  const page: HTMLElement = fixture.nativeElement
  fixture.detectChanges()
  await TestBed.inject(Router).navigateByUrl('/devices')
  const cards = () => page.querySelectorAll<HTMLElement>('app-device')
  await expect.poll(() => cards().length).toBe(2)
  const click = async (text: string) => {
    const button = [...page.querySelectorAll<HTMLElement>('button, a')].find((el) =>
      el.textContent.includes(text)
    )!
    button.click()
    await fixture.whenStable()
  }
  const info = async () => {
    cards()[0].querySelector<HTMLButtonElement>('.device-opener')!.click()
    await fixture.whenStable()
    await click('Device info')
  }
  const refresh = (index: number) =>
    cards()[index].querySelector<HTMLButtonElement>('[aria-label="Refresh device"]')!.click()
  return { page, cards, read, send, full, one, raw, stop, reveal, click, info, refresh, fixture }
}

it.each(['complete', 'offline', 'failed', 'missing', 'newer warning'])(
  'checks the current card status after a racing list replacement (%s)',
  async (outcome) => {
    vi.stubGlobal('IntersectionObserver', undefined)
    try {
      const { page, cards, read, send, refresh, full, one, fixture } = await mount()
      const reply = (Ok: unknown) => ({ session: initial, result: { Ok } })
      const power = {
        piid: 1,
        hint: 'Power',
        label: 'Power',
        state: { kind: 'Value', value: true },
        control: { ticket: 'switch', domain: { kind: 'Toggle' } },
      }
      const status = (piid = 1) =>
        reply({
          kind: 'Available',
          truncated: false,
          verifySpec: false,
          services: [{ siid: 2, label: 'Light', properties: [{ ...power, piid }] }],
        })
      read.mockImplementation(() => status())
      const reload = () =>
        page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!.click()
      full.mockResolvedValueOnce(list([refreshed, hall], 0, 2))
      reload()
      const toggle = () => cards()[0].querySelector<HTMLButtonElement>('article [role=switch]')
      await expect.poll(toggle).not.toBeNull()
      send.mockResolvedValueOnce(reply({ kind: 'Unknown' }))
      toggle()!.click()
      const message = () => cards()[0].textContent
      await expect.poll(message).toContain('Delivery uncertain')
      let finish!: (v: unknown) => void
      one.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      refresh(0)
      await expect.poll(() => one.mock.calls.length).toBe(1)
      full.mockResolvedValueOnce(list([{ ...desk, name: 'Interim', rowRef: 'i' }, hall], 0, 3))
      reload()
      await expect.poll(message).toContain('Interim')
      await fixture.whenStable()
      expect(message()).toContain('Delivery uncertain')
      if (outcome === 'newer warning') {
        // The interim card can report a new unknown outcome with identical wording.
        send.mockResolvedValueOnce(reply({ kind: 'Unknown' }))
        toggle()!.click()
        await expect.poll(() => send.mock.calls.length).toBe(2)
        await expect.poll(message).toContain('Delivery uncertain')
        await fixture.whenStable()
      }
      if (outcome === 'failed') read.mockRejectedValueOnce({ kind: 'RequestFailed' })
      if (outcome === 'offline') read.mockReturnValueOnce(reply({ kind: 'Offline' }))
      if (outcome === 'missing') read.mockReturnValueOnce(status(2))
      read.mockClear()
      finish(list([{ ...desk, name: 'Current', rowRef: 'k' }, hall], 0, 4))
      await expect.poll(message).toContain('Current')
      await fixture.whenStable()
      expect(read).toHaveBeenCalledOnce()
      if (outcome === 'complete') expect(message()).not.toContain('Delivery uncertain')
      else expect(message()).toContain('Delivery uncertain')
      expect(send).toHaveBeenCalledTimes(outcome === 'newer warning' ? 2 : 1)
    } finally {
      vi.unstubAllGlobals()
    }
  }
)

it.each([5, 6])(
  'resolves a list error only for a current full reply racing a card refresh (v%s)',
  async (version) => {
    const { full, one, refresh, page, cards, fixture } = await mount()
    const alert = () => page.querySelector('main > [role=alert]')?.textContent
    const reload = () =>
      page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!.click()
    full.mockRejectedValueOnce({ kind: 'RequestFailed' })
    reload()
    await expect.poll(alert).toContain('Unable')
    let finish!: (v: unknown) => void
    full.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const rows = [{ ...refreshed, name: 'New' }, hall]
    one.mockResolvedValueOnce(list(rows, 0, 6))
    refresh(0)
    reload()
    await expect.poll(() => cards()[0].textContent).toContain('New')
    expect(alert()).toContain('Unable')
    finish(list(version === 6 ? rows : [desk, hall], 0, version))
    await expect.poll(() => queries.isFetching()).toBe(0)
    await fixture.whenStable()
    if (version === 6) expect(alert()).toBeUndefined()
    else expect(alert()).toContain('Unable')
    expect(cards()[0].textContent).toContain('New')
  }
)

it('reveals only the latest reference after card refresh, Switch account and Return to devices', async () => {
  const { cards, one, full, reveal, click, info, refresh } = await mount()
  const rows = () => queries.getQueryData<(typeof desk)[]>(['devices', 1])!
  const sibling = rows()[1]
  one.mockResolvedValueOnce(list([refreshed, { ...hall }], 0, 2))
  refresh(0)
  await expect.poll(() => rows()[0].tokenRef).toBe(refreshed.tokenRef)
  expect(rows()[1]).toBe(sibling)
  const old = cards()[0]
  await click('Switch account')
  expect(old.isConnected).toBe(false)
  await click('Return to devices')
  await expect.poll(() => cards().length).toBe(2)
  expect(full).toHaveBeenCalledTimes(1)
  reveal.mockImplementation(({ tokenRef }) =>
    tokenRef === refreshed.tokenRef ? 'synthetic' : null
  )
  await info()
  await click('Reveal')
  expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ tokenRef: refreshed.tokenRef }))
  expect(cards()[0].textContent).toContain('Hide')
  expect(JSON.stringify(rows())).not.toContain('synthetic')
})

for (const renewal of [false, true]) {
  it('keeps a removed row out of the list across remount, renewal=' + renewal, async () => {
    const { cards, one, full, click, refresh } = await mount()
    one.mockResolvedValueOnce(list([hall], renewal ? 1 : 0, renewal ? 1 : 2))
    refresh(renewal ? 1 : 0)
    await expect.poll(() => cards().length).toBe(1)
    await click('Switch account')
    await click('Return to devices')
    await expect.poll(() => cards().length).toBe(1)
    expect(cards()[0].textContent).toContain('Hall')
    expect(full).toHaveBeenCalledTimes(1)
  })
}

it('retires an open draft on sibling renewal, ignores a late list and reveals the renewed row', async () => {
  const { cards, one, full, reveal, raw, click, info, page, fixture } = await mount()
  const mi = TestBed.inject(MiService)
  let release!: (value: unknown) => void
  full.mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
  const late = mi.getDevices()
  await info()
  await click('Send raw command')
  const dialog = page.querySelector<HTMLDialogElement>('app-execute-command-dialog dialog')!
  const method = dialog.querySelector('input')!
  method.value = 'get_prop'
  method.dispatchEvent(new Event('input'))
  one.mockResolvedValueOnce(list([refreshed], 1))
  await mi.getDevice(hall.did)
  release(list([desk, hall], 0, 5))
  expect(await late).toEqual([refreshed])
  await fixture.whenStable()
  expect(dialog.open).toBe(true)
  expect(method.readOnly).toBe(true)
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(method.value).toBe('get_prop')
  dialog.close()
  await fixture.whenStable()
  expect(raw).not.toHaveBeenCalled()
  await expect.poll(() => cards().length).toBe(1)
  reveal.mockReturnValueOnce('synthetic')
  await info()
  await click('Reveal')
  expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ tokenRef: refreshed.tokenRef }))
})

it('keeps the full list due for refresh after a recent single-card update', async () => {
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const { cards, one, full, click, refresh } = await mount()
  clock.mockReturnValue(start + 9 * 60_000)
  one.mockResolvedValueOnce(list([refreshed, hall], 0, 2))
  refresh(0)
  const rows = () => queries.getQueryData<(typeof desk)[]>(['devices', 1])!
  await expect.poll(() => rows()[0].tokenRef).toBe(refreshed.tokenRef)

  await click('Switch account')
  clock.mockReturnValue(start + 11 * 60_000)
  full.mockResolvedValueOnce(list([refreshed], 0, 3))
  await click('Return to devices')
  await expect.poll(() => full.mock.calls.length).toBe(2)
  await expect.poll(() => cards().length).toBe(1)
  expect(rows()).toEqual([refreshed])
})

const renewed = list(
  [
    { ...refreshed, name: 'Renamed' },
    { ...hall, rowRef: 'd' },
  ],
  1
)
for (const [name, result, notice] of [
  ['invoke_action', { kind: 'Renewed' }, 'Check the device before trying again'],
  ['set_property', { kind: 'Unknown' }, 'Delivery uncertain'],
  [
    'set_property',
    { kind: 'Acknowledged', pending: false, check: { kind: 'Renewed' } },
    'Change unconfirmed',
  ],
] as const) {
  it('keeps the panel and ' + notice + ' across a renewed ' + name, async () => {
    const { cards, read, send, fixture } = await mount()
    const action = name === 'invoke_action'
    const service = {
      siid: 2,
      label: 'Light',
      actions: action
        ? [{ kind: 'Playback', label: 'Next', aiid: 1, ticket: 'old', inputs: [] }]
        : [],
      properties: action
        ? []
        : [
            {
              piid: 1,
              hint: 'Power',
              label: 'Power',
              state: { kind: 'Value', value: true },
              control: { ticket: 'old', domain: { kind: 'Toggle' } },
            },
          ],
    }
    read.mockReturnValue({
      session: initial,
      result: {
        Ok: {
          kind: 'Available',
          services: [service],
          truncated: false,
          verifySpec: false,
        },
      },
    })
    send.mockImplementation(() => {
      read.mockReturnValue({ session: renewed.session, result: { Ok: { kind: 'NoSpec' } } })
      return { ...renewed, result: { Ok: result } }
    })
    const card = cards()[0]
    card.querySelector<HTMLButtonElement>('.device-opener')!.click()
    await fixture.whenStable()
    const selector = action ? 'app-device-actions button' : '[role=switch]'
    card.querySelector<HTMLButtonElement>('dialog ' + selector)!.click()
    await expect.poll(() => card.querySelector(selector)).toBeNull()
    expect(send).toHaveBeenCalledExactlyOnceWith(name, expect.anything())
    expect(card.querySelector('dialog[open]')?.textContent).toContain(notice)
  })
}

it('keeps Device info open without a revealed token after a sibling renews the inventory', async () => {
  const { cards, read, info, reveal, click, fixture } = await mount()
  reveal.mockReturnValueOnce('synthetic')
  await info()
  await click('Reveal')
  const dialog = cards()[0].querySelector('dialog')!
  expect(dialog.textContent).toContain('Hide')
  read.mockReturnValueOnce({ ...renewed, result: { Ok: { kind: 'Renewed' } } })
  await TestBed.inject(MiService).getReadings(hall as Device, false)
  await fixture.whenStable()
  await expect.poll(() => dialog.textContent).toContain('Renamed')
  expect(dialog.textContent).not.toContain('Hide')
  expect(dialog.open).toBe(true)
  expect(dialog.textContent).toContain('Reveal')
  await click('Reveal')
  expect(reveal).toHaveBeenLastCalledWith(expect.objectContaining({ tokenRef: refreshed.tokenRef }))
})

it.each([false, true])(
  'retains a list error until full verification, renewal=%s',
  async (renewal) => {
    const { full, one, refresh, page, cards, fixture } = await mount()
    const alert = () => page.querySelector('main > [role=alert]')?.textContent
    const reload = () =>
      page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!.click()
    const age = () => queries.getQueryState(['devices', 1])?.dataUpdatedAt
    const original = age()
    full.mockRejectedValueOnce({ kind: 'RequestFailed' })
    reload()
    await expect.poll(alert).toContain('Unable to load devices')
    one.mockResolvedValueOnce(
      list([{ ...desk, name: 'Updated', rowRef: 'target', tokenRef: 'target' }, hall], 0, 2)
    )
    refresh(0)
    await expect.poll(() => cards()[0].textContent).toContain('Updated')
    await fixture.whenStable()
    expect(age()).toBe(original)
    expect(alert()).toContain('Unable to load devices')
    if (renewal) {
      one.mockResolvedValueOnce(renewed)
      refresh(1)
    } else {
      full.mockResolvedValueOnce(list([{ ...desk, name: 'Renamed', rowRef: 'e' }, hall], 0, 3))
      reload()
    }
    await expect.poll(() => cards()[0].textContent).toContain('Renamed')
    await expect.poll(alert).toBeUndefined()
    expect(age()).toBeGreaterThan(original!)
  }
)

async function draft(lanOnly = false) {
  const mounted = await mount(lanOnly, lanOnly)
  const { info, click, page } = mounted
  await info()
  await click('Send raw command')
  const dialog = page.querySelector<HTMLDialogElement>('app-execute-command-dialog dialog')!
  const method = dialog.querySelector('input')!
  const params = dialog.querySelector('textarea')!
  method.value = 'get_prop'
  params.value = '["power"]'
  for (const input of [method, params]) input.dispatchEvent(new Event('input'))
  return { ...mounted, dialog, method, params }
}

it('returns one level at a time, clearing the raw form and token reveal', async () => {
  const { page, fixture, cards, click, raw, reveal } = await mount()
  const card = cards()[0]
  card.querySelector<HTMLButtonElement>('.device-opener')!.click()
  await fixture.whenStable()
  const sheet = () => card.querySelector<HTMLElement>('.modal-box')!
  sheet().scrollTop = 57
  await click('Device info')
  reveal.mockResolvedValueOnce('synthetic-reveal')
  await click('Reveal')
  expect(card.innerHTML).toContain('synthetic-reveal')
  sheet().scrollTop = 81
  await click('Send raw command')
  const dialog = page.querySelector<HTMLDialogElement>('app-execute-command-dialog dialog[open]')!
  const method = dialog.querySelector('input')!
  method.value = 'example'
  method.dispatchEvent(new Event('input'))
  expect(page.innerHTML).not.toContain('synthetic-reveal')
  expect(dialog.querySelectorAll('[title=Back]')).toHaveLength(1)
  await click('Back')
  expect(method.value).toBe('')
  expect(page.querySelectorAll('dialog[open]')).toHaveLength(1)
  expect(page.innerHTML).not.toContain('synthetic-reveal')
  expect(sheet().scrollTop).toBe(81)
  expect(document.activeElement?.textContent).toContain('Send raw command')
  await click('Back')
  expect(sheet().scrollTop).toBe(57)
  expect(document.activeElement?.textContent).toContain('Device info')
  expect(reveal).toHaveBeenCalledOnce()
  expect(raw).not.toHaveBeenCalled()
})

it('returns to info during a command and keeps the same device locked until settlement', async () => {
  const { dialog, method, fixture, raw, one, page, click } = await draft()
  let finish!: (value: unknown) => void
  raw.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
  method.form!.requestSubmit()
  await fixture.whenStable()
  const back = dialog.querySelector<HTMLButtonElement>('[title=Back]')!
  expect(back.disabled).toBe(false)
  back.click()
  await fixture.whenStable()
  expect(dialog.open).toBe(false)
  expect(document.activeElement?.textContent).toContain('Send raw command')
  expect(page.querySelector('app-device-details')).not.toBeNull()
  await click('Send raw command')
  expect(dialog.textContent).toContain('Sending…')
  expect(method.readOnly).toBe(true)
  method.value = 'next'
  method.dispatchEvent(new Event('input'))
  method.form!.requestSubmit()
  finish({ session: initial, result: { Ok: 'synthetic-result' } })
  await fixture.whenStable()
  expect(method.value).toBe('next')
  expect(dialog.querySelectorAll('textarea')[1].value).toBe('')
  expect(raw).toHaveBeenCalledOnce()
  expect(one).not.toHaveBeenCalled()
})

it.each([true, false])(
  'allows repeat sends after success=%s and identical errors',
  async (success) => {
    const { dialog, method, params, fixture, raw, one } = await draft()
    const result = dialog.querySelectorAll('textarea')[1]
    one.mockResolvedValueOnce(list([refreshed, hall], 0, 2))
    if (success) raw.mockResolvedValueOnce({ session: initial, result: { Ok: ['1'] } })
    raw.mockRejectedValue({ kind: 'RequestFailed' })
    for (let i = 1; i <= 3; i++) {
      method.form!.requestSubmit()
      method.form!.requestSubmit()
      await fixture.whenStable()
      expect(raw).toHaveBeenCalledTimes(i)
      expect([method.value, params.value]).toEqual(['get_prop', '["power"]'])
      if (i === 1 && success) expect(result.value).toBe('["1"]')
      else expect(result.value).toContain('Request failed')
    }
    expect(result.value).toContain('Check the device')
    expect(one).not.toHaveBeenCalled()
    dialog.querySelector<HTMLButtonElement>('.sheet-actions [type=button]')!.click()
    await fixture.whenStable()
    expect(dialog.open).toBe(true)
    expect([method.value, params.value, result.value]).toEqual(['', '', ''])
    expect(raw).toHaveBeenCalledTimes(3)
  }
)

it.each([
  [-5001, false, 'Xiaomi returned error -5001.'],
  [-9999, false, 'Xiaomi returned error -9999.'],
  [-32601, true, 'Xiaomi rejected the command (error -32601).'],
  ['-32601', true, 'Delivery unknown'],
] as const)(
  'shows only a validated Xiaomi code (%s) and preserves delivery status',
  async (code, rejected, text) => {
    const { dialog, method, fixture, raw, page } = await draft()
    raw.mockRejectedValueOnce({ kind: 'RawCloudError', code, rejected, message: 'private' })
    method.form!.requestSubmit()
    await fixture.whenStable()
    const result = dialog.querySelectorAll('textarea')[1].value
    expect(result).toContain(text)
    expect(result).not.toContain('private')
    dialog.close()
    await fixture.whenStable()
    const uncertain = !rejected || typeof code !== 'number'
    expect(result.includes('Check the device')).toBe(uncertain)
    expect(page.querySelector('article')?.textContent?.includes('Command unconfirmed')).toBe(
      uncertain
    )
    expect(raw).toHaveBeenCalledOnce()
  }
)

it('keeps an uncertain reply after dismissal and inventory replacement', async () => {
  const { dialog, method, fixture, raw, full, page } = await draft()
  let reject!: (error: unknown) => void
  raw.mockReturnValueOnce(new Promise((_, fail) => (reject = fail)))
  method.form!.requestSubmit()
  await fixture.whenStable()
  dialog.close()
  reject({ kind: 'RequestFailed' })
  await fixture.whenStable()
  expect(page.querySelector('article')?.textContent).toContain('Command unconfirmed')
  full.mockResolvedValueOnce(list([refreshed, hall], 1, 2))
  await TestBed.inject(MiService).getDevices()
  await fixture.whenStable()
  expect(page.querySelector('article')?.textContent).toContain('Command unconfirmed')
  expect(raw).toHaveBeenCalledOnce()
})

it('resumes the original card after native dismissal before a fast command renders', async () => {
  vi.stubGlobal('IntersectionObserver', undefined)
  try {
    const { dialog, method, fixture, raw, cards, read } = await draft()
    raw.mockResolvedValueOnce({ session: initial, result: { Ok: ['1'] } })
    const count = read.mock.calls.length
    method.form!.requestSubmit()
    dialog.close()
    await fixture.whenStable()
    expect(raw).toHaveBeenCalledOnce()
    expect(dialog.open).toBe(false)
    expect(cards()[0].textContent).not.toContain('Checking')
    expect(read.mock.calls.length).toBe(count + 1)
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each(['never', 'during retry', 'after retry', 'after Back', 'after dismissal'])(
  'permits a deliberate retry after timeout and ignores a late reply (%s)',
  async (late) => {
    const { dialog, method, params, fixture, raw, page, click, info, one } = await draft()
    let first!: (v: unknown) => void
    let second!: (v: unknown) => void
    raw
      .mockReturnValueOnce(new Promise((resolve) => (first = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (second = resolve)))
    const submit = () => method.form!.requestSubmit()
    const result = dialog.querySelectorAll('textarea')[1]
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      submit()
      fixture.detectChanges()
      expect(dialog.textContent).toContain('Sending…')
      submit()
      if (late === 'after Back') dialog.querySelector<HTMLButtonElement>('[title=Back]')!.click()
      if (late === 'after dismissal') {
        dialog.dispatchEvent(new Event('pointerdown'))
        dialog.dispatchEvent(new Event('click'))
      }
      fixture.detectChanges()
      await vi.advanceTimersByTimeAsync(35_000)
      fixture.detectChanges()
    } finally {
      vi.useRealTimers()
    }
    await fixture.whenStable()
    if (late === 'after dismissal') await info()
    if (late === 'after Back' || late === 'after dismissal') {
      const details = page.querySelector('app-device-details')!
      expect(details.textContent).not.toContain('Checking')
      await click('Send raw command')
      expect(method.value).toBe('')
      method.value = 'get_prop'
      method.dispatchEvent(new Event('input'))
      await fixture.whenStable()
    } else {
      expect([method.value, params.value]).toEqual(['get_prop', '["power"]'])
    }
    expect(dialog.textContent).toContain('Sending again may repeat')
    expect(page.querySelector('article')?.textContent).toContain('Command unconfirmed')
    expect(page.querySelector('app-device [aria-busy=true]')).toBeNull()
    expect(raw).toHaveBeenCalledOnce()
    expect(one).not.toHaveBeenCalled()
    const send = dialog.querySelector<HTMLButtonElement>('[type=submit]')!
    expect(send.getAttribute('aria-disabled')).toBe('false')
    send.click()
    await fixture.whenStable()
    expect(raw).toHaveBeenCalledTimes(2)
    if (late === 'during retry') first({ session: initial, result: { Ok: 'old' } })
    await fixture.whenStable()
    expect(result.value).toBe('')
    expect(send.getAttribute('aria-busy')).toBe('true')
    submit()
    second({ session: initial, result: { Ok: 'next' } })
    await fixture.whenStable()
    expect(result.value).toBe('"next"')
    if (late !== 'during retry' && late !== 'never')
      first({ session: initial, result: { Ok: 'old' } })
    await fixture.whenStable()
    expect(result.value).toBe('"next"')
    expect(raw).toHaveBeenCalledTimes(2)
    expect(one).not.toHaveBeenCalled()
  }
)

it('does not return to a removed device before the next render', async () => {
  const { fixture, dialog, page, raw } = await draft()
  const back = dialog.querySelector<HTMLButtonElement>('[title=Back]')!
  queries.setQueryData(['devices', 1], [hall])
  back.click()
  await fixture.whenStable()
  await expect.poll(() => dialog.open).toBe(false)
  expect(page.querySelector('dialog[open]')).toBeNull()
  expect(raw).not.toHaveBeenCalled()
})

it('keeps raw text for review after a list refresh without granting a send', async () => {
  const { dialog, method, params, full, raw, page, fixture, click, one } = await draft()
  full.mockResolvedValueOnce(list([refreshed, { ...hall, rowRef: 'd' }], 0, 2))
  page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!.click()
  await expect.poll(() => queries.getQueryData<Device[]>(['devices', 1])?.[0].rowRef).toBe('c')
  await fixture.whenStable()
  expect(dialog.open).toBe(true)
  expect([method.value, params.value]).toEqual(['get_prop', '["power"]'])
  expect(dialog.querySelector('[role=status]')?.textContent).toContain('Reset')
  expect(dialog.querySelector('[type=submit]')?.getAttribute('aria-disabled')).toBe('true')
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(raw).not.toHaveBeenCalled()
  await click('Reset')
  expect(dialog.open).toBe(true)
  expect([method.value, params.value]).toEqual(['', ''])
  method.value = 'get_status'
  method.dispatchEvent(new Event('input'))
  raw.mockResolvedValueOnce({ session: initial, result: { Ok: [] } })
  one.mockResolvedValueOnce(list([{ ...desk, rowRef: 'e' }, hall], 0, 3))
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(raw).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      raw: expect.objectContaining({ rowRef: 'c', revision: 0 }),
      method: 'get_status',
    })
  )
})

it.each([
  ['removed', [hall]],
  ['ambiguous', [refreshed, { ...refreshed, rowRef: 'd' }]],
  ['offline', [{ ...refreshed, isOnline: false }]],
  ['model', [{ ...refreshed, model: 'different' }]],
  ['specification', [{ ...refreshed, spec_type: 'changed' }]],
  ['owner', [{ ...refreshed, uid: 7 }]],
  ['hardware', [{ ...refreshed, mac: '02:00:00:00:00:01' }]],
  ['group', [{ ...refreshed, pid: '17' }]],
  ['parent', [{ ...refreshed, parent_id: 'other' }]],
] as const)('discards a raw draft when the target changes (%s)', async (_, rows) => {
  const { dialog, method, params, full, raw } = await draft()
  full.mockResolvedValueOnce(list([...rows], 0, 2))
  await TestBed.inject(MiService).getDevices()
  await expect.poll(() => dialog.open).toBe(false)
  expect([method.value, params.value]).toEqual(['', ''])
  method.form!.requestSubmit()
  expect(raw).not.toHaveBeenCalled()
})

it.each([{ account: 'new' }, { profile: 'other' }, { country: 'us' }])(
  'retires a raw draft on a session scope change %o',
  async (change) => {
    const { dialog, method, params, raw } = await draft()
    TestBed.inject(AuthService).session.set({ ...initial, ...change })
    method.form!.requestSubmit()
    await expect.poll(() => dialog.open).toBe(false)
    expect([method.value, params.value]).toEqual(['', ''])
    expect(raw).not.toHaveBeenCalled()
  }
)

it('leaves no raw draft in a new sign-in', async () => {
  const { dialog, method, raw, fixture, page } = await draft()
  TestBed.inject(AuthService).session.set(null)
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(dialog.isConnected).toBe(false)
  expect(page.querySelector('app-execute-command-dialog')).toBeNull()
  expect(raw).not.toHaveBeenCalled()
})

it('keeps the interruption result and never repeats a raw command after renewal', async () => {
  const { dialog, method, raw, fixture, one } = await draft()
  raw.mockResolvedValueOnce({
    ...list([refreshed, { ...hall, rowRef: 'd' }], 1),
    session: { ...initial, account: 'rotated', revision: 1 },
    result: { Err: { kind: 'CommandInterrupted' } },
  })
  method.form!.requestSubmit()
  const result = dialog.querySelectorAll('textarea')[1]
  await expect.poll(() => result.value).toContain('Check the device before trying again')
  expect(dialog.open).toBe(true)
  expect(dialog.querySelector('[title=Back]')).toBeNull()
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(raw).toHaveBeenCalledTimes(1)
  expect(one).not.toHaveBeenCalled()
  dialog.querySelector<HTMLButtonElement>('.sheet-actions [type=button]')!.click()
  await fixture.whenStable()
  expect(method.value).toBe('')
  expect(result.value).toBe('')
  expect(dialog.open).toBe(true)
  expect(dialog.querySelector('[title=Back]')).not.toBeNull()
  method.value = 'get_prop'
  method.dispatchEvent(new Event('input'))
  raw.mockResolvedValueOnce({ session: { ...initial, revision: 1 }, result: { Ok: ['1'] } })
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(raw).toHaveBeenLastCalledWith(
    expect.objectContaining({
      raw: expect.objectContaining({ rowRef: 'c', revision: 1 }),
    })
  )
  expect(raw).toHaveBeenCalledTimes(2)
})

it.each(['Back', 'Refresh status', 'Reset then refresh'])(
  'keeps LAN recovery after a lost raw reply and a definite failure (%s)',
  async (recovery) => {
    vi.stubGlobal('IntersectionObserver', undefined)
    try {
      const { dialog, method, fixture, raw, cards, click, read } = await draft(true)
      raw
        .mockRejectedValueOnce({ kind: 'RequestFailed' })
        .mockRejectedValueOnce({ kind: 'RawUnsent' })
      method.form!.requestSubmit()
      await fixture.whenStable()
      expect(dialog.textContent).toContain('Sending again may repeat')
      method.form!.requestSubmit()
      await fixture.whenStable()
      const count = read.mock.calls.length
      if (recovery === 'Back') {
        await click('Back')
        const details = cards()[0].querySelector('app-device-details')!
        expect(details).not.toBeNull()
        expect(details.textContent).toContain('Raw command unavailable on LAN')
        expect(method.value).toBe('')
      } else {
        const status = dialog.querySelector('#command-status')!
        expect(status.textContent).toContain('Refresh status')
        if (recovery === 'Reset then refresh') {
          await click('Reset')
          method.value = 'get_prop'
          method.dispatchEvent(new Event('input'))
        }
        expect(status.textContent).toContain('Sending again may repeat')
        expect(status.textContent).toContain('LAN unavailable')
        method.form!.requestSubmit()
        status.querySelector('button')!.click()
        await fixture.whenStable()
        expect(read).toHaveBeenCalledTimes(count + 1)
        const send = dialog.querySelector<HTMLButtonElement>('[type=submit]')!
        await expect.poll(() => send.getAttribute('aria-disabled')).toBe('false')
      }
      expect(raw).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  }
)

it.each([false, true])(
  'refreshes status once for a card outside the viewport (Reset=%s)',
  async (reset) => {
    let leave!: () => void
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          queueMicrotask(() => this.notify([{ isIntersecting: true }]))
          if (target.textContent.includes('Desk'))
            leave = () => this.notify([{ isIntersecting: false }])
        }
        disconnect() {}
      }
    )
    try {
      const { dialog, method, fixture, raw, click, read } = await draft(true)
      leave()
      raw
        .mockRejectedValueOnce({ kind: 'RequestFailed' })
        .mockRejectedValueOnce({ kind: 'RawUnsent' })
      for (let i = 0; i < 2; i++) {
        method.form!.requestSubmit()
        await fixture.whenStable()
      }
      const count = read.mock.calls.length
      if (reset) await click('Reset')
      await click('Refresh status')
      expect(read).toHaveBeenCalledTimes(count + 1)
      expect(read.mock.lastCall![0].target.did).toBe('1')
      const status = dialog.querySelector('#command-status')!
      await expect.poll(() => status.textContent).not.toContain('Refresh status')
      window.dispatchEvent(new Event('focus'))
      dialog
        .querySelector<HTMLButtonElement>(reset ? '[aria-label=Close]' : '[title=Back]')!
        .click()
      await fixture.whenStable()
      expect(raw).toHaveBeenCalledTimes(2)
      if (reset) expect(read).toHaveBeenCalledTimes(count + 1)
    } finally {
      vi.unstubAllGlobals()
    }
  }
)

it.each([true, false])(
  'keeps the verified route through a delayed status read (LAN only=%s)',
  async (only) => {
    vi.stubGlobal('IntersectionObserver', undefined)
    try {
      const { page, cards, click, fixture, read, raw, one } = await mount(true, only)
      const first = cards()[0]
      first.querySelector<HTMLButtonElement>('.device-opener')!.click()
      await fixture.whenStable()
      let finish!: (v: unknown) => void
      read.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      first.querySelector<HTMLButtonElement>('[aria-label="Refresh status"]')!.click()
      await fixture.whenStable()
      const count = read.mock.calls.length
      await click('Device info')
      expect(first.textContent).toContain('Via LAN')
      await click('Send raw command')
      const dialog = page.querySelector<HTMLDialogElement>(
        'app-execute-command-dialog dialog[open]'
      )!
      expect(dialog.querySelector('strong')!.textContent).toBe('LAN')
      const method = dialog.querySelector('input')!
      method.value = 'example'
      method.dispatchEvent(new Event('input'))
      raw.mockResolvedValueOnce({ session: initial, result: { Ok: [1] } })
      method.form!.requestSubmit()
      await fixture.whenStable()
      finish({ session: initial, result: { Ok: { kind: 'NoSpec' } } })
      await fixture.whenStable()
      expect(dialog.querySelectorAll('textarea')[1].value).toBe('[1]')
      expect(first.textContent).not.toContain('Checking')
      expect(dialog.textContent).not.toContain('Updating device')
      expect(read).toHaveBeenCalledTimes(count)
      raw.mockRejectedValueOnce({ kind: 'RawUnsent' })
      method.form!.requestSubmit()
      await fixture.whenStable()
      expect(raw.mock.calls.map(([args]) => args.route)).toEqual(
        Array(2).fill(only ? 'LanOnly' : 'AutoLan')
      )
      expect(dialog.querySelectorAll('textarea')[1].value).toContain('not sent')
      expect(dialog.querySelector('strong')!.textContent).toBe(only ? 'LAN' : 'Xiaomi Cloud')
      expect(dialog.textContent).toContain('· 2 · LAN')
      expect(one).not.toHaveBeenCalled()
      if (only) {
        expect(dialog.textContent).toContain('Refresh status')
        method.form!.requestSubmit()
        expect(raw).toHaveBeenCalledTimes(2)
        const refresh = dialog.querySelector<HTMLButtonElement>('#command-status button')!
        refresh.click()
        await fixture.whenStable()
        expect(read).toHaveBeenCalledTimes(count + 1)
        expect(raw).toHaveBeenCalledTimes(2)
        expect(method.value).toBe('example')
        const send = dialog.querySelector<HTMLButtonElement>('[type=submit]')!
        await expect.poll(() => send.getAttribute('aria-disabled')).toBe('false')
        raw.mockResolvedValueOnce({ session: initial, result: { Ok: 2 } })
        method.form!.requestSubmit()
        await fixture.whenStable()
        await expect.poll(() => raw.mock.calls.length).toBe(3)
        expect(raw.mock.lastCall![0]).toMatchObject({ route: 'LanOnly', method: 'example' })
        expect(one).not.toHaveBeenCalled()
      }
      if (!only) {
        raw.mockResolvedValueOnce({ session: initial, result: { Ok: 2 } })
        method.form!.requestSubmit()
        await fixture.whenStable()
        expect(raw.mock.lastCall![0].route).toBe('Cloud')
      }
      TestBed.inject(AuthService).lanOnly.set(!only)
      method.form!.requestSubmit()
      await fixture.whenStable()
      expect(dialog.open).toBe(false)
      expect(raw).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
    }
  }
)

it('stops one wait, allows a different payload immediately and ignores the late reply', async () => {
  const { dialog, method, params, fixture, raw, stop, click } = await draft()
  let finish!: (v: unknown) => void
  raw
    .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    .mockResolvedValueOnce({ session: initial, result: { Ok: 'new' } })
  method.form!.requestSubmit()
  method.form!.requestSubmit()
  await fixture.whenStable()
  await click('Stop waiting')
  expect(stop).toHaveBeenCalledExactlyOnceWith({
    sessionId: initial.id,
    commandId: raw.mock.calls[0][0].commandId,
  })
  expect([method.value, params.value, method.readOnly]).toEqual(['get_prop', '["power"]', false])
  expect(dialog.textContent).toContain('Sending again may repeat')
  expect(raw).toHaveBeenCalledTimes(1)
  method.value = 'next'
  method.dispatchEvent(new Event('input'))
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(raw).toHaveBeenCalledTimes(2)
  expect(raw.mock.calls[1][0].commandId).not.toBe(raw.mock.calls[0][0].commandId)
  expect(raw.mock.calls[1][0]).toMatchObject({ method: 'next', route: 'Cloud' })
  finish({ ...list([refreshed, hall], 1, 2), result: { Ok: 'late' } })
  await fixture.whenStable()
  expect(dialog.querySelectorAll('textarea')[1].value).toBe('"new"')
  expect(TestBed.inject(AuthService).session()?.revision).toBe(0)
})
