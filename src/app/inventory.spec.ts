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

async function mount() {
  TestBed.configureTestingModule({
    providers: [provideRouter(routes), provideTanStackQuery(queries), MiService],
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<svg></svg>'))
  TestBed.inject(AuthService).session.set(initial)
  const full = vi.fn().mockResolvedValue(list([desk, hall]))
  const one = vi.fn()
  const raw = vi.fn()
  const send = vi.fn()
  const read = vi.fn().mockReturnValue({ session: initial, result: { Ok: { kind: 'NoSpec' } } })
  const reveal = vi.fn()
  mockIPC((name, args) => {
    if (name === 'get_devices') return full()
    if (name === 'get_device') return one()
    if (name === 'get_readings') return read(args)
    if (name === 'set_property' || name === 'invoke_action') return send(name, args)
    if (name === 'reveal_token') return reveal(args)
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
  return { page, cards, read, send, full, one, raw, reveal, click, info, refresh, fixture }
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
  await expect.poll(() => dialog.open).toBe(false)
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(method.value).toBe('')
  expect(raw).not.toHaveBeenCalled()
  expect(cards().length).toBe(1)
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

async function draft() {
  const mounted = await mount()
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

it('keeps raw text for review after a list refresh without granting a send', async () => {
  const { dialog, method, params, full, raw, page, fixture, info, click, one } = await draft()
  full.mockResolvedValueOnce(list([refreshed, { ...hall, rowRef: 'd' }], 0, 2))
  page.querySelector<HTMLButtonElement>('[aria-label="Refresh devices"]')!.click()
  await expect.poll(() => queries.getQueryData<Device[]>(['devices', 1])?.[0].rowRef).toBe('c')
  await fixture.whenStable()
  expect(dialog.open).toBe(true)
  expect([method.value, params.value]).toEqual(['get_prop', '["power"]'])
  expect(dialog.querySelector('[role=status]')?.textContent).toContain('Reopen')
  expect(dialog.querySelector('[type=submit]')?.getAttribute('aria-disabled')).toBe('true')
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(raw).not.toHaveBeenCalled()
  dialog.close()
  await fixture.whenStable()
  await info()
  await click('Send raw command')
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
    result: { Err: { kind: 'CommandInterrupted' } },
  })
  method.form!.requestSubmit()
  const result = dialog.querySelectorAll('textarea')[1]
  await expect.poll(() => result.value).toContain('Check the device before trying again')
  expect(dialog.open).toBe(true)
  method.form!.requestSubmit()
  await fixture.whenStable()
  expect(raw).toHaveBeenCalledTimes(1)
  expect(one).not.toHaveBeenCalled()
})
