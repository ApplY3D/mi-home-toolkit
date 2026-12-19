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
