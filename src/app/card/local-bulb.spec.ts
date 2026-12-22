import { signal } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthService } from '../auth.service'
import { MiService } from '../mi.service'
import { platform } from '../platform/platform'
import type { Device, LightReading, Readings, WriteResult } from '../types'
import { DeviceComponent } from './device.component'
import type { Field, Layout } from './device-view'
import { Layouts, type Scope } from './layouts'
import { ReadQueue } from './read-queue'
import { YeelightCards } from './yeelight-cards'

const bulb = {
  did: '1',
  model: 'yeelink.light.color5',
  name: 'Desk lamp',
  isOnline: true,
  lanControl: true,
  localControl: true,
  spec_type: 'urn:test:color5:1',
} as Device
type Name = 'Power' | 'Brightness' | 'Temperature' | 'Rgb'
type State = Record<Name, number | boolean> & { white: boolean }

// The native side of one bulb. Each read issues tickets for one route only,
// and either route refuses the other's tickets.
class House {
  state: State = { Power: true, Brightness: 64, Temperature: 4000, Rgb: 0xff8000, white: false }
  home = true
  wan = true
  lanSetting = true
  fail?: 'Unsent' | 'Unknown'
  sent: string[] = []
  reads: string[] = []
  // Runs once, while a change is on its way or right after it failed.
  during?: () => void
  private serial = 0
  private tickets = new Map<string, Name>()

  private ticket(route: string, name: Name) {
    const ticket = route + '-' + ++this.serial
    this.tickets.set(ticket, name)
    return ticket
  }

  local(): Extract<Readings, { kind: 'Available' }> {
    this.tickets.clear()
    const { white, ...state } = this.state
    const row = (field: Name, domain: object): LightReading =>
      ({
        field,
        state: { kind: 'Value', value: state[field], choice: null },
        ...((field === 'Power' || state.Power) && {
          control: { ticket: this.ticket('local', field), domain },
        }),
        ...((field === 'Rgb' ? white : field === 'Temperature' && !white) && { inactive: true }),
      }) as LightReading
    return {
      kind: 'Available',
      truncated: false,
      verifySpec: false,
      local: 'Active',
      services: [],
      lights: [
        row('Power', { kind: 'Toggle' }),
        row('Brightness', { kind: 'Range', min: 1, max: 100, step: 1 }),
        row('Temperature', { kind: 'Range', min: 1700, max: 6500, step: 1 }),
        row('Rgb', { kind: 'Rgb' }),
      ],
    }
  }

  private cloud(): Readings {
    this.tickets.clear()
    const row = (piid: number, hint: Name, domain: object) => ({
      piid,
      hint,
      label: hint,
      unit: hint === 'Brightness' ? 'percentage' : null,
      state: { kind: 'Value', value: this.state[hint], choice: null },
      control: { ticket: this.ticket('cloud', hint), domain },
    })
    return {
      kind: 'Available',
      truncated: false,
      verifySpec: false,
      local: 'Standby',
      services: [
        {
          siid: 2,
          label: 'Light',
          properties: [
            row(1, 'Power', { kind: 'Toggle' }),
            row(2, 'Brightness', { kind: 'Range', min: 1, max: 100, step: 1 }),
            row(3, 'Temperature', { kind: 'Range', min: 1700, max: 6500, step: 1 }),
          ],
        },
      ],
      lights: [
        {
          field: 'Rgb',
          state: { kind: 'Value', value: this.state.Rgb, choice: null },
          control: { ticket: this.ticket('cloud', 'Rgb'), domain: { kind: 'Rgb' } },
        },
      ],
    } as Readings
  }

  lanOnly = signal(false)
  getReadings = vi.fn(async () => {
    const local = this.home
    this.reads.push(local ? 'home' : 'cloud')
    if (local) return this.local()
    if (this.lanOnly()) {
      return { kind: 'LanOnly', local: 'Standby' } as Readings
    }
    if (!this.wan) throw Error('offline')
    return this.cloud()
  })

  private async write(route: string, name: Name, ticket: string, value: number | boolean) {
    const during = this.during
    this.during = undefined
    if (!ticket.startsWith(route) || this.tickets.get(ticket) !== name)
      return { kind: 'Stale' } as WriteResult
    this.tickets.clear()
    if (route === 'local' && (this.fail === 'Unsent' || !this.home)) {
      during?.()
      return { kind: 'Unsent' } as WriteResult
    }
    this.sent.push(route + ' ' + name + ' ' + value)
    this.set({ [name]: value })
    if (name === 'Rgb') this.state.white = false
    if (name === 'Temperature') this.state.white = true
    during?.()
    await Promise.resolve()
    if (this.fail) return { kind: this.fail } as WriteResult
    const state = { kind: 'Value', value, choice: null }
    return {
      kind: 'Acknowledged',
      pending: false,
      check: { kind: 'Matched', state },
      ...(route === 'local' && { view: this.local() }),
    } as WriteResult
  }

  setLight = vi.fn((_: Device, name: Name, ticket: string, value: number | boolean) =>
    this.write(ticket.split('-')[0], name, ticket, value)
  )
  setProperty = vi.fn(
    (_: Device, siid: number, piid: number, ticket: string, value: number | boolean) => {
      expect(siid).toBe(2)
      return this.write(
        'cloud',
        (['Power', 'Brightness', 'Temperature'] as const)[piid - 1],
        ticket,
        value
      )
    }
  )
  readLanControl = vi.fn(async () => {
    if (!this.wan) throw Error('offline')
    return { kind: 'Available', enabled: this.lanSetting, ticket: 'lan' }
  })
  set(state: Partial<State>) {
    this.state = { ...this.state, ...state }
  }
}

describe('a bulb that answers at home', () => {
  const session = signal<{
    id: number
    revision: number
    country: string
    profile: string | null
  } | null>(null)
  const scope: Scope = {
    profile: 'p',
    country: 'de',
    did: bulb.did,
    model: bulb.model,
    spec: bulb.spec_type,
    group: false,
  }
  const visible = new Map<Element, (on: boolean) => void>()
  let house: House
  let changed: () => void
  const unwatch = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          visible.set(target, (on) => this.callback([{ isIntersecting: on }]))
        }
        disconnect() {}
      }
    )
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<svg></svg>'))
    localStorage.clear()
    session.set({ id: 1, revision: 0, country: 'de', profile: 'p' })
    house = new House()
    unwatch.mockClear()
    TestBed.configureTestingModule({
      providers: [
        ReadQueue,
        {
          provide: MiService,
          useFactory: () =>
            Object.assign(house, {
              sessionId: 1,
              auth: { session, commandWarning: () => signal(false), lanOnly: house.lanOnly },
              getDevice: vi.fn(async () => {
                if (!house.wan) throw Error('offline')
                return { ...bulb }
              }),
              watch: (_: Device, listener: () => void) => {
                changed = listener
                return unwatch
              },
            }),
        },
      ],
    })
    TestBed.inject(Layouts).keep(['p'])
  })
  afterEach(() => {
    TestBed.resetTestingModule()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    visible.clear()
  })

  async function render(device = bulb) {
    const fixture = TestBed.createComponent(DeviceComponent)
    const host: HTMLElement = fixture.nativeElement
    const advance = async (ms = 0) => {
      await vi.advanceTimersByTimeAsync(ms)
      fixture.detectChanges()
      await vi.advanceTimersByTimeAsync(0)
      fixture.detectChanges()
    }
    fixture.componentRef.setInput('device', device)
    fixture.detectChanges()
    visible.get(host)!(true)
    await advance()
    const card = () => fixture.componentInstance.controls()!
    const field = (hint: string): Field =>
      card()
        .view()!
        .sections.flatMap((s) => s.fields)
        .find((f) => f.hint === hint)!
    const button = (label: string) =>
      [...host.querySelectorAll('button')].find((b) => b.textContent.includes(label))
    const open = async () => {
      host.querySelector<HTMLElement>('article [aria-haspopup]')!.click()
      await advance()
    }
    return {
      fixture,
      host,
      advance,
      card,
      field,
      button,
      open,
      write: (hint: string, value: number | boolean) => card().write(field(hint), value),
      shown: () =>
        card()
          .onCard()
          .map(({ field, full }) => [field.key, !!full]),
      show: (on: boolean) => visible.get(host)!(on),
      edit: async () => {
        await open()
        button('Edit card')!.click()
        await advance()
      },
    }
  }
  const stored = () => TestBed.inject(Layouts).get(scope)

  it('changes every setting at home in LAN only, without the cloud', async () => {
    house.wan = false
    house.lanOnly.set(true)
    const { write, advance, card, field } = await render()
    expect(card().view()!.summary).toBe('On')
    write('Brightness', 20)
    await advance()
    write('Temperature', 2700)
    await advance()
    expect(field('Rgb').idle).toBe(true)
    // The light stores this color, so choosing it again switches to it.
    write('Rgb', 0xff8000)
    await advance()
    expect(field('Rgb').idle).toBe(false)
    write('Power', false)
    await advance()
    expect(house.sent).toEqual([
      'local Brightness 20',
      'local Temperature 2700',
      'local Rgb 16744448',
      'local Power false',
    ])
    expect(card().view()!.summary).toBe('Off')
    expect(card().message()).toBe('')
    expect(card().busy()).toBe(false)
    // No confirmation reads and no check of the setting this answer proves.
    await advance(20_000)
    expect(house.reads).toEqual(['home'])
    expect(house.readLanControl).not.toHaveBeenCalled()
  })

  it('offers Kelvin presets only in the expanded panel and can restore a stored white', async () => {
    const { host, open, advance, card } = await render()
    const presets = () => [
      ...host.querySelectorAll<HTMLButtonElement>('[aria-label$="presets"] button'),
    ]
    expect(presets()).toHaveLength(0)
    await open()
    expect(presets().map((button) => button.textContent.trim())).toEqual([
      '2700 K',
      '4000 K',
      '5000 K',
      '6500 K',
    ])
    presets()[1].click()
    await advance()
    expect(house.state.white).toBe(true)
    presets()[1].click()
    await advance()
    expect(house.sent).toEqual(['local Temperature 4000'])
    card().refreshingDevice.set(true)
    await advance()
    expect(presets()[0].getAttribute('aria-disabled')).toBe('true')
    presets()[0].click()
    await advance()
    expect(house.sent).toHaveLength(1)
  })

  it('offers no presets while the light is off', async () => {
    house.set({ Power: false })
    const { host, open } = await render()
    await open()
    expect(host.querySelector('[aria-label$="presets"]')).toBeNull()
  })

  it('recalls an exact custom color and white temperature from the bulb', async () => {
    const rgb = 0xc659a0
    house.set({ Rgb: rgb, Temperature: 2743, white: true })
    const { open, button, advance, card } = await render()
    expect(button('Use previous color')).toBeUndefined()
    await open()
    const action = button('Use previous color')!
    expect(action.type).toBe('button')
    action.focus()
    action.click()
    action.click()
    await advance()
    expect(card().local()).toBe('Active')
    expect(house.sent).toEqual(['local Rgb ' + rgb])
    const white = button('Use white')!
    expect(white).toBe(action)
    expect(white.textContent).toContain('2743 K')
    expect(document.activeElement).toBe(white)
    white.click()
    await advance()
    expect(house.sent).toEqual(['local Rgb ' + rgb, 'local Temperature 2743'])
    expect(button('Use previous color')).toBe(action)
  })

  it.each(['warmth', 'color', 'different'])(
    'loses the local route during a %s preset',
    async (kind) => {
      if (kind === 'color') house.set({ Rgb: 0xffac44, white: true })
      const { open, button, host, advance, card } = await render()
      await open()
      house.home = false
      if (kind === 'color') host.querySelector<HTMLElement>('dialog [aria-label*="Amber"]')!.click()
      else button(kind === 'warmth' ? '4000 K' : '5000 K')!.click()
      await advance(5000)
      expect(house.setLight).toHaveBeenCalledTimes(1)
      expect(house.sent).toEqual(kind === 'different' ? ['cloud Temperature 5000'] : [])
      if (kind !== 'different') expect(card().message()).toContain('Nothing sent')
    }
  )

  it.each([
    ['Temperature', 2700, 'Rgb', 0xffac44, ['cloud Rgb 16755780']],
    ['Brightness', 50, 'Power', false, ['cloud Power false']],
    ['Temperature', 4000, 'Power', false, ['cloud Power false']],
    ['Brightness', 50, 'Temperature', 5000, ['cloud Brightness 50', 'cloud Temperature 5000']],
  ] as const)(
    'rechecks %s %s followed by %s during a failed local send',
    async (key, first, next, last, sent) => {
      const { write, advance } = await render()
      house.home = false
      house.during = () => write(next, last)
      write(key, first)
      await advance(20_000)
      expect(house.sent).toEqual(sent)
    }
  )

  it.each([true, false])('keeps a queued stored preset local, home=%s', async (home) => {
    const { write, advance, card } = await render()
    house.home = home
    house.during = () => write('Temperature', 4000)
    write('Rgb', 0xffac44)
    await advance(5000)
    expect(house.sent).toEqual(home ? ['local Rgb 16755780', 'local Temperature 4000'] : [])
    if (!home) expect(card().message()).toContain('Last change not sent')
  })

  it('waits for the fresh mode after a lagging readback before restoring white', async () => {
    house.set({ white: true })
    const { write, advance, card } = await render()
    const lag = structuredClone(card().readings() as Extract<Readings, { kind: 'Available' }>)
    const send = house.setLight.getMockImplementation()!
    house.setLight.mockImplementationOnce(async (...args) => {
      // The first status response still shows white.
      const result = await send(...args)
      return result.kind === 'Acknowledged'
        ? ({
            ...result,
            check: { kind: 'Different', state: lag.lights![3].state },
            view: lag,
          } as WriteResult)
        : result
    })
    house.during = () => write('Temperature', 4000)
    write('Rgb', 0xffac44)
    await advance(5000)
    expect(house.sent).toEqual(['local Rgb 16755780', 'local Temperature 4000'])
  })

  it('checks a lagging report after uncertain delivery exactly once more', async () => {
    const { write, advance, field, card } = await render()
    const lag = structuredClone(card().readings()!)
    house.getReadings.mockResolvedValueOnce(lag)
    house.fail = 'Unknown'
    write('Brightness', 35)
    await advance(2000)
    expect(field('Brightness').row.state).toMatchObject({ value: 35 })
    await advance(30_000)
    expect(house.getReadings).toHaveBeenCalledTimes(3)
    expect(house.setLight).toHaveBeenCalledOnce()
    expect(card().message()).toContain('Delivery uncertain')
  })

  it('does not send a later Off after uncertain delivery', async () => {
    const { write, advance, card } = await render()
    house.fail = 'Unknown'
    house.during = () => write('Power', false)
    write('Brightness', 50)
    await advance(20_000)
    expect(house.sent).toEqual(['local Brightness 50'])
    expect(card().message()).toContain('Delivery uncertain')
    expect(card().message()).toContain('Later changes were not sent')
  })

  it('does not transfer a remembered mode to a different route', async () => {
    const { open, button, advance } = await render()
    await open()
    house.home = false
    button('Use white')!.click()
    await advance(5000)
    expect(house.sent).toEqual([])
    expect(house.setProperty).not.toHaveBeenCalled()
    expect(button('Use white')).toBeUndefined()
  })

  it('drops a queued recall if the refreshed ticket belongs to the cloud', async () => {
    house.readLanControl.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      return { kind: 'Available', enabled: true, ticket: 'lan' }
    })
    const { open, button, advance, card } = await render()
    await open()
    await advance(1500)
    expect(card().checkingLan()).toBe(true)
    button('Use white')!.click()
    expect(card().pending()).toBe(true)
    house.home = false
    house.set({ Temperature: 3000 })
    card().reload()
    await advance(5000)
    expect(house.sent).toEqual([])
    expect(card().message()).toContain('not sent')
    expect(button('Use white')).toBeUndefined()
  })

  it('offers no previous mode when the bulb is off or has no single inactive mode', async () => {
    house.set({ Power: false })
    const { open, button, advance } = await render()
    await open()
    expect(button('Use white')).toBeUndefined()
    house.set({ Power: true })
    const view = house.local()
    for (const row of view.lights!) if (row.field === 'Rgb') row.inactive = true
    house.getReadings.mockResolvedValueOnce(view)
    changed()
    await advance(300)
    expect(button('Use white')).toBeUndefined()
    expect(button('Use previous color')).toBeUndefined()
    button('4000 K')!.click()
    await advance()
    expect(house.setLight).not.toHaveBeenCalled()
    expect(button('4000 K')!.closest('dialog')!.textContent).toContain('Already stored')
    // In a scene, one of the two inactive values may be missing.
    const partial = house.local()
    const rgb = partial.lights!.find((row) => row.field === 'Rgb')!
    rgb.inactive = true
    rgb.state = { kind: 'Unavailable' }
    delete rgb.control
    house.getReadings.mockResolvedValueOnce(partial)
    changed()
    await advance(300)
    expect(button('Use white')).toBeUndefined()
  })

  it.each([
    [true, 0, 4000, 'direct'],
    [true, 300, 4000, 'direct'],
    [true, 300, 5000, 'direct'],
    [true, 300, 4000, 'from 5000'],
    [true, 300, 4000, 'cancel'],
    [true, 5000, 4000, 'direct'],
    [false, 0, 4000, 'direct'],
    [false, 300, 4000, 'direct'],
    [false, 5000, 4000, 'direct'],
  ] as const)('returns to white=%s after %i ms, %i K %s', async (white, delay, kelvin, change) => {
    house.lanOnly.set(true)
    house.set({ white, Rgb: white ? 0xff8000 : 0xffac44 })
    const send = house.setLight.getMockImplementation()!
    house.setLight.mockImplementationOnce(async (...args) => {
      const reply = await send(...args)
      await new Promise((resolve) => setTimeout(resolve, 600))
      return reply
    })
    const { open, button, host, advance, card } = await render()
    await open()
    const color = () => host.querySelector<HTMLElement>('dialog [aria-label*="Amber"]')!.click()
    const warmth = () => button((white ? kelvin : 2700) + ' K')!.click()
    if (white) color()
    else warmth()
    if (delay) await advance(delay)
    if (change === 'from 5000') {
      button('5000 K')!.click()
      await advance(50)
    }
    if (white) warmth()
    else color()
    if (change === 'cancel') {
      await advance(50)
      color()
      await advance(6000)
      expect(house.sent).toEqual(['local Rgb 16755780'])
      expect(card().message()).toBe('')
      return
    }
    await advance(6000)
    expect(house.sent).toEqual(
      white
        ? ['local Rgb 16755780', 'local Temperature ' + kelvin]
        : ['local Temperature 2700', 'local Rgb 16755780']
    )
    expect(house.state.white).toBe(white)
    expect(house.reads).toEqual(['home'])
    expect(card().message()).toBe('')
  })

  it.each([
    'unknown mode',
    'both inactive',
    'changed color',
    'changed warmth',
    'no grant',
    'missing power',
    'incomplete',
    'Unsent on renewal',
    'Unknown on renewal',
    'route',
    'expired',
    'Unknown',
    'Rejected',
    'Renewed',
    'pending',
  ])('never recalls warmth after a color with %s', async (reason) => {
    house.set({ white: true })
    const send = house.setLight.getMockImplementation()!
    house.setLight.mockImplementationOnce(async (...args) => {
      if (reason === 'Unsent on renewal') house.fail = 'Unsent'
      const reply = await send(...args)
      await new Promise((resolve) => setTimeout(resolve, reason === 'expired' ? 16_000 : 600))
      if (reason === 'Unsent on renewal' || reason === 'Unknown on renewal') {
        session.set({ ...session()!, revision: 1 })
        return reason === 'Unsent on renewal' ? reply : { kind: 'Unknown' }
      }
      if (reason === 'Unknown' || reason === 'Rejected' || reason === 'Renewed')
        return { kind: reason }
      if (reply.kind !== 'Acknowledged' || reply.view?.kind !== 'Available')
        throw Error('expected local view')
      if (reason === 'pending') return { ...reply, pending: true }
      if (reason === 'route') {
        house.home = false
        return { ...reply, view: undefined }
      }
      const rows = reply.view.lights!
      const color = rows.find((row) => row.field === 'Rgb')!
      const warmth = rows.find((row) => row.field === 'Temperature')!
      if (reason === 'unknown mode') warmth.inactive = false
      if (reason === 'both inactive') color.inactive = true
      if (reason === 'changed color') color.state = { kind: 'Value', value: 0x123456, choice: null }
      if (reason === 'changed warmth') warmth.state = { kind: 'Value', value: 3500, choice: null }
      if (reason === 'no grant') delete warmth.control
      if (reason === 'missing power') reply.view.lights = rows.filter((r) => r.field !== 'Power')
      if (reason === 'incomplete') reply.view.batchFailed = true
      return reply
    })
    const { open, button, host, advance, card } = await render()
    await open()
    host.querySelector<HTMLElement>('dialog [aria-label*="Amber"]')!.click()
    await advance(300)
    button('4000 K')!.click()
    await advance(20_000)
    expect(house.setLight).toHaveBeenCalledTimes(1)
    expect(house.setProperty).not.toHaveBeenCalled()
    expect(card().message()).toContain('not sent')
    if (reason === 'Unsent on renewal') expect(card().message()).toContain('Nothing sent')
    if (reason === 'Unknown on renewal') expect(card().message()).toContain('Delivery uncertain')
    expect(card().pending()).toBe(false)
  })

  it('does not turn a pending cloud color into a local recall', async () => {
    house.home = false
    house.set({ white: true })
    const { write, advance, card } = await render()
    house.during = () => {
      write('Temperature', 4000)
      house.home = true
    }
    write('Rgb', 0xffac44)
    await advance(5000)
    expect(house.sent).toEqual(['cloud Rgb 16755780'])
    expect(card().message()).toContain('Warmth · Last change not sent')
  })

  it.each([
    ['success', 50, 100, ''],
    ['success', 300, 3500, ''],
    ['pending', 150, 100, 'Pending.'],
    ['Unknown', 100, 100, 'Delivery uncertain'],
    ['Rejected', 100, 100, 'Request rejected'],
    ['Renewed', 100, 100, 'Session renewed'],
    ['revision', 100, 100, 'Change unconfirmed'],
    ['Unsent', 100, 100, 'Nothing sent'],
    ['late Unsent', 100, 100, 'Nothing sent'],
    ['late Unknown', 100, 100, 'Change unconfirmed'],
  ] as const)(
    'keeps dropped warmth across On (%s, %i/%i ms)',
    async (result, gap, delay, notice) => {
      const send = house.setLight.getMockImplementation()!
      house.setLight
        .mockImplementationOnce(async (...args) => {
          const reply = await send(...args)
          await new Promise((resolve) => setTimeout(resolve, 800))
          return reply
        })
        .mockImplementationOnce(async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, delay))
          if (result === 'revision' || result === 'Unsent')
            session.set({ ...session()!, revision: 1 })
          if (result === 'Unsent' || result === 'late Unsent') return { kind: 'Unsent' }
          if (result === 'late Unknown') return { kind: 'Unknown' }
          if (result === 'Rejected' || result === 'Renewed' || result === 'Unknown')
            return { kind: result }
          const reply = await send(...args)
          return result === 'pending' && reply.kind === 'Acknowledged'
            ? { ...reply, pending: true }
            : reply
        })
      const { open, button, host, advance, card, fixture } = await render()
      await open()
      const power = () => host.querySelector<HTMLElement>('dialog [role=switch]')!.click()
      power()
      await advance(gap)
      power()
      await advance(gap)
      button('2700 K')!.click()
      await advance(800 - 2 * gap)
      const dropped = 'Warmth · Last change not sent'
      expect(card().message()).toContain(dropped)
      if (result === 'late Unsent' || result === 'late Unknown') {
        session.set({ ...session()!, revision: 1 })
        fixture.componentRef.setInput('device', { ...bulb, rowRef: 'new' })
        await advance()
        expect(card().message()).toContain('Change unconfirmed')
        expect(card().message()).toContain(dropped)
      }
      if (delay > 3000) {
        await advance(3000)
        expect(card().message()).toContain(dropped)
        await advance(delay - 3000)
      } else await advance(delay)
      expect(house.setLight.mock.calls.map(([, key, , v]) => [key, v])).toEqual([
        ['Power', false],
        ['Power', true],
      ])
      if (notice) expect(card().message()).toContain(notice)
      if (notice === 'Nothing sent') expect(card().message()).not.toContain('unconfirmed')
      else expect(card().message()).not.toContain('Nothing sent')
      expect(card().message()).toContain(dropped)
      await advance(5000)
      expect(host.textContent).toContain(dropped)
      expect(card().message()).not.toMatch(/Pending|Still sending/)
      expect(card().pending()).toBe(false)
      expect(house.setLight).toHaveBeenCalledTimes(2)
      expect(house.setProperty).not.toHaveBeenCalled()
      if (result === 'Unknown') {
        const refresh = host.querySelector<HTMLElement>('[aria-label="Refresh device"]')!
        house.getReadings.mockRejectedValueOnce(Error())
        refresh.click()
        await advance()
        expect(card().message()).toContain(dropped)
        expect(card().message()).toContain(notice)
        refresh.click()
        await advance()
        expect(card().message()).toBe('')
      }
      if (result === 'success') {
        button('2700 K')!.click()
        await advance()
        expect(house.sent.at(-1)).toBe('local Temperature 2700')
        expect(card().message()).toBe('')
      }
    }
  )

  it('switches to a stored color from its preset button', async () => {
    house.set({ Rgb: 0xffac44, white: true })
    const { host, advance, field } = await render()
    expect(host.querySelector('.chosen')).toBeNull()
    host.querySelector<HTMLElement>('article [aria-label*="Amber"]')!.click()
    await advance()
    expect(house.sent).toEqual(['local Rgb 16755780'])
    expect(field('Rgb').idle).toBe(false)
  })

  it('sends only the last of several quick values, each on the newest ticket', async () => {
    const { write, advance, field } = await render()
    for (const value of [10, 20, 30, 40]) write('Brightness', value)
    write('Temperature', 3000)
    await advance()
    expect(house.sent).toEqual([
      'local Brightness 10',
      'local Brightness 40',
      'local Temperature 3000',
    ])
    expect(field('Brightness').row.state).toMatchObject({ value: 40 })
  })

  it('delays both refresh spinners without delaying a change or flashing after a fast reply', async () => {
    const send = house.setLight.getMockImplementation()!
    let delay = 120
    house.setLight.mockImplementation(async (...args) => {
      const result = send(...args)
      await new Promise((resolve) => setTimeout(resolve, delay))
      return result
    })
    const { host, open, write, advance } = await render()
    await open()
    const buttons = host.querySelectorAll(
      '[aria-label="Refresh device"], [aria-label="Refresh status"]'
    )
    expect(buttons).toHaveLength(2)
    function check(busy: boolean, spinning: boolean) {
      for (const button of buttons) {
        expect(button.getAttribute('aria-busy')).toBe(String(busy))
        expect(!!button.querySelector('.loading-spinner')).toBe(spinning)
      }
    }

    write('Brightness', 20)
    await advance()
    expect(house.sent).toEqual(['local Brightness 20'])
    check(true, false)
    await advance(120)
    check(false, false)

    delay = 400
    write('Brightness', 30)
    await advance()
    await advance(299)
    check(true, false)
    await advance(1)
    check(true, true)
    await advance(100)
    check(false, false)
  })

  it('makes one cloud change when the connection fails before anything is sent', async () => {
    const { write, advance, card } = await render()
    house.home = false
    write('Brightness', 50)
    await advance()
    expect(house.sent).toEqual(['cloud Brightness 50'])
    expect(house.setLight).toHaveBeenCalledTimes(1)
    expect(house.setProperty).toHaveBeenCalledTimes(1)
    await advance(20_000)
    expect(house.sent).toHaveLength(1)
    expect(card().message()).toBe('')
    expect(card().pending()).toBe(false)
  })

  it.each([
    { power: null, brightness: 64, sends: 0 },
    { power: false, brightness: 64, sends: 0 },
    { power: true, brightness: 89, sends: 0 },
    { power: true, brightness: 50, sends: 0 },
    { power: true, brightness: 64, sends: 1 },
  ])(
    'checks classic fallback at power $power and brightness $brightness',
    async ({ power, brightness, sends }) => {
      const { write, advance, card } = await render()
      house.home = false
      house.set({ Brightness: brightness, Temperature: 3500, Power: power ?? true })
      const read = house.getReadings.getMockImplementation()!
      house.getReadings.mockImplementationOnce(async () => {
        const view = await read()
        if (power === null && view.kind === 'Available')
          view.services[0].properties[0].state = { kind: 'Unavailable' }
        return view
      })
      write('Brightness', 50)
      await advance(20_000)
      expect(house.setProperty).toHaveBeenCalledTimes(sends)
      expect(card().pending()).toBe(false)
      if (!sends && brightness !== 50) expect(card().message()).toContain('not sent')
    }
  )

  it('keeps a deliberate power-on through fallback from an off report', async () => {
    house.set({ Power: false })
    const { write, advance } = await render()
    house.home = false
    write('Power', true)
    await advance(20_000)
    expect(house.sent).toEqual(['cloud Power true'])
  })

  for (const during of ['send', 'read'] as const) {
    it('sends only the newer choice if it arrives during the fallback ' + during, async () => {
      const { write, advance } = await render()
      house.home = false
      const choose = () => write('Brightness', 70)
      if (during === 'send') house.during = choose
      else {
        const read = house.getReadings.getMockImplementation()!
        house.getReadings.mockImplementationOnce(async () => {
          choose()
          return read()
        })
      }
      write('Brightness', 50)
      await advance(20_000)
      expect(house.sent).toEqual(['cloud Brightness 70'])
    })
  }

  for (const end of ['session', 'hidden', 'late'] as const) {
    it('never falls back once the choice is no longer current, ' + end, async () => {
      const { write, advance, show, card } = await render()
      house.home = false
      if (end === 'late') {
        const read = house.getReadings.getMockImplementation()!
        house.getReadings.mockImplementationOnce(async () => {
          await new Promise((yes) => setTimeout(yes, 16_000))
          return read()
        })
      } else
        house.during = () =>
          end === 'hidden' ? show(false) : session.set({ ...session()!, id: 2, revision: 1 })
      write('Brightness', 50)
      await advance(30_000)
      if (end === 'hidden') show(true)
      await advance(30_000)
      expect(house.sent).toEqual([])
      if (end !== 'session') expect(card().message()).toContain('not sent')
    })
  }

  it('gives up after the second connection that sends nothing', async () => {
    const { write, advance, card } = await render()
    house.fail = 'Unsent'
    write('Brightness', 50)
    await advance(20_000)
    expect(house.setLight).toHaveBeenCalledTimes(2)
    expect(house.sent).toEqual([])
    expect(card().message()).toBe('Brightness · Device unreachable. Nothing sent.')
    expect(card().pending()).toBe(false)
  })

  it('never repeats a change whose answer was lost, and reads what happened', async () => {
    const { write, advance, card, field } = await render()
    house.fail = 'Unknown'
    write('Brightness', 50)
    await advance(60_000)
    expect(house.sent).toEqual(['local Brightness 50'])
    expect(house.setProperty).not.toHaveBeenCalled()
    expect(card().message()).toContain('Delivery uncertain')
    expect(field('Brightness').row.state).toMatchObject({ value: 50 })
  })

  it('gathers outside changes into one read and shows them', async () => {
    const { advance, card, field } = await render()
    for (let level = 1; level <= 20; level++) {
      house.set({ Brightness: level })
      changed()
      await advance(10)
    }
    expect(house.reads.length).toBe(1)
    await advance(250)
    expect(house.reads.length).toBe(2)
    expect(field('Brightness').row.state).toMatchObject({ value: 20 })
    expect(card().message()).toBe('')
    await advance(30_000)
    expect(house.reads.length).toBe(2)
  })

  it('keeps an outside change away from a control in use until it is released', async () => {
    const { host, advance, field } = await render()
    const slider = host.querySelector<HTMLInputElement>('article input[type=range]')!
    const pointer = { pointerId: 1, isPrimary: true, bubbles: true }
    slider.dispatchEvent(new PointerEvent('pointerdown', pointer))
    house.set({ Power: true, Temperature: 3500 })
    changed()
    await advance(1000)
    expect(house.reads).toEqual(['home'])
    slider.dispatchEvent(new PointerEvent('pointercancel', pointer))
    await advance(10)
    expect(house.reads).toEqual(['home', 'home'])
    expect(field('Temperature').row.state).toMatchObject({ value: 3500 })
  })

  it('reads a change that happened offscreen when the card returns', async () => {
    const { advance, show, field } = await render()
    show(false)
    house.set({ Brightness: 5 })
    changed()
    await advance(1000)
    expect(house.reads).toHaveLength(1)
    show(true)
    await advance()
    expect(house.reads).toHaveLength(2)
    expect(field('Brightness').row.state).toMatchObject({ value: 5 })
  })

  it('moves between home and cloud by itself and stops listening at the end', async () => {
    const { advance, card, write, fixture } = await render()
    house.home = false
    changed()
    await advance(300)
    expect(card().local()).toBe('Standby')
    write('Brightness', 30)
    await advance(5000)
    house.home = true
    changed()
    await advance(300)
    expect(card().local()).toBe('Active')
    write('Brightness', 31)
    await advance()
    expect(house.sent).toEqual(['cloud Brightness 30', 'local Brightness 31'])
    expect(card().message()).toBe('')
    fixture.destroy()
    expect(unwatch).toHaveBeenCalledTimes(1)
  })

  it('refreshes at home while the internet is down, and recovers after both were', async () => {
    house.wan = false
    const { host, advance, card } = await render()
    const refresh = host.querySelector<HTMLElement>('[aria-label="Refresh device"]')!
    refresh.click()
    await advance()
    expect(host.textContent).not.toContain('Device request failed')
    expect(house.reads).toEqual(['home', 'home'])
    house.home = false
    changed()
    await advance(300)
    expect(host.textContent).toContain('Couldn’t get device status')
    house.home = true
    changed()
    await advance(300)
    expect(card().local()).toBe('Active')
  })

  it('sends the first local gesture before a slow optional cloud check', async () => {
    house.readLanControl.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3200))
      return { kind: 'Available', enabled: false, ticket: 'lan' }
    })
    const { advance, write, host } = await render()
    await advance(100)
    write('Brightness', 22)
    await advance()
    expect(house.sent).toEqual(['local Brightness 22'])
    expect(house.readLanControl).not.toHaveBeenCalled()
    await advance(5000)
    expect(house.readLanControl).toHaveBeenCalledOnce()
    expect(host.querySelector('article app-lan-control')).not.toBeNull()
  })

  it('keeps the latest gesture while a running LAN setting read times out', async () => {
    house.readLanControl.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      throw Error('setting timed out')
    })
    const { advance, write, card } = await render()
    await advance(1500)
    expect(card().checkingLan()).toBe(true)
    write('Brightness', 23)
    write('Brightness', 22)
    await advance(2000)
    expect(house.sent).toEqual(['local Brightness 22'])
    expect(house.setProperty).not.toHaveBeenCalled()
    expect(card().pending()).toBe(false)
    expect(card().message()).toBe('')
  })

  it('remembers a global card choice and tolerates invalid or denied storage', () => {
    const cards = new YeelightCards()
    expect(cards.value()).toBe('When disabled')
    for (const choice of cards.choices) {
      cards.choose(choice)
      expect(new YeelightCards().value()).toBe(choice)
    }
    localStorage.setItem('yeelight-cards-v1', 'bad')
    expect(new YeelightCards().value()).toBe('When disabled')
    vi.stubGlobal('localStorage', undefined)
    const temporary = new YeelightCards()
    expect(temporary.value()).toBe('When disabled')
    temporary.choose('Never')
    expect(temporary.value()).toBe('Never')
    expect(temporary.unsaved()).toBe(true)
  })

  it('shows both states with Always and uses the rotated ticket for the next change', async () => {
    TestBed.inject(YeelightCards).choose('Always')
    const { host, advance, edit } = await render()
    await advance(1500)
    const toggle = () =>
      host.querySelector<HTMLButtonElement>('article app-lan-control [role=switch]')!
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    for (const value of [false, true]) {
      house.setLight.mockResolvedValueOnce({
        kind: 'Acknowledged',
        pending: false,
        check: { kind: 'Matched', ticket: 'next', state: { kind: 'Value', value, choice: null } },
      })
      toggle().click()
      await advance()
      expect(house.setLight).toHaveBeenLastCalledWith(bulb, 'Lan', value ? 'next' : 'lan', value)
      expect(toggle().getAttribute('aria-checked')).toBe(String(value))
    }
    expect(house.setLight).toHaveBeenCalledTimes(2)
    await edit()
    expect(host.querySelector('app-shortcut-order .lan-row .device-switch.enabled')).not.toBeNull()
  })

  it('keeps the outcome but drops the ticket when a pending switch is hidden', async () => {
    const cards = TestBed.inject(YeelightCards)
    cards.choose('Always')
    const { host, advance, card } = await render()
    await advance(1500)
    house.setLight.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500))
      return {
        kind: 'Acknowledged',
        pending: true,
        check: {
          kind: 'Matched',
          ticket: 'unused',
          state: { kind: 'Value', value: false, choice: null },
        },
      } as WriteResult
    })
    const toggle = host.querySelector<HTMLButtonElement>('article app-lan-control [role=switch]')!
    toggle.click()
    await advance()
    expect(toggle.textContent).toContain('Turning off')
    cards.choose('Never')
    await advance()
    await advance(300_000)
    toggle.click()
    expect(card().message()).toContain('Pending')
    expect(card().lan()).toBeNull()
    expect(house.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Lan', 'lan', false)
    expect(house.readLanControl).toHaveBeenCalledOnce()
  })

  it('checks on demand with Never and keeps Device info usable across card choices', async () => {
    const cards = TestBed.inject(YeelightCards)
    cards.choose('Never')
    const { host, advance, card, open, button } = await render()
    await advance(300_000)
    card().refresh('manual')
    await advance(2000)
    await open()
    expect(house.readLanControl).not.toHaveBeenCalled()
    button('Device info')!.click()
    await advance()
    expect(house.readLanControl).toHaveBeenCalledOnce()
    const toggle = host.querySelector<HTMLButtonElement>('dialog app-lan-control [role=switch]')!
    for (const choice of cards.choices) {
      cards.choose(choice)
      await advance()
      expect(toggle.isConnected).toBe(true)
      expect(toggle.getAttribute('aria-checked')).toBe('true')
      expect(!!host.querySelector('article app-lan-control')).toBe(choice === 'Always')
    }
    house.setLight.mockResolvedValueOnce({
      kind: 'Acknowledged',
      pending: false,
      check: {
        kind: 'Matched',
        ticket: 'next',
        state: { kind: 'Value', value: false, choice: null },
      },
    })
    toggle.click()
    await advance()
    expect(house.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Lan', 'lan', false)
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(host.querySelector('article app-lan-control')).toBeNull()
    button('Back')!.click()
    await advance(300_000)
    expect(card().lan()).toBeNull()
    expect(house.readLanControl).toHaveBeenCalledOnce()
  })

  it('drops late card grants with Never and renews an enabled switch only with Always', async () => {
    const cards = TestBed.inject(YeelightCards)
    house.readLanControl.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500))
      return { kind: 'Available', enabled: false, ticket: 'late' }
    })
    const { advance, card, edit, host } = await render()
    await advance(1500)
    expect(card().checkingLan()).toBe(true)
    cards.choose('Never')
    await advance()
    await advance(300_000)
    expect(card().lan()).toBeNull()
    expect(house.readLanControl).toHaveBeenCalledOnce()
    cards.choose('Always')
    await advance()
    await advance(2000)
    expect(card().showLanOnCard).toBe(true)
    expect(house.readLanControl).toHaveBeenCalledTimes(2)
    await advance(300_000)
    expect(house.readLanControl.mock.calls.length).toBeGreaterThan(2)
    cards.choose('When disabled')
    await advance()
    const count = house.readLanControl.mock.calls.length
    await advance(300_000)
    expect(house.readLanControl).toHaveBeenCalledTimes(count)
    expect(card().showLanOnCard).toBe(false)
    cards.choose('Never')
    await advance()
    await edit()
    expect(host.querySelector('app-shortcut-order .lan-row')).toBeNull()
    expect(house.setLight).not.toHaveBeenCalled()
  })

  it.each(['LAN only', 'offline'])('does not check even with Always while %s', async (reason) => {
    TestBed.inject(YeelightCards).choose('Always')
    house.lanOnly.set(reason === 'LAN only')
    const { advance, open, button, host } = await render({
      ...bulb,
      isOnline: reason !== 'offline',
    })
    await advance(2000)
    await open()
    button('Device info')!.click()
    await advance()
    expect(house.readLanControl).not.toHaveBeenCalled()
    expect(host.querySelector('app-lan-control [role=switch]')).toBeNull()
  })

  it('checks once in Auto and leaves an enabled switch in Device info', async () => {
    const { host, open, button, advance } = await render()
    await advance(1500)
    expect(host.querySelector('article')!.textContent).not.toContain('miIO')
    expect(host.querySelector('article app-lan-control')).toBeNull()
    await open()
    expect(house.readLanControl).toHaveBeenCalledTimes(1)
    button('Device info')!.click()
    await advance()
    expect(house.readLanControl).toHaveBeenCalledTimes(1)
    expect(host.querySelector('dialog app-lan-control [role=switch]')).not.toBeNull()
    button('Back')!.click()
    await advance(300_000)
    expect(house.readLanControl).toHaveBeenCalledTimes(1)
    // The switch in Device info needs a fresh ticket after the old one expired.
    house.lanSetting = false
    button('Device info')!.click()
    await advance()
    expect(house.readLanControl).toHaveBeenCalledTimes(2)
    expect(host.querySelector('dialog [role=switch]')?.getAttribute('aria-checked')).toBe('false')
    expect(host.querySelector('article app-lan-control')).not.toBeNull()
    expect(house.sent).toEqual([])
  })

  it('still controls the bulb in Auto when the cloud setting is unavailable', async () => {
    house.wan = false
    const { host, write, advance } = await render()
    write('Brightness', 20)
    await advance()
    expect(house.sent).toEqual(['local Brightness 20'])
    await advance(1500)
    expect(house.readLanControl).toHaveBeenCalledTimes(1)
    expect(host.querySelector('article app-lan-control')).toBeNull()
    expect(host.textContent).not.toContain('Retry status')
  })

  it.each([false, true])(
    'matches the shortcut preview to LAN control enabled=%s',
    async (enabled) => {
      house.lanSetting = enabled
      const { host, edit, advance } = await render()
      await advance(1500)
      await edit()
      expect(host.querySelector('app-shortcut-order')).not.toBeNull()
      expect(!!host.querySelector('article app-lan-control')).toBe(!enabled)
      expect(host.querySelector('app-shortcut-order .lan-row')?.textContent?.trim()).toBe(
        enabled ? undefined : 'Yeelight LAN control'
      )
    }
  )

  it('retries the Yeelight check on a manual local refresh', async () => {
    house.wan = false
    const { host, advance } = await render()
    await advance(1500)
    expect(house.readLanControl).toHaveBeenCalledOnce()
    house.wan = true
    house.lanSetting = false
    host.querySelector<HTMLButtonElement>('article [aria-label="Refresh device"]')!.click()
    await advance()
    await advance(1500)
    expect(house.readLanControl).toHaveBeenCalledTimes(2)
    expect(host.querySelector('article app-lan-control [role=switch]')).not.toBeNull()
    expect(house.sent).toEqual([])
  })

  it('keeps a late Yeelight setting error off the card after leaving Device info', async () => {
    house.readLanControl.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500))
      throw Error('Cloud unavailable')
    })
    const { open, button, advance, card } = await render()
    await open()
    button('Device info')!.click()
    await advance()
    expect(house.readLanControl).toHaveBeenCalledTimes(1)
    button('Back')!.click()
    await advance()
    await advance(500)
    expect(card().local()).toBe('Active')
    expect(card().lan()?.kind).toBe('Unavailable')
    expect(button('Retry status')).toBeUndefined()
  })

  it('explains the Yeelight switch without toggling it or leaving Device info on Escape', async () => {
    house.lanSetting = false
    const { open, button, advance, card, host } = await render()
    await advance(1500)
    expect(
      host.querySelector('article app-lan-control [role=switch]')?.getAttribute('aria-checked')
    ).toBe('false')
    await open()
    expect(card().local()).toBe('Active')
    expect(button('Allow direct')).toBeUndefined()
    button('Device info')!.click()
    await advance()
    for (const view of ['article', 'dialog']) {
      const row = host.querySelector(`${view} app-lan-control .lan-row`)!
      expect(row.querySelector('span')!.textContent).toBe('Yeelight LAN control')
      expect(row.querySelector('[role=switch]')!.getAttribute('aria-label')).toBe(
        'Yeelight LAN control · Desk lamp'
      )
      expect(row.querySelector('small')).toBeNull()
    }
    const help = host.querySelector<HTMLButtonElement>(
      'dialog [aria-label="About Yeelight LAN control"]'
    )!
    const tip = host.querySelector('dialog [role=tooltip]')!
    expect(help.getAttribute('aria-describedby')).toBe(tip.id)
    expect(tip.id).not.toBe(host.querySelector('article [role=tooltip]')!.id)
    expect(tip.textContent).toContain('Xiaomi Cloud')
    expect(tip.textContent).toContain('without a password')
    expect(tip.classList.contains('invisible')).toBe(true)
    help.click()
    await advance()
    expect(tip.classList.contains('invisible')).toBe(false)
    expect(tip.textContent).toContain('uses Xiaomi miIO for local commands')
    help.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    )
    await advance()
    expect(tip.classList.contains('invisible')).toBe(true)
    const toggle = host.querySelector<HTMLButtonElement>('dialog [role=switch]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(house.sent).toEqual([])
    house.setLight.mockResolvedValueOnce({
      kind: 'Acknowledged',
      pending: false,
      check: {
        kind: 'Matched',
        ticket: 'next',
        state: { kind: 'Value', value: true, choice: null },
      },
    })
    toggle.click()
    await advance()
    expect(house.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Lan', 'lan', true)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(host.querySelector('article app-lan-control')).toBeNull()
    expect(card().local()).toBe('Active')
  })

  it('shows just firmware and the last listed Wi-Fi signal without requesting more data', async () => {
    const { host, open, button, advance } = await render({
      ...bulb,
      pid: '0',
      rssi: -54,
      extra: { fw_version: '2.0.8_0022', private: 'never-display' } as Device['extra'],
    })
    await open()
    button('Device info')!.click()
    await advance()
    const data = host.querySelector('.device-data')!.textContent
    expect(data).toContain('2.0.8_0022')
    expect(data).toContain('-54 dBm')
    expect(data).toContain('from device list')
    expect(data).not.toContain('never-display')
    expect(house.reads).toEqual(['home'])
  })

  it.each([
    ['0', 0],
    ['0', undefined],
    ['0', -130],
    ['0', -55.5],
    ['3', -55],
  ] as const)('omits unreliable diagnostics for pid %s and RSSI %s', async (pid, rssi) => {
    const { host, open, button, advance } = await render({
      ...bulb,
      pid,
      rssi,
      extra: { fw_version: '1.2.3 private data' },
    })
    await open()
    button('Device info')!.click()
    await advance()
    const data = host.querySelector('.device-data')!.textContent
    expect(data).not.toContain('Firmware')
    expect(data).not.toContain('Wi-Fi signal')
  })

  it('refreshes the reported values and connection in place as the route changes', async () => {
    house.home = false
    const { host, open, button, advance } = await render()
    expect(host.querySelector('article app-lan-control')).toBeNull()
    expect(house.readLanControl).toHaveBeenCalledTimes(1)
    await open()
    button('Device info')!.click()
    await advance()
    const data = host.querySelector('.device-data')!
    const details = host.querySelector('details')!
    const refresh = host.querySelector<HTMLButtonElement>('[aria-label="Refresh reported values"]')!
    expect(data.textContent).toContain('Xiaomi Cloud')
    expect(data.textContent).toContain('Local read failed')
    expect(details.open).toBe(false)
    house.home = true
    house.set({ Brightness: 32 })
    refresh.click()
    refresh.click()
    await advance()
    expect(details.open).toBe(false)
    expect(data.textContent).toContain('Local (miIO)')
    expect(data.textContent).not.toContain('Local read failed')
    expect(details.textContent).toContain('32%')
    details.open = true
    house.home = false
    house.set({ Brightness: 56 })
    refresh.click()
    await advance()
    expect(details.open).toBe(true)
    expect(data.textContent).toContain('Xiaomi Cloud')
    expect(details.textContent).toContain('56%')
    expect(house.reads).toEqual(['cloud', 'home', 'cloud'])
    expect(house.sent).toEqual([])
  })

  it('keeps MIoT property keys on both routes and polls only a proven local device', async () => {
    const device = { ...bulb, model: 'example.fan.wifi', lanControl: false }
    const fan = (local: 'Active' | 'Standby', value: boolean): Readings => ({
      kind: 'Available',
      verifySpec: false,
      truncated: false,
      local,
      services: [
        {
          siid: 7,
          label: 'Fan',
          properties: [
            {
              piid: 4,
              label: 'Power',
              hint: 'Power',
              format: 'bool',
              unit: null,
              state: { kind: 'Value', value, choice: null },
              control: { ticket: 'local-property', domain: { kind: 'Toggle' } },
            },
          ],
        },
      ],
    })
    house.getReadings
      .mockResolvedValueOnce(fan('Standby', false))
      .mockResolvedValue(fan('Active', false))
    const { card, advance, field, write } = await render(device)
    expect(field('Power').key).toBe('7-4')
    changed()
    await advance(500)
    expect(house.getReadings).toHaveBeenCalledTimes(1)
    card().refresh('manual')
    await advance()
    expect(card().local()).toBe('Active')
    expect(field('Power').key).toBe('7-4')
    changed()
    await advance(500)
    expect(house.getReadings).toHaveBeenCalledTimes(3)
    house.setProperty.mockResolvedValueOnce({
      kind: 'Acknowledged',
      pending: false,
      check: { kind: 'Matched', state: { kind: 'Value', value: true, choice: null } },
      view: fan('Active', true),
    } as WriteResult)
    write('Power', true)
    await advance()
    expect(house.setProperty).toHaveBeenCalledExactlyOnceWith(device, 7, 4, 'local-property', true)
    expect(house.setLight).not.toHaveBeenCalled()
    expect(field('Power').reported.state).toMatchObject({ value: true })
    expect(card().pending()).toBe(false)
  })

  const fanDevice = { ...bulb, model: 'example.fan.wifi', lanControl: false }
  const fanReport = (
    local: 'Active' | 'Standby',
    on: boolean | null,
    mode: number,
    speed: number
  ): Extract<Readings, { kind: 'Available' }> => ({
    kind: 'Available',
    local,
    truncated: false,
    verifySpec: false,
    services: [
      {
        siid: 7,
        label: 'Fan',
        properties: [
          {
            piid: 4,
            label: 'Power',
            hint: 'Power',
            format: 'bool',
            unit: null,
            state:
              on === null ? { kind: 'Unavailable' } : { kind: 'Value', value: on, choice: null },
          },
          {
            piid: 9,
            label: 'Speed',
            hint: 'Speed',
            format: 'uint8',
            unit: null,
            state: { kind: 'Value', value: speed, choice: null },
            control: { ticket: local, domain: { kind: 'Range', min: 1, max: 4, step: 1 } },
          },
          {
            piid: 10,
            label: 'Mode',
            hint: 'Mode',
            format: 'uint8',
            unit: null,
            state: { kind: 'Value', value: mode, choice: null },
          },
        ],
      },
    ],
  })

  it.each([
    { power: true, mode: 2, speed: 1, held: false, sends: 0 },
    { power: true, mode: 2, speed: 1, held: true, sends: 0 },
    { power: false, mode: 1, speed: 1, held: true, sends: 0 },
    { power: true, mode: 1, speed: 2, held: true, sends: 1 },
    { power: true, mode: 1, speed: 1, held: false, sends: 1 },
  ])(
    'checks fan speed across a local poll (power $power, mode $mode, speed $speed, held $held)',
    async ({ power, mode, speed, held, sends }) => {
      const home = fanReport('Active', true, 1, 1)
      const next = fanReport('Active', power, mode, speed)
      next.services[0].properties[1].control!.ticket = 'fresh'
      let resolve!: (view: Readings) => void
      const poll = new Promise<Readings>((yes) => (resolve = yes))
      house.getReadings
        .mockResolvedValueOnce(home)
        .mockReturnValueOnce(poll)
        .mockResolvedValue(next)
      house.setProperty.mockResolvedValue({ kind: 'Rejected' } as WriteResult)
      const { host, open, advance, card } = await render(fanDevice)
      await open()
      changed()
      await advance(250)
      expect(house.getReadings).toHaveBeenCalledTimes(2)
      const input = host.querySelector<HTMLInputElement>('dialog input[type=range]')!
      const pointer = { pointerId: 4, isPrimary: true, button: 0, bubbles: true }
      input.dispatchEvent(new PointerEvent('pointerdown', pointer))
      input.value = '3'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      if (held) {
        resolve(next)
        await advance()
      }
      input.dispatchEvent(new PointerEvent('pointerup', pointer))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      if (!held) resolve(next)
      await advance()
      expect(house.setProperty).toHaveBeenCalledTimes(sends)
      if (sends) expect(house.setProperty).toHaveBeenCalledWith(fanDevice, 7, 9, 'fresh', 3)
      else expect(card().message()).toContain('not sent')
    }
  )

  it.each(['power', 'timer', 'mode', 'range', 'target', 'unknown'])(
    'rechecks quick speed choices beside a generic timer (%s)',
    async (change) => {
      const powering = change === 'power'
      const report = (fresh: boolean) => {
        const on = !powering || fresh
        const data = fanReport(
          'Standby',
          on,
          fresh && change === 'mode' ? 2 : 1,
          fresh && !powering ? 2 : 1
        )
        const rows = data.services[0].properties
        rows[0].control = { ticket: 'power', domain: { kind: 'Toggle' } }
        if (fresh) {
          rows[1].control!.ticket = 'fresh'
          if (change === 'range')
            rows[1].control!.domain = { kind: 'Range', min: 1, max: 5, step: 1 }
          if (change === 'target') rows[1].piid++
        }
        rows.push({
          piid: 21,
          label: 'Timer',
          unit: 'minutes',
          format: 'uint16',
          state: { kind: 'Value', value: fresh && change === 'timer' ? 59 : 60, choice: null },
          control: on
            ? {
                setting: true,
                ticket: 'timer',
                domain: { kind: 'Range', min: 0, max: 480, step: 1 },
              }
            : undefined,
        })
        return data
      }
      house.getReadings.mockResolvedValueOnce(report(false)).mockResolvedValue(report(true))
      house.setProperty
        .mockResolvedValueOnce(
          change === 'unknown'
            ? { kind: 'Unknown' }
            : {
                kind: 'Acknowledged',
                pending: false,
                check: {
                  kind: 'Matched',
                  state: { kind: 'Value', value: powering ? true : 2, choice: null },
                },
              }
        )
        .mockResolvedValue({ kind: 'Unknown' })
      const { write, advance, card } = await render(fanDevice)
      if (powering) write('Power', true)
      else write('Speed', 2)
      write('Speed', 3)
      await advance(20_000)
      const expected = [powering ? [7, 4, 'power', true] : [7, 9, 'Standby', 2]]
      if (powering || change === 'timer') expected.push([7, 9, 'fresh', 3])
      expect(house.setProperty.mock.calls.map((call) => call.slice(1))).toEqual(expected)
      if (expected.length === 2 || change === 'unknown')
        expect(card().message()).toContain('Delivery uncertain')
      else expect(card().message()).toContain('not sent')
    }
  )

  it('keeps the newest speed after the fan confirms our mode change', async () => {
    const home = fanReport('Active', true, 1, 1)
    home.services[0].properties[2].control = {
      ticket: 'mode',
      domain: {
        kind: 'Choice',
        options: [
          { value: 1, label: 'Normal' },
          { value: 2, label: 'Sleep' },
        ],
      },
    }
    const next = fanReport('Active', true, 2, 1)
    next.services[0].properties[1].control!.ticket = 'fresh'
    house.getReadings.mockResolvedValueOnce(home).mockResolvedValue(next)
    house.setProperty
      .mockResolvedValueOnce({
        kind: 'Acknowledged',
        pending: false,
        check: { kind: 'Matched', state: { kind: 'Value', value: 2, choice: 'Sleep' } },
        view: next,
      } as WriteResult)
      .mockResolvedValue({ kind: 'Rejected' } as WriteResult)
    const { write, advance } = await render(fanDevice)
    write('Mode', 2)
    write('Speed', 3)
    write('Speed', 4)
    await advance()
    expect(house.setProperty.mock.calls).toEqual([
      [fanDevice, 7, 10, 'mode', 2],
      [fanDevice, 7, 9, 'fresh', 4],
    ])
  })

  it.each([
    { power: true, mode: 1, speed: 1, split: false, sends: 2 },
    { power: false, mode: 1, speed: 1, split: false, sends: 1 },
    { power: null, mode: 1, speed: 1, split: false, sends: 1 },
    { power: true, mode: 2, speed: 1, split: false, sends: 1 },
    { power: true, mode: 1, speed: 2, split: false, sends: 1 },
    { power: true, mode: 1, speed: 1, split: true, sends: 2 },
    { power: true, mode: 2, speed: 1, split: true, sends: 1 },
  ])(
    'checks the fan before fallback (power $power, mode $mode, speed $speed, split $split)',
    async ({ power, mode, speed, sends, split }) => {
      const home = fanReport('Active', true, 1, 1)
      const cloud = fanReport('Standby', power, mode, speed)
      // A second fan service can hold the device's only mode setting.
      if (split) {
        for (const view of [home, cloud]) {
          const mode = view.services[0].properties.pop()!
          view.services.push({ siid: 8, label: 'Fan settings', properties: [mode] })
        }
      }
      house.getReadings.mockResolvedValueOnce(home).mockResolvedValue(cloud)
      house.setProperty
        .mockResolvedValueOnce({ kind: 'Unsent' } as WriteResult)
        .mockResolvedValue({ kind: 'Rejected' } as WriteResult)
      const { write, advance, card } = await render(fanDevice)
      write('Speed', 3)
      await advance(20_000)
      expect(house.setProperty).toHaveBeenCalledTimes(sends)
      expect(house.setProperty).toHaveBeenNthCalledWith(1, fanDevice, 7, 9, 'Active', 3)
      if (sends === 2)
        expect(house.setProperty).toHaveBeenNthCalledWith(2, fanDevice, 7, 9, 'Standby', 3)
      else expect(card().message()).toContain('not sent')
    }
  )

  it.each([true, false])(
    'rechecks a proven device after a failed local read (LAN only: %s)',
    async (only) => {
      house.lanOnly.set(only)
      const device = { ...bulb, model: 'example.fan.wifi', lanControl: false }
      const active: Readings = {
        kind: 'Available',
        local: 'Active',
        truncated: false,
        verifySpec: false,
        services: [],
      }
      house.getReadings.mockResolvedValueOnce(active)
      if (only) house.getReadings.mockResolvedValueOnce({ kind: 'LanOnly', local: 'Standby' })
      else house.getReadings.mockRejectedValueOnce(Error('read error'))
      house.getReadings.mockResolvedValue(active)
      const { card, advance, show } = await render(device)
      expect(card().local()).toBe('Active')
      changed()
      await advance(300)
      expect(card().local()).not.toBe('Active')
      await advance(60_000)
      changed()
      await advance(300)
      expect(house.getReadings).toHaveBeenCalledTimes(2)
      await advance(30_000)
      changed()
      await advance(300)
      expect(house.getReadings).toHaveBeenCalledTimes(3)
      expect(card().local()).toBe('Active')
      show(false)
      changed()
      await advance(90_000)
      expect(house.getReadings).toHaveBeenCalledTimes(3)
    }
  )

  it.each([true, false])(
    'retries a first local miss without cloud polling, LAN only=%s',
    async (only) => {
      house.lanOnly.set(only)
      house.getReadings
        .mockResolvedValueOnce({
          kind: only ? 'LanOnly' : 'ReadFailed',
          local: 'Standby',
        })
        .mockResolvedValue(fanReport('Active', true, 1, 2))
      const { advance, card } = await render(fanDevice)
      await advance(60_000)
      changed()
      await advance(300)
      expect(house.getReadings).toHaveBeenCalledTimes(1)
      await advance(30_000)
      changed()
      await advance(300)
      expect(house.getReadings).toHaveBeenCalledTimes(only ? 2 : 1)
      if (!only) {
        card().refresh('manual')
        await advance()
        expect(house.getReadings.mock.lastCall).toEqual([fanDevice, true])
      }
      expect(card().local()).toBe('Active')
    }
  )

  it('shows qualified labels on sleeping choices without a grant', async () => {
    const report = fanReport('Active', false, 1, 2)
    const [power, speed] = report.services[0].properties
    power.control = { ticket: 'power', domain: { kind: 'Toggle' } }
    speed.sleepDomain = {
      kind: 'Choice',
      options: [1, 2, 3, 4, 5, 6].map((value) => ({ value, label: 'Code ' + value })),
    }
    delete speed.control
    house.getReadings.mockResolvedValue(report)
    const { host, field, card, advance } = await render(fanDevice)
    expect(host.querySelector('article')!.textContent).toContain('Code 2')
    expect(field('Speed').asleep).toBe(true)
    expect(field('Speed').row.control).toBeUndefined()
    card().write(field('Speed'), 3)
    await advance()
    expect(house.setProperty).not.toHaveBeenCalled()
  })

  it('keeps a passive fan speed tile only with an explicit sleeping domain', async () => {
    const report = fanReport('Active', false, 1, 2)
    const [power, speed] = report.services[0].properties
    power.control = { ticket: 'power', domain: { kind: 'Toggle' } }
    speed.sleepDomain = speed.control!.domain
    delete speed.control
    house.getReadings.mockResolvedValue(report)
    const { card, host } = await render(fanDevice)
    expect(
      card()
        .view()
        ?.shortcuts.some((f) => f.hint === 'Speed' && f.asleep)
    ).toBe(true)
    expect(host.querySelector('article input')).toBeNull()
  })

  it.each([true, false])(
    'keeps unambiguous power only when all omissions are text, text=%s',
    async (text) => {
      const report = fanReport('Active', false, 1, 1)
      report.services[0].properties[0].control = {
        ticket: 'power',
        domain: { kind: 'Toggle' },
      }
      house.getReadings.mockResolvedValue({
        ...report,
        truncated: true,
        omitted: 2,
        omittedText: text ? 2 : 1,
      })
      const { card } = await render(fanDevice)
      expect(!!card().view()?.power).toBe(text)
      expect(card().view()?.lit).toBe(text ? false : undefined)
    }
  )

  it.each([true, false])(
    'checks an offline listing once until explicit refresh or a new address, LAN only=%s',
    async (only) => {
      house.lanOnly.set(only)
      const device = { ...bulb, isOnline: false, localip: '192.168.1.20', pid: '0', rssi: -60 }
      house.getReadings.mockResolvedValue({ kind: only ? 'LanOnly' : 'Offline', local: 'Standby' })
      const { fixture, advance, host, open, button, show, card } = await render(device)
      for (let i = 0; i < 20; i++) {
        await advance(30_000)
        changed()
        await advance(300)
      }
      expect(house.getReadings).toHaveBeenCalledTimes(1)
      show(false)
      await advance(300_000)
      show(true)
      await advance()
      const replace = async (next: Device) => {
        fixture.componentRef.setInput('device', next)
        await advance()
        show(true)
        await advance()
      }
      await replace({ ...device, rowRef: 'new', tokenRef: 'new' })
      expect(house.getReadings).toHaveBeenCalledTimes(1)
      expect(card().status()).toBe('Offline')
      expect(host.textContent).not.toMatch(/network|Retry|Checking|Unavailable/)
      await open()
      button('Device info')!.click()
      await advance()
      const panel = host.querySelector('dialog')!
      expect(panel.textContent).toContain('last known address')
      if (only) expect(panel.textContent).not.toContain('skipped the cloud check')
      else expect(panel.textContent).toContain('skipped the cloud check')
      expect(panel.textContent).toContain('Refresh on this device')
      expect(panel.textContent).not.toMatch(/Wi-Fi signal|dBm|Retry shortly|Check the home network/)
      expect(button('Send raw command')).toBeUndefined()
      const getDevice = vi.mocked(TestBed.inject(MiService).getDevice)
      getDevice.mockResolvedValueOnce({ ...device, localip: '192.168.1.25' })
      house.getReadings.mockResolvedValueOnce(house.local())
      host.querySelector<HTMLElement>('[aria-label="Refresh device"]')!.click()
      await advance()
      expect(house.getReadings).toHaveBeenCalledTimes(2)
      expect(getDevice).toHaveBeenCalledTimes(only ? 0 : 1)
      expect(card().device.localip).toBe(only ? device.localip : '192.168.1.25')
      expect(house.getReadings.mock.lastCall).toEqual([card().device, only])
      expect(card().local()).toBe('Active')
      expect(panel.textContent).toContain('Local (miIO)')
      expect(panel.textContent).not.toContain('last known address')
      expect(house.readLanControl).not.toHaveBeenCalled()
      changed()
      await advance(300)
      expect(house.getReadings).toHaveBeenCalledTimes(3)
      expect(card().status()).toBe('Offline')
      changed()
      await advance(120_000)
      expect(house.getReadings).toHaveBeenCalledTimes(3)
      await replace({ ...device, localip: '192.168.1.21' })
      expect(house.getReadings).toHaveBeenCalledTimes(4)
      await replace({ ...device, isOnline: true })
      expect(house.getReadings).toHaveBeenCalledTimes(5)
      expect(house.sent).toEqual([])
    }
  )

  for (const only of [false, true]) {
    it.each(['hidden', 'silent', 'answered', 'late', 'different mac'])(
      'checks a new offline period after being listed online (%s), LAN only=' + only,
      async (online) => {
        house.lanOnly.set(only)
        const device = { ...fanDevice, isOnline: false, localip: '192.168.1.20', mac: 'aa' }
        const active = fanReport('Active', true, 1, 1)
        const miss: Readings = { kind: only ? 'LanOnly' : 'Offline', local: 'Standby' }
        house.getReadings.mockResolvedValueOnce(active).mockResolvedValue(miss)
        const { fixture, advance, show, card } = await render(device)
        const tick = async (ms: number) => {
          await advance(ms)
          changed()
          await advance(300)
        }
        await tick(30_000)
        await tick(90_000)
        await tick(300_000)
        expect(card().status()).toBe('Offline')
        expect(house.getReadings).toHaveBeenCalledTimes(4)
        fixture.componentRef.setInput('device', { ...device, rowRef: 'still offline' })
        await advance()
        await tick(600_000)
        expect(house.getReadings).toHaveBeenCalledTimes(4)

        let finish!: (view: Readings) => void
        if (online === 'hidden') show(false)
        else if (online === 'late')
          house.getReadings.mockReturnValueOnce(new Promise<Readings>((r) => (finish = r)))
        else if (online === 'answered' || online === 'different mac')
          house.getReadings.mockResolvedValueOnce(active)
        else if (!only) house.getReadings.mockResolvedValueOnce(fanReport('Standby', true, 1, 1))
        fixture.componentRef.setInput('device', { ...device, isOnline: true, rowRef: 'online' })
        await advance()
        const before = online === 'hidden' ? 4 : 5
        expect(house.getReadings).toHaveBeenCalledTimes(before)
        const reachable = online !== 'different mac' && online !== 'late'
        if (reachable) house.getReadings.mockResolvedValueOnce(active)
        fixture.componentRef.setInput('device', {
          ...device,
          rowRef: 'again',
          mac: online === 'different mac' ? 'bb' : 'aa',
        })
        await advance()
        if (online === 'hidden') show(true)
        if (online === 'late') finish(active)
        await advance()
        expect(house.getReadings).toHaveBeenCalledTimes(before + 1)
        if (reachable) expect(card().local()).toBe('Active')
        else {
          expect(card().status()).toBe('Offline')
          await tick(600_000)
          expect(house.getReadings).toHaveBeenCalledTimes(before + 1)
        }
        expect(house.sent).toEqual([])
      }
    )

    it.each(['refresh', 'renewal', 'wall switch', 'address', 'owner', 'region', 'model', 'mac'])(
      'scopes offline recovery after %s, LAN only=' + only,
      async (change) => {
        house.lanOnly.set(only)
        house.wan = false
        const device = {
          ...bulb,
          isOnline: false,
          rowRef: 'old',
          localip: '192.168.1.20',
          mac: 'aa',
        }
        const { fixture, advance, card, show } = await render(device)
        const tick = async (ms: number) => {
          await advance(ms)
          changed()
          await advance(300)
        }
        const miss: Readings = { kind: only ? 'LanOnly' : 'Offline', local: 'Standby' }
        house.getReadings.mockResolvedValueOnce(miss)
        if (change === 'renewal') session.set({ ...session()!, revision: 1 })
        if (change === 'region') session.set({ ...session()!, country: 'cn' })
        const next = {
          ...device,
          rowRef: 'new',
          tokenRef: 'rotated',
          localip: change === 'address' ? '192.168.1.21' : device.localip,
          mac: change === 'mac' ? 'bb' : device.mac,
          model: change === 'model' ? 'yeelink.light.color4' : device.model,
          uid: change === 'owner' ? 9 : undefined,
        }
        fixture.componentRef.setInput('device', next)
        await advance()
        expect(card().status()).toBe('Offline')
        expect(card().view()).toBeNull()
        await tick(60_000)
        expect(house.getReadings).toHaveBeenCalledTimes(2)
        if (!['refresh', 'renewal', 'wall switch'].includes(change)) {
          await tick(600_000)
          expect(house.getReadings).toHaveBeenCalledTimes(2)
          return
        }
        if (change === 'wall switch') house.getReadings.mockResolvedValueOnce(miss)
        await tick(30_000)
        expect(house.getReadings).toHaveBeenCalledTimes(3)
        if (change === 'wall switch') {
          fixture.componentRef.setInput('device', { ...next, rowRef: 'again' })
          await advance()
          await tick(270_000)
          expect(house.getReadings).toHaveBeenCalledTimes(3)
          show(false)
          await tick(30_000)
          expect(house.getReadings).toHaveBeenCalledTimes(3)
          show(true)
          await advance()
          expect(house.getReadings).toHaveBeenCalledTimes(4)
        }
        expect(card().local()).toBe('Active')
        expect(house.sent).toEqual([])
      }
    )
  }

  for (const only of [false, true]) {
    it.each(['online', 'partial', 'first partial', 'no answer', 'new endpoint'])(
      'limits recovery after %s on the same endpoint, LAN only=' + only,
      async (change) => {
        house.lanOnly.set(only)
        const device = {
          ...fanDevice,
          isOnline: !change.includes('partial'),
          localip: '192.168.1.20',
        }
        const active = fanReport('Active', true, 1, 1)
        const partial = { ...active, batchFailed: true }
        const missed: Readings = { kind: only ? 'LanOnly' : 'Offline', local: 'Standby' }
        house.getReadings
          .mockResolvedValueOnce(
            change === 'first partial' ? partial : change === 'no answer' ? missed : active
          )
          .mockResolvedValue(missed)
        const { advance, card, fixture } = await render(device)
        const tick = async (ms: number) => {
          await advance(ms)
          changed()
          await advance(300)
        }
        if (change.includes('partial')) {
          if (change === 'partial') {
            house.getReadings.mockResolvedValueOnce(partial)
            await tick(30_000)
          }
          expect(card().incomplete()).toContain('incomplete')
          expect(card().view()?.shortcuts).toEqual([])
          await tick(90_000)
        } else {
          fixture.componentRef.setInput('device', {
            ...device,
            isOnline: false,
            rowRef: 'offline',
            localip: change === 'new endpoint' ? '192.168.1.21' : device.localip,
          })
          await advance()
        }
        expect(card().status()).toBe('Offline')
        const before = house.getReadings.mock.calls.length
        await tick(60_000)
        expect(house.getReadings).toHaveBeenCalledTimes(before)
        for (let i = 0; i < 60; i++) await tick(30_000)
        const retries = ['no answer', 'new endpoint'].includes(change) ? 0 : 2
        expect(house.getReadings).toHaveBeenCalledTimes(before + retries)
        expect(house.sent).toEqual([])
      }
    )
  }

  it.each(['included', 'missing', 'unavailable', 'partial', 'unverified', 'stale'])(
    'checks the changed setting in a bounded report (%s)',
    async (outcome) => {
      house.lanOnly.set(true)
      const report = () => ({ ...fanReport('Active', true, 1, 2), truncated: true, omitted: 22 })
      house.getReadings.mockImplementation(async () => report())
      house.setProperty.mockResolvedValueOnce({ kind: 'Unknown' })
      const { card, write, advance, host, fixture } = await render(fanDevice)
      write('Speed', 3)
      await advance()
      expect(card().message()).toContain('Delivery uncertain')
      fixture.componentRef.setInput('device', { ...fanDevice, rowRef: 'new' })
      await advance()
      const result = report()
      const fields = result.services[0].properties
      if (outcome === 'missing') fields.splice(1, 1)
      if (outcome === 'unavailable') fields[1].state = { kind: 'Unavailable' }
      if (outcome === 'partial') result.batchFailed = true
      if (outcome === 'unverified') result.verifySpec = true
      house.getReadings.mockResolvedValueOnce(outcome === 'stale' ? { kind: 'Stale' } : result)
      host.querySelector<HTMLElement>('[aria-label="Refresh device"]')!.click()
      await advance()
      if (outcome === 'included') expect(card().message()).toBe('')
      else expect(card().message()).toContain('Delivery uncertain')
      expect(house.setProperty).toHaveBeenCalledOnce()
    }
  )

  it.each(['away', 'returned', 'queued', 'new notice', 'new owner'])(
    'reports lost delivery while a change is hidden (%s)',
    async (scenario) => {
      const { card, show, advance, fixture, write } = await render()
      let finish!: (result: WriteResult) => void
      house.setLight.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      write('Brightness', 20)
      await advance()
      if (scenario === 'queued') write('Power', false)
      show(false)
      if (scenario === 'returned') show(true)
      if (scenario === 'new notice') card().message.set('New notice')
      if (scenario === 'new owner') fixture.componentRef.setInput('device', { ...bulb, uid: 2 })
      await advance()
      finish({ kind: 'Unknown' })
      await advance()
      show(true)
      await advance(20_000)
      if (scenario === 'new notice') expect(card().message()).toBe('New notice')
      else if (scenario === 'new owner') expect(card().message()).toBe('')
      else expect(card().message()).toContain('Delivery uncertain')
      if (scenario === 'queued') expect(card().message()).toContain('not sent')
      expect(card().pending()).toBe(false)
      expect(house.setLight).toHaveBeenCalledOnce()
    }
  )

  for (const only of [false, true]) {
    it.each(['miss', 'Unsent', 'gone', 'MIoT', 'cache clear'])(
      'allows bounded delayed recovery after %s on a proven offline listing, LAN only=' + only,
      async (reason) => {
        house.lanOnly.set(only)
        house.wan = false
        const device = { ...bulb, isOnline: false }
        if (reason === 'MIoT') {
          device.model = 'example.fan.wifi'
          device.lanControl = false
          house.getReadings.mockResolvedValue(fanReport('Active', true, 1, 2))
        }
        const { card, write, advance, show, fixture } = await render(device)
        const missed: Readings = {
          kind: only ? 'LanOnly' : 'Offline',
          local: reason === 'Unsent' ? 'Cooldown' : 'Standby',
        }
        if (reason === 'gone') house.getReadings.mockResolvedValue(missed)
        else house.getReadings.mockResolvedValueOnce(missed)
        if (reason === 'Unsent') {
          house.fail = 'Unsent'
          write('Brightness', 20)
          await advance(1000)
          house.fail = undefined
          expect(card().message()).toContain('not sent')
        } else {
          changed()
          await advance(300)
        }
        expect(card().status()).toBe('Offline')
        if (reason === 'cache clear') card().reload()
        show(false)
        await advance(60_000)
        if (reason === 'miss') {
          fixture.componentRef.setInput('device', { ...device, rowRef: 'new' })
          await advance()
        }
        show(true)
        changed()
        await advance(300)
        expect(house.getReadings).toHaveBeenCalledTimes(2)
        await advance(30_000)
        changed()
        await advance(300)
        expect(house.getReadings).toHaveBeenCalledTimes(3)
        if (reason === 'gone') {
          for (let tick = 0; tick < 60; tick++) {
            await advance(30_000)
            changed()
            await advance(300)
          }
          fixture.componentRef.setInput('device', { ...device, rowRef: 'expired' })
          await advance()
          changed()
          await advance(300)
          expect(house.getReadings).toHaveBeenCalledTimes(4)
          card().refresh('manual')
          await advance()
          expect(house.getReadings).toHaveBeenCalledTimes(5)
          expect(house.getReadings.mock.lastCall).toEqual([card().device, true])
        } else {
          expect(card().local()).toBe('Active')
          expect(card().answered()).toBe(true)
          if (reason !== 'MIoT') expect(card().view()?.power?.reported.control).toBeTruthy()
        }
        expect(house.setLight).toHaveBeenCalledTimes(reason === 'Unsent' ? 1 : 0)
        expect(house.sent).toEqual([])
      }
    )
  }

  it.each(['Standby', 'Cooldown'] as const)(
    'shows plain Offline for %s and retries only on request',
    async (local) => {
      house.wan = false
      const device = { ...bulb, isOnline: false }
      house.getReadings.mockResolvedValue({ kind: 'Offline', local })
      const { host, card, advance } = await render(device)
      expect(card().status()).toBe('Offline')
      expect(host.textContent).not.toMatch(/Check the home network|Retry shortly/)
      host.querySelector<HTMLElement>('[aria-label="Refresh device"]')!.click()
      await advance()
      expect(house.getReadings.mock.calls).toEqual([
        [device, false],
        [device, true],
      ])
    }
  )

  it.each([false, true])(
    'retries one incomplete report on a proven local device, recovers=%s',
    async (recovers) => {
      house.lanOnly.set(true)
      const device = { ...bulb, model: 'example.fan.wifi', lanControl: false, isOnline: false }
      const active: Readings = {
        kind: 'Available',
        local: 'Active',
        truncated: false,
        verifySpec: false,
        services: [],
      }
      const partial = { ...active, batchFailed: true }
      house.getReadings
        .mockResolvedValueOnce(active)
        .mockResolvedValueOnce(partial)
        .mockResolvedValue(recovers ? active : partial)
      const { advance, card, show } = await render(device)
      changed()
      await advance(300)
      expect(card().incomplete()).toContain('Local read incomplete')
      await advance(60_000)
      changed()
      await advance(300)
      expect(house.getReadings).toHaveBeenCalledTimes(2)
      await advance(30_000)
      changed()
      await advance(300)
      expect(house.getReadings).toHaveBeenCalledTimes(3)
      expect(!!card().incomplete()).toBe(!recovers)
      if (recovers) show(false)
      await advance(90_000)
      changed()
      await advance(300)
      expect(house.getReadings).toHaveBeenCalledTimes(3)
    }
  )

  it('reports definitely unsent on renewal without a cloud replay', async () => {
    const { write, advance, card } = await render()
    house.fail = 'Unsent'
    house.during = () => session.update((s) => ({ ...s!, revision: 1 }))
    write('Brightness', 50)
    await advance(20_000)
    expect(card().message()).toContain('Nothing sent')
    expect(card().message()).not.toContain('unconfirmed')
    expect(house.sent).toEqual([])
    expect(house.setProperty).not.toHaveBeenCalled()
  })

  describe('with LAN only', () => {
    const start = async (device: Partial<Device> = {}) => {
      house.lanOnly.set(true)
      const view = await render()
      const replace = async () => {
        view.fixture.componentRef.setInput('device', { ...bulb, ...device })
        await view.advance()
        visible.get(view.host)!(true)
        await view.advance()
      }
      if (Object.keys(device).length) {
        house.reads.length = 0
        await replace()
      }
      return { ...view, text: () => view.host.querySelector('article')!.textContent }
    }

    it('controls the bulb even if the cloud calls it offline, and never asks for its LAN setting', async () => {
      const { write, advance, card, open, button, host } = await start({ isOnline: false })
      expect(card().local()).toBe('Active')
      write('Brightness', 20)
      await advance()
      expect(house.sent).toEqual(['local Brightness 20'])
      await open()
      expect(host.querySelectorAll('app-device-thumbnail img')).toHaveLength(0)
      button('Device info')!.click()
      await advance(1000)
      expect(house.readLanControl).not.toHaveBeenCalled()
      const panel = host.querySelector('dialog')!
      expect(panel.querySelector('app-lan-control')).toBeNull()
      expect(panel.querySelector('.device-data')!.textContent).toContain('Local (miIO)')
      expect(button('Send raw command')).toBeUndefined()
      host.querySelector<HTMLElement>('[aria-label="Refresh device"]')!.click()
      await advance()
      expect(TestBed.inject(MiService).getDevice).not.toHaveBeenCalled()
    })

    it('forces one fresh local report after a missed write without repeating it', async () => {
      const { write, advance, card } = await start()
      house.fail = 'Unsent'
      write('Brightness', 50)
      await advance(5000)
      expect(house.getReadings.mock.lastCall).toEqual([bulb, true])
      expect(house.setLight).toHaveBeenCalledOnce()
      expect(card().local()).toBe('Active')
      expect(card().message()).toContain('not sent')
    })

    it('says plainly when the bulb is out of reach, and recovers by itself', async () => {
      const { write, advance, card, text, button } = await start()
      house.home = false
      write('Brightness', 50)
      await advance(20_000)
      expect(house.sent).toEqual([])
      expect(house.setProperty).not.toHaveBeenCalled()
      expect(text()).toContain('Unavailable')
      expect(text()).toContain('Local read failed')
      expect(card().message()).toContain('not sent')
      const reads = house.reads.length
      button('Retry status')!.click()
      await advance()
      expect(house.reads).toHaveLength(reads + 1)
      expect(house.getReadings.mock.lastCall).toEqual([bulb, true])
      house.home = true
      changed()
      await advance(300)
      expect(card().local()).toBe('Active')
      expect(text()).not.toContain('Unavailable')
      expect(house.sent).toEqual([])
    })

    it('refreshes an unreachable bulb in Device info without falling back to the cloud', async () => {
      house.home = false
      const { host, open, button, advance } = await start()
      await open()
      button('Device info')!.click()
      await advance()
      const data = host.querySelector('.device-data')!
      expect(data.textContent).toContain('Unavailable')
      expect(data.textContent).not.toContain('Xiaomi Cloud')
      house.home = true
      host.querySelector<HTMLButtonElement>('[aria-label="Refresh reported values"]')!.click()
      await advance()
      expect(data.textContent).toContain('Local (miIO)')
      expect(house.getReadings).toHaveBeenLastCalledWith(bulb, true)
      expect(house.readLanControl).not.toHaveBeenCalled()
      expect(house.sent).toEqual([])
    })

    for (const device of [{ localControl: false }, { did: 'group.1' }])
      it('reads nothing from another device and says why, ' + JSON.stringify(device), async () => {
        const { text, host, open, button, advance } = await start(device)
        await advance(60_000)
        expect(text()).toContain('Unavailable with LAN only')
        expect(host.querySelector('article [aria-label="Refresh device"]')).toBeNull()
        expect(host.querySelector('article app-lan-control')).toBeNull()
        await open()
        expect(button('Send raw command')).toBeUndefined()
        expect(house.reads).toEqual([])
        expect(house.readLanControl).not.toHaveBeenCalled()
      })
  })

  describe('changing the route', () => {
    it('drops waiting choices and reads each light again', async () => {
      const { write, advance, card, field } = await render()
      const before = card()
      house.during = () => {
        write('Brightness', 70)
        house.lanOnly.set(true)
      }
      write('Brightness', 50)
      await advance(20_000)
      expect(card()).not.toBe(before)
      expect(house.sent).toEqual(['local Brightness 50'])
      expect(house.reads).toEqual(['home', 'home'])
      expect(field('Brightness').row.state).toMatchObject({ value: 50 })
      expect(card().pending()).toBe(false)
      house.home = false
      house.lanOnly.set(false)
      await advance(20_000)
      expect(card().local()).toBe('Standby')
      expect(house.sent).toHaveLength(1)
      write('Brightness', 30)
      await advance(5000)
      expect(house.sent).toEqual(['local Brightness 50', 'cloud Brightness 30'])
    })

    it('never shows a cloud read that finishes after LAN only was chosen', async () => {
      house.home = false
      const { advance, card, host } = await render()
      const read = house.getReadings.getMockImplementation()!
      let finish!: () => void
      house.getReadings.mockImplementationOnce(async () => {
        const late = await read()
        await new Promise<void>((yes) => (finish = yes))
        return late
      })
      card().refresh('manual')
      await advance()
      house.lanOnly.set(true)
      await advance()
      // The last cloud view is not even a placeholder.
      expect(card().view()).toBeNull()
      finish()
      await advance()
      expect(card().readings()).toEqual({ kind: 'LanOnly', local: 'Standby' })
      expect(host.querySelector('article')!.textContent).toContain('Unavailable')
    })
  })

  describe('one layout', () => {
    const old: Layout = [{ key: '2-3', full: true }, { key: '9-9' }, { key: 'Rgb' }, { key: '2-2' }]
    const shared: Layout = [
      { key: 'Temperature', full: true },
      { key: '9-9' },
      { key: 'Rgb' },
      { key: 'Brightness' },
    ]
    const visit = async (view: Awaited<ReturnType<typeof render>>, home: boolean) => {
      house.home = home
      changed()
      await view.advance(300)
      expect(view.card().local()).toBe(home ? 'Active' : 'Standby')
    }

    it('moves an older choice to the shared keys and keeps it across routes', async () => {
      TestBed.inject(Layouts).set(scope, old)
      house.home = false
      const view = await render()
      const shown = [
        ['Temperature', true],
        ['Rgb', false],
        ['Brightness', false],
      ]
      expect(view.shown()).toEqual(shown)
      expect(stored()).toEqual(shared)
      for (const home of [true, false, true]) {
        await visit(view, home)
        expect(view.shown()).toEqual(shown)
        expect(stored()).toEqual(shared)
      }
    })

    it('keeps an empty card empty and the default card default', async () => {
      TestBed.inject(Layouts).set(scope, [])
      const view = await render()
      for (const home of [false, true]) {
        await visit(view, home)
        expect(view.shown()).toEqual([])
        expect(stored()).toEqual([])
      }
      view.fixture.componentInstance.save(null)
      await view.advance()
      const defaults = view.shown()
      expect(defaults.map(([key]) => key)).toEqual(['Rgb', 'Brightness', 'Temperature'])
      for (const home of [false, true]) {
        await visit(view, home)
        expect(view.shown()).toEqual(defaults)
        expect(stored()).toBeNull()
      }
    })

    it('writes nothing for an unchanged Done at home, and keeps keys only the cloud shows', async () => {
      TestBed.inject(Layouts).set(scope, shared)
      const view = await render()
      const write = vi.spyOn(Storage.prototype, 'setItem')
      await view.edit()
      view.button('Done')!.click()
      await view.advance()
      expect(write).not.toHaveBeenCalled()
      await view.edit()
      const tile = view.host.querySelector<HTMLElement>('[data-key="Brightness"]')!
      tile.click()
      await view.advance()
      tile.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true }))
      await view.advance()
      view.button('Done')!.click()
      await view.advance()
      const moved = ['Temperature', '9-9', 'Brightness', 'Rgb']
      expect(stored()!.map(({ key }) => key)).toEqual(moved)
      expect(stored()![0].full).toBe(true)
      await visit(view, false)
      expect(view.shown().map(([key]) => key)).toEqual(['Temperature', 'Brightness', 'Rgb'])
    })

    it('keeps a setting that is off the report for a while', async () => {
      TestBed.inject(Layouts).set(scope, shared)
      const view = await render()
      house.set({ Power: false })
      changed()
      await view.advance(300)
      // Painted as off, in place and at the same width.
      expect(view.shown()).toHaveLength(3)
      view.write('Power', true)
      await view.advance()
      expect(view.shown()[0]).toEqual(['Temperature', true])
      expect(stored()).toEqual(shared)
    })

    it('leaves ambiguous cloud settings on their published keys', async () => {
      house.home = false
      const read = house.getReadings.getMockImplementation()!
      house.getReadings.mockImplementation(async () => {
        const data = structuredClone(await read()) as Extract<Readings, { kind: 'Available' }>
        data.services.push({ ...structuredClone(data.services[0]), siid: 3, label: 'Other' })
        return data
      })
      TestBed.inject(Layouts).set(scope, old)
      const view = await render()
      expect(stored()).toEqual(old)
      expect(view.shown().map(([key]) => key)).toEqual(['2-3', 'Rgb', '2-2'])
    })
  })
})

describe('refreshing local lights', () => {
  const supported = platform.supportsLocalLights
  afterEach(() => {
    platform.supportsLocalLights = supported
    vi.useRealTimers()
  })

  it('polls only eligible native lights and stops with the card', () => {
    vi.useFakeTimers()
    TestBed.configureTestingModule({
      providers: [
        MiService,
        { provide: AuthService, useValue: { session: signal({ id: 1, revision: 0 }) } },
      ],
    })
    const mi = TestBed.inject(MiService)
    const changed = vi.fn()
    platform.supportsLocalLights = true
    const stop = mi.watch(bulb, changed)
    mi.watch({ ...bulb, localControl: false }, changed)
    platform.supportsLocalLights = false
    mi.watch(bulb, changed)
    vi.advanceTimersByTime(30_000)
    stop()
    vi.advanceTimersByTime(60_000)
    expect(changed).toHaveBeenCalledTimes(1)
  })
})
