import { signal } from '@angular/core'
import { By } from '@angular/platform-browser'
import { TestBed } from '@angular/core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MiService } from '../mi.service'
import { DeviceComponent } from './device.component'
import { format } from './device-view'
import { specUrl } from '../platform/spec-url'
import { accessKey, DeviceDetailsComponent } from './device-details.component'
import { platform } from '../platform/platform'
import { ReadQueue } from './read-queue'
import { Layouts } from './layouts'
import { confirmations, confirmWithin, sendWithin } from './device-controls'

// Small synthetic examples of the granted and read-only rows for these models.
// Tests never load device images, published specifications or account data.
const bulb = {
  did: '1',
  model: 'yeelink.light.color5',
  name: 'Desk lamp',
  isOnline: true,
  lanControl: true,
  token: 'dummy-secret',
}
const value = (value: number | boolean | string, choice: string | null = null) => ({
  kind: 'Value',
  value,
  choice,
})
const toggle = { ticket: 'switch', domain: { kind: 'Toggle' } }
const range = { ticket: 'level', domain: { kind: 'Range', min: 1, max: 100, step: 1 } }
const rgb = { ticket: 'color', domain: { kind: 'Rgb' } }
const power = {
  piid: 1,
  hint: 'Power',
  label: 'Switch Status',
  state: value(false),
  control: toggle,
}
const brightness = {
  piid: 2,
  hint: 'Brightness',
  label: 'Brightness',
  unit: 'percentage',
  state: value(64),
  control: range,
}
const color = { piid: 4, hint: 'Rgb', label: 'Color', unit: 'rgb', state: value(16744448) }
const light = {
  siid: 2,
  label: 'Light',
  properties: [{ ...power, state: value(true) }, brightness, color],
}
const available = { kind: 'Available', truncated: false, verifySpec: false }
const snapshot = {
  ...available,
  services: [light],
  lights: [{ field: 'Rgb', state: value(16744448), control: rgb }],
}
const matched = (v: boolean | number, ticket = 'rotated') => ({
  kind: 'Acknowledged',
  pending: false,
  check: { kind: 'Matched', state: value(v), ticket },
})
const lan = { kind: 'Available', enabled: false, ticket: 'lan' }
const command = (kind: string, label: string, aiid: number) => ({
  kind,
  label,
  aiid,
  ticket: label,
  inputs: [],
})
const actionView = (...actions: unknown[]) => ({
  ...available,
  services: [{ siid: 4, label: 'Controls', properties: [], actions }],
})
function pending() {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((yes) => (resolve = yes))
  return { resolve, promise }
}

describe('device cards', () => {
  const visible = new Map<Element, (on: boolean) => void>()
  type Session = { id: number; revision: number; country?: string; profile?: string | null }
  const session = signal<Session>({ id: 1, revision: 0 })
  const mi = {
    sessionId: 1,
    auth: { session, commandWarning: () => signal(false), lanOnly: signal(false) },
    getReadings: vi.fn(),
    readOmitted: vi.fn(),
    getSpec: vi.fn(),
    readLanControl: vi.fn(),
    setProperty: vi.fn(),
    setLight: vi.fn(),
    invokeAction: vi.fn(),
    getDevice: vi.fn(),
    watch: vi.fn(),
  }

  beforeEach(() => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        target?: Element
        constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          this.target = target
          visible.set(target, (on) => this.callback([{ isIntersecting: on }]))
        }
        disconnect() {
          if (this.target) visible.delete(this.target)
        }
      }
    )
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<svg></svg>'))
    TestBed.configureTestingModule({ providers: [ReadQueue, { provide: MiService, useValue: mi }] })
    session.set({ id: 1, revision: 0 })
    localStorage.clear()
    mi.getReadings.mockImplementation(async () => structuredClone(snapshot))
    mi.readLanControl.mockResolvedValue(lan)
    mi.setProperty.mockResolvedValue(matched(true))
    mi.setLight.mockResolvedValue(matched(true))
    mi.invokeAction.mockResolvedValue({ kind: 'Acknowledged' })
    mi.watch.mockReturnValue(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    TestBed.resetTestingModule()
    vi.restoreAllMocks()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
    visible.clear()
  })

  async function render(device = bulb, show = true) {
    const fixture = TestBed.createComponent(DeviceComponent)
    const host: HTMLElement = fixture.nativeElement
    const find = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!
    const button = (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent.includes(label))!
    const settle = async () => {
      await Promise.resolve()
      await fixture.whenStable()
    }
    const replace = async (next: typeof device) => {
      fixture.componentRef.setInput('device', next)
      await settle()
      if (show) visible.get(host)!(true)
      await settle()
    }
    await replace(device)
    const open = async () => {
      find('article [aria-haspopup]').click()
      await settle()
      return host.querySelector<HTMLDialogElement>('dialog[open]')!
    }
    return {
      host,
      fixture,
      find,
      button,
      open,
      settle,
      replace,
      show: (on = true) => visible.get(host)!(on),
    }
  }

  const station = { ...bulb, model: 'new.station.one', lanControl: false }
  const options = [
    { value: 9, label: '暗' },
    { value: 2, label: '亮' },
  ]
  const stationReport = (local: string, ticket: string) => ({
    ...available,
    local,
    services: [
      {
        siid: 71,
        label: 'Station',
        properties: [
          {
            piid: 4,
            label: 'Chime',
            state: value(false),
            control: { ...toggle, setting: true },
          },
          {
            piid: 29,
            label: 'Stage',
            state: value(9, '暗'),
            control: { ticket, setting: true, domain: { kind: 'Choice', options } },
          },
          {
            piid: 37,
            label: 'Level',
            state: value(30),
            unit: 'percentage',
            control: { ...range, setting: true },
          },
        ],
      },
    ],
  })
  for (const gesture of ['toggle', 'choice', 'range'])
    it.each(['panel', 'card'])(`sends generic %s ${gesture} once`, async (surface) => {
      mi.getReadings
        .mockResolvedValueOnce(stationReport('Active', 'local-first'))
        .mockImplementation(async () => stationReport('Standby', 'cloud'))
      mi.setProperty.mockResolvedValue({ kind: 'Unsent' })
      const { host, fixture, open, settle } = await render(station)
      expect(fixture.componentInstance.controls()!.view()).toMatchObject({
        power: undefined,
        defaults: [],
        shortcuts: [{ key: '71-4' }, { key: '71-29' }, { key: '71-37' }],
        facts: [],
        lit: undefined,
      })
      expect(host.querySelector('article [role=switch],article select,article input')).toBeNull()
      if (surface === 'card') {
        fixture.componentInstance.order.set([4, 29, 37].map((id) => ({ key: 'setting-71-' + id })))
        await settle()
      }
      const container = surface === 'card' ? host.querySelector('article')! : await open()
      const select = container.querySelector('select')!
      const slider = container.querySelector<HTMLInputElement>('input[type=range]')!
      expect(container.textContent).toContain('Station · Chime #71.4')
      expect(container.textContent).not.toContain('Apply')
      expect(select.title).toBe('暗')
      select.focus()
      change(select, '2')
      slider.focus()
      move(slider, 40)
      expect(mi.setProperty).not.toHaveBeenCalled()
      if (gesture === 'range') {
        press(slider)
        move(slider, 35)
        move(slider, 40)
        expect(mi.setProperty).not.toHaveBeenCalled()
        change(slider, '40')
        change(slider, '45')
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 37, 'level', 40)
      } else if (gesture === 'toggle') {
        const toggle = container.querySelector<HTMLButtonElement>('[role=switch]')!
        toggle.click()
        toggle.click()
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 4, 'switch', true)
      } else {
        press(select)
        change(select, '2')
        change(select, '9')
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 29, 'local-first', 2)
      }
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      // A late change without a new press cannot consume the replacement grant.
      change(select, '2')
      await settle()
      expect(mi.setProperty).toHaveBeenCalledTimes(1)
    })

  it.each(['toggle', 'space', 'range', 'arrow', 'select'])(
    'keeps focus and drops a generic gesture spanning a new report (%s)',
    async (gesture) => {
      mi.getReadings.mockImplementation(async () => stationReport('Active', 'current'))
      const { open, fixture, settle, host } = await render(station)
      document.body.append(host)
      const panel = await open()
      const selector =
        gesture === 'select'
          ? 'select'
          : gesture === 'toggle' || gesture === 'space'
            ? '[role=switch]'
            : 'input[type=range]'
      const el = panel.querySelector<HTMLInputElement>(selector)!
      el.focus()
      const key = gesture === 'space' ? ' ' : 'ArrowRight'
      if (gesture === 'arrow' || gesture === 'space')
        el.dispatchEvent(new KeyboardEvent('keydown', { key }))
      else press(el)
      if (gesture === 'range' || gesture === 'arrow') move(el, 43)
      for (let i = 0; i < 3; i++) {
        fixture.componentInstance.controls()!.refresh('manual')
        await settle()
        expect(panel.querySelector(selector)).toBe(el)
        expect(document.activeElement).toBe(el)
      }
      if (gesture === 'arrow' || gesture === 'space')
        el.dispatchEvent(new KeyboardEvent('keyup', { key }))
      if (gesture === 'toggle' || gesture === 'space') el.click()
      else change(el, gesture === 'select' ? '2' : '43')
      expect(mi.setProperty).not.toHaveBeenCalled()
      const select = panel.querySelector('select')!
      press(select)
      change(select, '2')
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 29, 'current', 2)
    }
  )

  it('lets the panel scroll over a focused generic slider without editing it', async () => {
    mi.getReadings.mockResolvedValue(stationReport('Active', 't'))
    const { open, host } = await render(station)
    document.body.append(host)
    const slider = (await open()).querySelector<HTMLInputElement>('input[type=range]')!
    slider.focus()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const event = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true })
    slider.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(slider.value).toBe('30')
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it.each(['away', 'refocused', 'held', 'released', 'pointer', 'fresh'])(
    'scopes a generic switch press across focus changes (%s)',
    async (pressKind) => {
      mi.getReadings.mockImplementation(async () => stationReport('Active', 't'))
      const { open, fixture, settle, host } = await render(station)
      document.body.append(host)
      const panel = await open()
      const toggle = panel.querySelector<HTMLButtonElement>('[role=switch]')!
      const other = panel.querySelector('select')!
      const space = (target: HTMLElement, type: string) =>
        target.dispatchEvent(
          new KeyboardEvent(type, { key: ' ', code: 'Space', bubbles: true, cancelable: true })
        )
      toggle.focus()
      if (pressKind === 'pointer') press(toggle)
      else space(toggle, 'keydown')
      if (pressKind === 'released') space(toggle, 'keyup')
      if (pressKind === 'fresh') {
        if (space(toggle, 'keyup')) toggle.click()
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 4, 'switch', true)
        return
      }
      if (pressKind !== 'held') other.focus()
      if (pressKind === 'away') space(other, 'keyup')
      const card = fixture.componentInstance.controls()!
      const next = stationReport('Active', 'next')
      next.services[0].properties[0].control.ticket = 'fresh'
      mi.getReadings.mockResolvedValueOnce(next)
      card.refresh('renew')
      await expect.poll(() => card.busy()).toBe(false)
      await settle()
      expect(panel.querySelector('[role=switch]')).toBe(toggle)
      if (pressKind === 'held' || pressKind === 'refocused') {
        toggle.focus()
        // A button normally clicks on Space release unless keyup is cancelled.
        if (space(toggle, 'keyup')) toggle.click()
      } else if (pressKind === 'released' || pressKind === 'pointer') {
        // Losing focus after keyup or during a pointer press cannot make
        // a delayed click current.
        toggle.click()
      }
      expect(mi.setProperty).not.toHaveBeenCalled()
      // Independent assistive activation, with no new key or pointer event.
      toggle.click()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 4, 'fresh', true)
    }
  )

  it.each(['inside', 'outside', 'cancel', 'other pointer'])(
    'handles a generic switch released %s before a new report',
    async (release) => {
      mi.getReadings.mockImplementation(async () => stationReport('Active', 't'))
      const { open, fixture, settle, host } = await render(station)
      document.body.append(host)
      const toggle = (await open()).querySelector<HTMLButtonElement>('[role=switch]')!
      press(toggle)
      const target = release === 'inside' ? toggle : document.body
      target.dispatchEvent(
        new PointerEvent(release === 'cancel' ? 'pointercancel' : 'pointerup', {
          pointerId: release === 'other pointer' ? 2 : 1,
          bubbles: true,
        })
      )
      const card = fixture.componentInstance.controls()!
      const next = stationReport('Active', 'next')
      next.services[0].properties[0].control.ticket = 'fresh'
      mi.getReadings.mockResolvedValueOnce(next)
      card.refresh('renew')
      await expect.poll(() => card.busy()).toBe(false)
      await settle()
      // A click with no new press is independent only after an abandoned press.
      toggle.click()
      if (release === 'outside' || release === 'cancel')
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 4, 'fresh', true)
      else expect(mi.setProperty).not.toHaveBeenCalled()
    }
  )

  it('keeps a short generic poll visually steady but disabled', async () => {
    mi.getReadings.mockImplementation(async () => stationReport('Active', 't'))
    const { open, fixture, settle } = await render(station)
    const panel = await open()
    const toggle = panel.querySelector<HTMLButtonElement>('[role=switch]')!
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const wait = pending()
    mi.getReadings.mockReturnValueOnce(wait.promise)
    fixture.componentInstance.controls()!.refresh('renew')
    await settle()
    expect(toggle.getAttribute('aria-disabled')).toBe('true')
    expect(panel.querySelector('app-property-control.opacity-60')).toBeNull()
    await vi.advanceTimersByTimeAsync(300)
    await settle()
    expect(panel.querySelector('app-property-control.opacity-60')).not.toBeNull()
    expect(toggle.getAttribute('aria-disabled')).toBe('true')
    wait.resolve(stationReport('Active', 'next'))
    await vi.advanceTimersByTimeAsync(0)
    await settle()
    expect(toggle.getAttribute('aria-disabled')).toBe('false')
    expect(panel.querySelector('app-property-control.opacity-60')).toBeNull()
  })

  it.each(['send', 'poll'])('explains a blocked generic activation during a %s', async (task) => {
    mi.getReadings.mockImplementation(async () => stationReport('Active', 't'))
    const { open, fixture, settle } = await render(station)
    const panel = await open()
    const toggle = panel.querySelector<HTMLButtonElement>('[role=switch]')!
    const wait = pending()
    if (task === 'send') {
      mi.setProperty.mockReturnValueOnce(wait.promise)
      toggle.click()
    } else {
      mi.getReadings.mockReturnValueOnce(wait.promise)
      fixture.componentInstance.controls()!.refresh('renew')
    }
    await settle()
    for (const control of panel.querySelectorAll('app-property-control :is(input,select,button)'))
      expect(control.getAttribute('aria-disabled')).toBe('true')
    expect(panel.textContent).not.toContain('Device busy')
    toggle.click()
    await settle()
    expect(panel.textContent).toContain('Device busy')
    wait.resolve(task === 'send' ? { kind: 'Unknown' } : stationReport('Active', 'next'))
    await expect.poll(() => toggle.getAttribute('aria-disabled')).toBe('false')
    await settle()
    expect(panel.textContent).toContain('Device was busy. Last change not sent.')
    if (task === 'send') expect(panel.textContent).toContain('Delivery uncertain')
    expect(mi.setProperty).toHaveBeenCalledTimes(task === 'send' ? 1 : 0)
  })

  it.each(['Volume', 'Mode', 'Speed'])(
    'preserves the %s fact when its setting is in the panel',
    async (hint) => {
      const report = (editable: boolean) => ({
        ...available,
        services: [
          {
            siid: 71,
            label: 'Station',
            properties: [
              {
                piid: 37,
                hint,
                label: 'Level',
                state: value(30),
                unit: 'percentage',
                control: editable ? { ...range, setting: true } : undefined,
              },
            ],
          },
        ],
      })
      mi.getReadings.mockResolvedValueOnce(report(false)).mockResolvedValue(report(true))
      const { host, fixture, settle, open } = await render(station)
      const fact = () => host.querySelector('article dl')?.textContent
      const before = fact()
      expect(before).toContain('30%')
      fixture.componentInstance.controls()!.refresh('manual')
      await settle()
      expect(fact()).toBe(before)
      expect(host.querySelector('article input')).toBeNull()
      expect(fixture.componentInstance.controls()!.view()!.defaults).toEqual([])
      expect((await open()).querySelector('input[aria-label*="#71.37"]')).not.toBeNull()
    }
  )

  it.each(['Active', 'Standby'])('previews the card’s reported route (%s)', async (local) => {
    mi.getReadings.mockResolvedValue(stationReport(local, 'list'))
    const { open, button, settle, find } = await render(station)
    await open()
    button('Edit card').click()
    await settle()
    expect(find('.shortcut-preview .device-opener .secondary').textContent).toBe(
      local === 'Active' ? 'Local' : 'Xiaomi Cloud'
    )
  })

  it('pins only the selected address and resolves it against the current device report', async () => {
    vi.stubGlobal('localStorage', new Storage())
    const layouts = TestBed.inject(Layouts)
    layouts.keep(['profile-a'])
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const device = { ...station, did: 'station-41', name: 'Garden' }
    const report = (ticket?: string) => ({
      ...available,
      local: ticket === 'first' ? 'Active' : 'Standby',
      services: [4, 5].map((siid) => ({
        siid,
        label: 'Station',
        properties: [1, 2].map((piid) => ({
          piid,
          label: 'Alert',
          state: value(false),
          control:
            siid === 5 && piid === 2 && !ticket
              ? undefined
              : { ...toggle, setting: true, vendor: true, ticket: ticket + '-' + siid + piid },
        })),
      })),
    })
    mi.getReadings.mockResolvedValue(report('first'))
    mi.setProperty.mockResolvedValue({ kind: 'Unsent' })
    const { open, button, settle, fixture, find, host } = await render(device)
    const panel = await open()
    button('Edit card').click()
    await settle()
    button('Choose shortcuts').click()
    await settle()
    const checks = Array.from(panel.querySelectorAll<HTMLButtonElement>('[role=checkbox]'))
    const labels = ['4.1', '4.2', '5.1', '5.2'].map(
      (address) => 'Vendor · Station ' + address[0] + ' · Alert #' + address
    )
    expect(checks.map((check) => check.getAttribute('aria-label'))).toEqual(labels)
    checks[3].click()
    await settle()
    const preview = find('.layout-pick')
    expect(preview.textContent).toContain(labels[3])
    expect(panel.querySelector('app-property-control')).toBeNull()
    preview.click()
    await settle()
    button('Full width').click()
    await settle()
    button('Done').click()
    await settle()
    const pinned = () => find('article [role=switch]')
    expect(pinned().getAttribute('aria-label')).toBe(labels[3] + ' · Garden')
    expect(host.querySelectorAll('article [role=switch]')).toHaveLength(1)
    const saved = [{ key: 'setting-5-2', full: true }]
    const restarted = new Layouts()
    restarted.keep(['profile-a', 'profile-b'])
    const scope = {
      profile: 'profile-a',
      country: 'de',
      did: device.did,
      model: device.model,
      group: false,
    }
    expect(restarted.get(scope)).toEqual(saved)
    for (const other of [{ country: 'us' }, { profile: 'profile-b' }, { did: 'other' }])
      expect(restarted.get({ ...scope, ...other })).toBeNull()
    expect(localStorage.getItem('card-layouts-v1:profile-a')).not.toMatch(
      /Station|Alert|Garden|first|station-41|dummy-secret/
    )

    const card = fixture.componentInstance.controls()!
    const old = card.onCard()[0].field
    mi.getReadings.mockResolvedValueOnce(report('peer'))
    const peer = await render({ ...device, did: 'other' })
    expect(peer.find('article [role=switch]')).toBeNull()
    peer.fixture.componentInstance.controls()!.write(old, true)
    const refresh = async (ticket?: string) => {
      mi.getReadings.mockResolvedValue(report(ticket))
      card.refresh('manual')
      await settle()
    }
    press(pinned())
    await refresh('cloud')
    pinned().click()
    await refresh()
    expect(pinned()).toBeNull()
    expect(fixture.componentInstance.order()).toEqual(saved)
    await refresh('fresh')
    card.write(old, true)
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(pinned().closest('.full')).not.toBeNull()
    pinned().click()
    pinned().click()
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 5, 2, 'fresh-52', true)
  })

  it('keeps measurements and does not turn legacy layout keys into generic pins', async () => {
    const report = stationReport('Active', 'first')
    mi.getReadings.mockResolvedValue({
      ...report,
      services: [
        ...report.services,
        {
          siid: 6,
          label: 'Sensors',
          properties: [{ piid: 1, hint: 'Measurement', label: 'Depth', state: value(12) }],
        },
      ],
    })
    const { host, fixture, settle } = await render(station)
    expect(host.querySelector('article dl')?.textContent).toContain('Depth')
    fixture.componentInstance.order.set([{ key: '71-4' }])
    await settle()
    expect(host.querySelector('article [role=switch]')).toBeNull()
  })

  it('distinguishes repeated vendor property names by service and field ID', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      services: ['extra service', 'custom service'].map((label, i) => ({
        siid: 4 + i,
        label,
        properties: [
          {
            piid: 1,
            label: 'a',
            format: 'bool',
            unit: null,
            state: value(false),
            control: { ...toggle, setting: true, vendor: true, ticket: 'ticket-' + i },
          },
        ],
      })),
    })
    mi.setProperty.mockResolvedValue({ kind: 'Unsent' })
    const { open, settle } = await render(station)
    const panel = await open()
    const switches = panel.querySelectorAll<HTMLButtonElement>('[role=switch]')
    const labels = ['Vendor · Extra service · a #4.1', 'Vendor · Custom service · a #5.1']
    expect(Array.from(switches, (button) => button.textContent.trim())).toEqual(labels)
    expect(Array.from(switches, (button) => button.getAttribute('aria-label'))).toEqual(labels)
    expect(panel.textContent).not.toContain('Apply')
    switches[1].click()
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 5, 1, 'ticket-1', true)
  })

  it('spaces machine names only in setting captions and keeps the published labels', async () => {
    const report = stationReport('Active', 'list')
    const service = report.services[0]
    service.label = 'custom-router'
    service.properties[0].label = 'router led status'
    service.properties[1].label = 'Wi-Fi Mode'
    service.properties[2].label = 'level-2'
    mi.getReadings.mockResolvedValue(report)
    const { open, fixture } = await render(station)
    const panel = await open()
    const name = 'Custom router · Router led status #71.4'
    expect(panel.querySelector('[role=switch]')?.getAttribute('aria-label')).toBe(name)
    expect(panel.textContent).toContain(name)
    expect(panel.textContent).toContain('Wi-Fi Mode #71.29')
    expect(panel.textContent).toContain('level-2 #71.37')
    const original = fixture.componentInstance.controls()!.reported()!.snapshot.services[0]
    expect(original.label).toBe('custom-router')
    expect(original.properties[0].label).toBe('router led status')
  })

  it.each(['toggle', 'choice', 'number'])(
    'commits a vendor %s via the common editor once',
    async (kind) => {
      const dense = kind === 'number'
      const choice = kind === 'choice'
      const device = { ...station, model: dense ? '090615.light.cx20' : 'dreame.vacuum.p2140' }
      const siid = dense || choice ? 4 : 5
      const piid = dense ? 19 : choice ? 11 : 1
      const label = dense ? 'breathdelay' : choice ? 'break-point-restart' : '使能'
      const service = dense ? 'setmode' : choice ? '扫地机扩展功能协议' : '勿扰设置'
      const domain = dense
        ? { kind: 'Range', min: 0, max: 1180, step: 1 }
        : choice
          ? {
              kind: 'Choice',
              options: [
                { value: 0, label: '关闭' },
                { value: 1, label: '打开' },
              ],
            }
          : { kind: 'Toggle' }
      const report = (ticket: string) => ({
        ...available,
        services: [
          {
            label: service,
            siid,
            properties: [
              {
                label,
                piid,
                state: value(dense || choice ? 0 : true),
                unit: dense ? 'seconds' : null,
                control: {
                  setting: true,
                  vendor: true,
                  ticket,
                  domain,
                },
              },
            ],
          },
        ],
      })
      mi.getReadings.mockResolvedValueOnce(report('old')).mockResolvedValue(report('fresh'))
      mi.setProperty.mockResolvedValue({ kind: 'Unsent' })
      const { host, open, fixture, settle } = await render(device)
      expect(host.querySelector('article [role=switch],article select,article input')).toBeNull()
      const panel = await open()
      const caption = choice ? 'Break point restart' : label
      expect(panel.textContent).toContain(`Vendor · ${service} · ${caption} #${siid}.${piid}`)
      expect(panel.textContent).not.toContain('Apply')
      const editor = () =>
        panel.querySelector<HTMLInputElement>(
          dense ? 'input[inputmode=numeric]' : choice ? 'select' : '[role=switch]'
        )!
      const old = editor()
      old.focus()
      if (dense || choice) {
        change(old, '1')
        press(old)
      }
      fixture.componentInstance.controls()!.refresh('manual')
      await settle()
      if (dense || choice) change(old, '1')
      expect(mi.setProperty).not.toHaveBeenCalled()
      const current = editor()
      if (dense) {
        current.focus()
        current.value = '1001'
        current.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
        current.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        )
        change(current, '1001')
      } else if (choice) {
        press(current)
        change(current, '1')
        change(current, '1')
      } else {
        current.click()
        current.click()
      }
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(
        device,
        siid,
        piid,
        'fresh',
        dense ? 1001 : choice ? 1 : false
      )
      await settle()
    }
  )

  function numericReport(max: number, min: number, step: number, unit: string | null) {
    let reported = min + step
    mi.getReadings.mockImplementation(async () => ({
      ...available,
      services: [
        {
          siid: 71,
          label: 'Station',
          properties: [
            {
              piid: 41,
              label: 'Delay',
              unit,
              state: value(reported),
              control: {
                setting: true,
                ticket: 'exact',
                domain: { kind: 'Range', min, max, step },
              },
            },
          ],
        },
      ],
    }))
    mi.setProperty.mockImplementation(async (_device, _s, _p, _t, next) => {
      reported = next
      return matched(next)
    })
  }

  async function dense(max = 10_003, min = 3, step = 5, unit: string | null = 'second') {
    numericReport(max, min, step, unit)
    const page = await render(station)
    const panel = await page.open()
    const input = panel.querySelector<HTMLInputElement>('input[enterkeyhint=done]')!
    const type = (text: string, inputType = 'insertText') => {
      input.value = text
      input.dispatchEvent(new InputEvent('input', { inputType, bubbles: true }))
    }
    const key = (key: string, isComposing = false) =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true })
      )
    return { ...page, panel, input, type, key }
  }

  it.each([
    [-23, -15, 1, '-21', 'text'],
    [-0.25, 0.75, 0.5, '-0.250', 'text'],
    [16, 31, 0.5, '17.0', 'decimal'],
    [5, 35, 0.1, '5.3', 'decimal'],
    [2, 655352, 0.012, '2.036', 'decimal'],
  ] as const)(
    'commits a grid starting at %s as an exact number',
    async (min, max, step, text, mode) => {
      const { input, type, key, settle } = await dense(max, min, step, 'celsius')
      expect(input.getAttribute('inputmode')).toBe(mode)
      input.focus()
      type(text)
      key('Enter')
      await settle()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 41, 'exact', Number(text))
      expect(input.value).toBe(String(Number(text)))
    }
  )

  it.each([
    [-23, -15, 1, '-20'],
    [-0.25, 0.75, 0.5, '-0.25'],
    [2, 655352, 0.012, '2.036'],
  ] as const)(
    'sends a pinned setting starting at %s exactly once',
    async (min, max, step, text) => {
      numericReport(max, min, step, 'celsius')
      const { host, fixture, settle } = await render(station)
      fixture.componentInstance.order.set([{ key: 'setting-71-41' }])
      await settle()
      const input = host.querySelector<HTMLInputElement>('article input[enterkeyhint=done]')!
      input.focus()
      input.value = text
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await settle()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 41, 'exact', Number(text))
      expect(mi.invokeAction).not.toHaveBeenCalled()
    }
  )

  it('uses a full-width inert preview and a pointer Set for a decimal comma', async () => {
    numericReport(30, 0, 0.1, 'celsius')
    const { host, fixture, open, button, settle } = await render(station)
    fixture.componentInstance.order.set([{ key: 'setting-71-41' }])
    await settle()
    const input = host.querySelector<HTMLInputElement>('article input[enterkeyhint=done]')!
    const tile = input.closest('.full')!
    const set = tile.querySelector<HTMLButtonElement>('button')!
    input.focus()
    for (const text of ['1,000', ' 23,4 ']) {
      input.value = text
      input.dispatchEvent(new InputEvent('input', { bubbles: true }))
      await settle()
      expect(set.dispatchEvent(new PointerEvent('pointerdown', { cancelable: true }))).toBe(false)
      set.click()
      if (text === '1,000') expect(mi.setProperty).not.toHaveBeenCalled()
    }
    set.click()
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 41, 'exact', 23.4)
    const dialog = await open()
    button('Edit card').click()
    await settle()
    const preview = dialog.querySelector('.layout-pick.full')!
    expect(preview.textContent).toContain('Set')
    expect(preview.querySelector('input, button, .level-track')).toBeNull()
  })

  it.each(['stays away', 'comes into view', 'hides', 'fails'])(
    'answers one status request offscreen without automatic reads (card %s)',
    async (outcome) => {
      const { fixture, show, settle } = await render()
      const card = fixture.componentInstance.controls()!
      show(false)
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
      mi.getReadings.mockClear()
      mi.readLanControl.mockClear()
      const reply = pending()
      mi.getReadings.mockReturnValueOnce(reply.promise)
      fixture.componentInstance.retryCommandStatus()
      fixture.componentInstance.retryCommandStatus()
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
      if (outcome === 'comes into view') show()
      if (outcome === 'hides') card.hidden()
      reply.resolve(outcome === 'fails' ? null : structuredClone(snapshot))
      await settle()
      expect(card.working()).toBe(false)
      const seen = outcome === 'comes into view'
      if (outcome === 'stays away') expect(card.readings()?.kind).toBe('Available')
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      window.dispatchEvent(new Event('focus'))
      await settle()
      if (seen) expect(mi.getReadings.mock.calls.length).toBeGreaterThan(1)
      else {
        expect(mi.getReadings).toHaveBeenCalledTimes(1)
        expect(mi.readLanControl).not.toHaveBeenCalled()
        show()
        await settle()
        expect(mi.getReadings).toHaveBeenCalledTimes(2)
      }
    }
  )

  it('explains an invalid integer and a blocked Set without sending', async () => {
    const { input, type, fixture, panel, settle } = await dense()
    type('4')
    await settle()
    expect(input.labels![0].textContent).toContain('Check the range and step')
    expect(input.labels![0].textContent).not.toContain('decimals')
    const wait = pending()
    mi.getReadings.mockReturnValueOnce(wait.promise)
    const card = fixture.componentInstance.controls()!
    const report = card.readings()
    card.refresh('manual')
    await settle()
    panel.querySelector<HTMLButtonElement>('button[aria-label^="Set "]')!.click()
    await settle()
    expect(panel.textContent).toContain('Device busy')
    wait.resolve(report)
    await settle()
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('handles a decimal origin even with a whole step', async () => {
    const { input, type, key, settle } = await dense(3.5, 0.5, 1)
    type('2')
    await settle()
    expect(input.labels![0].textContent).toContain('Use a dot')
    type('2,5')
    key('Enter')
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 41, 'exact', 2.5)
  })

  it('rejects off-grid, rounded and incomplete decimal drafts without snapping', async () => {
    const { input, type, key, settle, fixture } = await dense(0.75, -0.25, 0.5)
    input.focus()
    for (const text of [
      '-',
      '--0.25',
      '0.',
      '0',
      '0.5',
      '0,7,5',
      '75e-2',
      '-0.75',
      '1.25',
      '0.75000000000000001',
    ]) {
      type(text)
      key('Enter')
      await settle()
      expect(input.getAttribute('aria-invalid')).toBe('true')
    }
    type('0.2500')
    key('Enter')
    type('-0.')
    fixture.componentInstance.controls()!.refresh('manual')
    await settle()
    type('75')
    key('Enter')
    await settle()
    expect(input.readOnly).toBe(true)
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it.each([256, 257])('chooses an exact editor by interval count (%i)', async (count) => {
    const { panel, input } = await dense(3 + 5 * count)
    expect(!!input).toBe(count > 256)
    expect(!!panel.querySelector('input[type=range]')).toBe(count === 256)
  })

  it.each([0, 1])(
    'keeps a unitless uint32 word from %i read-only even with a grant',
    async (min) => {
      const { panel, fixture } = await dense(4_294_967_295, min, 1, null)
      expect(panel.textContent).toContain('Delay')
      expect(panel.querySelector('input')).toBeNull()
      const card = fixture.componentInstance.controls()!
      card.write(card.view()!.sections[0].fields[0], 11)
      expect(mi.setProperty).not.toHaveBeenCalled()
    }
  )

  it.each(['ms', 'weeks'])('sends the displayed %s value without scaling', async (unit) => {
    const { input, panel, key, type, settle } = await dense(1003, 3, 1, unit)
    expect(panel.textContent).toContain('1003 ' + unit)
    input.focus()
    type('25')
    key('Enter')
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 41, 'exact', 25)
  })

  it('uses the same unit spellings in reports and omits an unverified percent scale', () => {
    const row = (unit: string, value: number) => ({
      piid: 4,
      label: 'Reading',
      unit,
      format: 'uint16',
      state: { kind: 'Value' as const, value, choice: null },
    })
    for (const [unit, suffix] of [
      ['seconds', ' s'],
      ['arcdegrees', '°'],
      ['mg/m3', ' mg/m³'],
    ])
      expect(format(row(unit, 5))).toBe('5' + suffix)
    for (const unit of ['percentage', '%']) expect(format(row(unit, 1023), true)).toBe('1023')
  })

  it('keeps an explicit seconds scale even at the uint32 maximum', async () => {
    const { input, panel } = await dense(4_294_967_295, 0, 1, 'seconds')
    expect(input.value).toBe('1')
    expect(panel.textContent).toContain('4294967295')
  })

  it.each([
    ['3', 'Enter'],
    ['10003', 'Done'],
    ['6783', 'paste'],
  ])('round-trips an exact generic range value %s on %s once', async (text, via) => {
    const { panel, input, key, type, settle } = await dense()
    expect(input.value).toBe('8')
    expect(panel.textContent).toContain('10003')
    expect(panel.textContent).toContain('step 5')
    expect(panel.textContent).toContain(' s')
    expect(input.dispatchEvent(new PointerEvent('pointerdown', { cancelable: true }))).toBe(true)
    input.focus()
    input.dispatchEvent(new Event('compositionstart'))
    type('18')
    change(input, '18')
    input.dispatchEvent(new Event('compositionend'))
    type('6')
    type(text, via === 'paste' ? 'insertFromPaste' : 'insertText')
    key('Enter', true)
    expect(mi.setProperty).not.toHaveBeenCalled()
    if (via === 'Done')
      input.dispatchEvent(
        new InputEvent('beforeinput', { inputType: 'insertLineBreak', cancelable: true })
      )
    else key('Enter')
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
    change(input, text)
    input.dispatchEvent(new Event('blur'))
    await settle()
    await expect.poll(() => input.value).toBe(text)
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 41, 'exact', Number(text))
  })

  it('restores an exact entry on blur without sending even a valid prefix', async () => {
    const { input, type, settle } = await dense()
    type('13')
    change(input, '13')
    input.dispatchEvent(new Event('blur'))
    await settle()
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(input.value).toBe('8')
    expect(input.getAttribute('enterkeyhint')).toBe('done')
    expect(input.labels?.[0].textContent).toContain('Enter or Done')
  })

  it.each(['key', 'paste', 'beforeinput', 'compositionstart', 'input', 'mid-edit', 'mid-IME'])(
    'blocks an exact suffix after interrupted %s until Escape or blur',
    async (via) => {
      const { input, panel, type, key, fixture, settle } = await dense()
      const card = fixture.componentInstance.controls()!
      const wait = pending()
      const next = structuredClone(card.readings())!
      if (next.kind !== 'Available') throw Error('missing report')
      const property = next.services[0].properties[0]
      property.control!.ticket = 'fresh'
      property.state = { kind: 'Value', value: 18, choice: null }
      mi.getReadings.mockReturnValueOnce(wait.promise)
      input.focus()
      if (via === 'mid-edit') type('1')
      if (via === 'mid-IME') input.dispatchEvent(new Event('compositionstart'))
      card.refresh('renew')
      await settle()
      expect(input.getAttribute('aria-disabled')).toBe('true')
      if (via === 'key') key('1')
      else if (via === 'input') type('1')
      else if (!via.startsWith('mid-'))
        input.dispatchEvent(new InputEvent(via, { inputType: 'insertText', cancelable: true }))
      wait.resolve(next)
      await expect.poll(() => card.busy()).toBe(false)
      await settle()
      expect(panel.querySelector('input[inputmode=numeric]')).toBe(input)
      if (via === 'compositionstart' || via === 'mid-IME')
        input.dispatchEvent(new Event('compositionend'))
      type('23')
      key('Enter')
      await settle()
      expect(mi.setProperty).not.toHaveBeenCalled()
      expect(input.value).toBe('18')
      expect(panel.textContent).toContain('Entry interrupted')
      if (via === 'key') input.dispatchEvent(new Event('blur'))
      else expect(key('Escape')).toBe(false)
      await settle()
      expect(panel.open).toBe(true)
      expect(panel.textContent).not.toContain('Entry interrupted')
      type('123')
      key('Enter')
      input.dispatchEvent(new Event('blur'))
      await settle()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 41, 'fresh', 123)
    }
  )

  it('rejects invalid exact entries and cancels on Escape or a replacement report', async () => {
    const { input, key, type, fixture, panel, settle } = await dense()
    input.focus()
    for (const text of ['', '-2', '10008', '10', '8.5', '3e2', '9x', '3 3', '9007199254740993']) {
      type(text)
      key('Enter')
      await settle()
      expect(input.getAttribute('aria-invalid')).toBe('true')
    }
    type('8')
    key('Enter')
    type('998')
    key('Escape')
    expect(input.value).toBe('8')
    expect(panel.open).toBe(true)
    type('123')
    fixture.componentInstance.controls()!.refresh('manual')
    await settle()
    expect(input.value).toBe('8')
    change(input, '123')
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('keeps More readings open across a row refresh with only the new values', async () => {
    const report = (hours: number) => ({
      ...available,
      services: [
        light,
        {
          siid: 71,
          label: 'Station',
          properties: [
            { piid: 8, detail: 'ReadOnly', label: 'Time', state: value(hours), unit: 'hours' },
          ],
        },
      ],
    })
    mi.getReadings.mockResolvedValue(report(23))
    const { open, replace, settle } = await render()
    const panel = await open()
    const details = () => panel.querySelector<HTMLDetailsElement>('details.device-report')!
    expect(details().querySelector('summary')!.textContent).toContain('More readings')
    details().open = true
    details().dispatchEvent(new Event('toggle'))
    await settle()
    const status = pending()
    mi.getReadings.mockReturnValueOnce(status.promise)
    const next = { ...bulb, rowRef: 'new' }
    await replace(next)
    expect(panel.textContent).not.toContain('23')
    status.resolve(report(12))
    await settle()
    await expect.poll(() => details()?.textContent).toContain('12')
    expect(details().open).toBe(true)
    await replace({ ...bulb, model: 'different' })
    expect(panel.open).toBe(false)
    expect((await open()).querySelector<HTMLDetailsElement>('details.device-report')!.open).toBe(
      false
    )
  })

  it('keeps extra readings in the panel, grouped by service and separate from shortcuts', async () => {
    const reading = { piid: 8, detail: 'ReadOnly', label: '余量', state: value(0), unit: 'hours' }
    mi.getReadings.mockResolvedValue({
      ...available,
      batchFailed: true,
      services: [
        {
          siid: 71,
          label: 'Station',
          properties: [
            reading,
            {
              ...reading,
              piid: 19,
              label: 'Water',
              unit: 'celsius',
              state: value(23.399999618530273),
            },
            { piid: 2, detail: 'Choice', label: '阶段', state: value(9, '静音') },
            { piid: 5, detail: 'Range', label: 'Level', state: value(0), unit: 'percentage' },
            { piid: 14, label: 'Private', state: value('secret') },
            { piid: 15, label: 'Missing', state: { kind: 'Unavailable' } },
            { ...reading, piid: 10, hint: 'Measurement', label: 'Specialized' },
          ],
        },
        {
          siid: 4,
          label: 'Station',
          properties: [{ ...reading, detail: 'Toggle', state: value(false), unit: null }],
        },
      ],
    })
    const { host, fixture, open, settle, button } = await render({
      ...bulb,
      model: 'new.station.one',
    })
    const card = fixture.componentInstance.controls()!
    expect(card.view()).toMatchObject({
      power: undefined,
      shortcuts: [],
      defaults: [],
      lit: undefined,
    })
    expect(host.querySelector('article')!.textContent).not.toContain('余量')
    const panel = await open()
    const details = panel.querySelector('details')!
    expect(details).not.toBeNull()
    expect(details.open).toBe(false)
    details.querySelector('summary')!.click()
    await settle()
    expect(details.open).toBe(true)
    const text = details.textContent
    for (const expected of [
      '71.8',
      '4.8',
      '0 h',
      '0%',
      '静音',
      'false',
      'No control available now',
      '23.399999618530273 °C',
    ])
      expect(text).toContain(expected)
    for (const hidden of ['secret', 'Missing', 'Specialized']) expect(text).not.toContain(hidden)
    expect(details.querySelectorAll('section')).toHaveLength(2)
    expect(details.querySelector('input,button,select,[role=switch]')).toBeNull()
    expect(mi.getSpec).not.toHaveBeenCalled()
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
    expect(mi.setProperty).not.toHaveBeenCalled()
    card.stale.set(true)
    await settle()
    expect(panel.querySelector('details')).toBeNull()
    card.stale.set(false)
    await settle()
    button('Device info').click()
    await settle()
    const preview = panel.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Diagnostic summary"]'
    )!
    expect(preview.value).not.toMatch(/余量|Station|71\.8|静音|secret/)
  })

  it('keeps unverified extra readings out of the panel', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      verifySpec: true,
      services: [
        {
          siid: 4,
          label: 'Service',
          properties: [{ piid: 1, detail: 'Toggle', label: 'Unverified', state: value(true) }],
        },
      ],
    })
    const { open } = await render({ ...bulb, model: 'new.station.one' })
    const panel = await open()
    expect(panel.textContent).not.toContain('Unverified')
    expect(panel.textContent).toContain('Refresh to verify')
  })

  it('reads again when cache clearing invalidates a read in flight', async () => {
    const slow = pending()
    mi.getReadings.mockReturnValueOnce(slow.promise)
    const { fixture, settle, host } = await render()
    fixture.componentInstance.controls()!.reload()
    slow.resolve({ kind: 'Stale' })
    await settle()
    await expect.poll(() => mi.getReadings.mock.calls.length).toBe(2)
    await settle()
    expect(host.querySelector('article input[type=range]')).not.toBeNull()
  })

  for (const summary of [false, true]) {
    it('names both channels on read-only cards and details, summary=' + summary, async () => {
      const services = ['Left', 'Right'].map((label, i) => ({
        label,
        siid: 2 + i,
        properties: [
          { ...power, control: undefined, state: value(i === 0) },
          { ...brightness, control: undefined },
        ],
      }))
      mi.getReadings.mockResolvedValue({
        ...available,
        verifySpec: !summary,
        services: summary
          ? [
              ...services,
              {
                siid: 4,
                label: 'Controls',
                properties: [],
                actions: [command('Identify', 'Locate', 1)],
              },
            ]
          : services,
      })
      const { host, open } = await render({ ...bulb, lanControl: false })
      const card = host.querySelector('article')!
      const panel = await open()
      for (const surface of [card, panel]) {
        expect(surface.textContent).toContain('Left on, Right off')
        expect(surface.querySelector('[role=switch],input')).toBeNull()
      }
      expect(card.textContent).toMatch(/Left brightness\s*64%/)
      expect(card.textContent).toMatch(/Right brightness\s*64%/)
      const channels = panel.querySelectorAll('section')
      expect(channels[0].textContent).toMatch(/Left.*Power\s*On.*Brightness\s*64%/)
      expect(channels[1].textContent).toMatch(/Right.*Power\s*Off.*Brightness\s*64%/)
    })
  }

  for (const end of ['return', 'move', 'refresh']) {
    it('preserves one picker activation across window deactivation, ' + end, async () => {
      const { open, find, settle } = await render()
      const input = (await open()).querySelector<HTMLInputElement>('input[type=color]')!
      input.focus()
      press(input)
      expect(input.dispatchEvent(new MouseEvent('click', { detail: 1, cancelable: true }))).toBe(
        true
      )
      const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
      input.dispatchEvent(new FocusEvent('blur'))
      focus.mockReturnValue(true)
      window.dispatchEvent(new Event('focus'))
      const other = find('dialog [aria-label="Refresh status"]')
      if (end === 'move') other.focus()
      if (end === 'refresh') other.click()
      await settle()
      change(input, '#0102ff')
      await settle()
      change(input, '#0103ff')
      expect(mi.setLight).toHaveBeenCalledTimes(end === 'return' ? 1 : 0)
    })
  }

  for (const panel of [false, true]) {
    it('routes Escape to the active drag even without slider focus, panel=' + panel, async () => {
      const card = await render()
      const stage = panel ? await card.open() : card.host.querySelector('article')!
      const slider = stage.querySelector<HTMLInputElement>('input[type=range]')!
      const key = () =>
        stage.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
      press(slider)
      move(slider, 81)
      expect(document.activeElement === slider).toBe(false)
      expect(key()).toBe(false)
      expect(slider.value).toBe('64')
      change(slider, '81')
      expect(mi.setProperty).not.toHaveBeenCalled()
      expect(key()).toBe(true)
    })
  }

  for (const end of ['up', 'cancel', 'blur']) {
    it('resumes renewal after an uncommitted range ' + end + ' outside the slider', async () => {
      const { host, advance } = await clockCard()
      const slider = host.querySelector<HTMLInputElement>('input[type=range]')!
      press(slider, { pointerId: 3 })
      await advance(271000)
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
      if (end === 'blur') window.dispatchEvent(new Event('blur'))
      else
        document.body.dispatchEvent(
          new PointerEvent('pointer' + end, { pointerId: 3, bubbles: true })
        )
      await advance(50)
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      expect(
        slider.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
      ).toBe(true)
      change(slider, '82')
      expect(mi.setProperty).not.toHaveBeenCalled()
    })
  }

  it('keeps pre-expiry refresh after a window focus during a cancelled edit', async () => {
    const { host, advance } = await clockCard()
    const slider = host.querySelector<HTMLInputElement>('input[type=range]')!
    press(slider)
    window.dispatchEvent(new Event('focus'))
    slider.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }))
    await advance(275000)
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('accepts a native range change following pointerup exactly once', async () => {
    const { host, settle } = await render()
    const slider = host.querySelector<HTMLInputElement>('input[type=range]')!
    press(slider, { pointerId: 2 })
    move(slider, 81)
    slider.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, bubbles: true }))
    change(slider, '81')
    await settle()
    change(slider, '82')
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(bulb, 2, 2, 'level', 81)
  })

  it('ignores preview gestures even when the ticket has expired', async () => {
    const { open, button, settle } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    expect(panel.querySelector('app-shortcut-order input, app-shortcut-order select')).toBeNull()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300100)
    const level = panel.querySelector<HTMLButtonElement>('[data-key="Brightness"]')!
    level.click()
    await settle()
    level.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    await settle()
    expect(panel.querySelector('[data-key]')).toBe(level)
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('renews actionable LAN alongside an unverified read-only view', async () => {
    mi.getReadings.mockResolvedValue({ ...available, verifySpec: true, services: [] })
    const { advance, find } = await clockCard(true)
    await advance(360000)
    // The setting has its own deadline. Renewing it never rereads the device.
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
    expect(mi.getReadings.mock.calls.map(([, force]) => force)).toEqual([false])
    find('article app-lan-control [role=switch]').click()
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Lan', 'lan', true)
  })

  it('restarts a property read interrupted by a sibling renewing the session', async () => {
    const { fixture, settle, host } = await render({ ...bulb, lanControl: false })
    const old = pending()
    mi.getReadings.mockReturnValueOnce(old.promise)
    fixture.componentInstance.controls()!.refresh('manual')
    session.set({ id: 1, revision: 1 })
    await settle()
    old.resolve({ kind: 'Stale' })
    await expect.poll(() => mi.getReadings.mock.calls.length).toBe(3)
    await settle()
    expect(host.querySelector('article input[type=range]')).not.toBeNull()
  })

  it('settles a LAN change while hidden without leaving a sending notice', async () => {
    const { show, find, settle, host } = await render()
    const first = pending()
    mi.setLight.mockReturnValueOnce(first.promise)
    find('article app-lan-control [role=switch]').click()
    expect(mi.setLight).toHaveBeenCalledOnce()
    show(false)
    first.resolve(matched(true))
    await settle()
    show()
    await settle()
    expect(host.textContent).not.toContain('Sending…')
    expect(mi.setLight).toHaveBeenCalledOnce()
  })

  it.each([
    ['Unsent', false],
    ['Unsent', true],
    ['Unknown', false],
  ] as const)(
    'refines an interrupted send only for a definite Unsent, result=%s renewal=%s',
    async (kind, renewed) => {
      const first = pending()
      mi.setProperty.mockReturnValueOnce(first.promise)
      const { host, replace, settle } = await render()
      const slider = host.querySelector<HTMLInputElement>('article input[type=range]')!
      press(slider)
      change(slider, '60')
      await settle()
      if (renewed) session.set({ id: 1, revision: 1 })
      const next = { ...bulb, rowRef: 'renewed' }
      await replace(next)
      expect(host.textContent).toContain('Change unconfirmed')
      first.resolve({ kind })
      await settle()
      if (kind === 'Unsent') {
        await expect.poll(() => host.textContent).toContain('Nothing sent')
        expect(host.textContent).not.toContain('unconfirmed')
      } else {
        expect(host.textContent).toContain('Change unconfirmed')
        expect(host.textContent).not.toContain('Nothing sent')
      }
      expect(mi.setProperty).toHaveBeenCalledOnce()
    }
  )

  for (const phase of ['sending', 'confirming', 'revision only']) {
    it('reports interrupted and unsent choices on sibling renewal while ' + phase, async () => {
      const first = pending()
      mi.setProperty.mockReturnValueOnce(first.promise)
      const { host, open, replace, settle, fixture } = await render()
      const panel = await open()
      const slider = host.querySelector<HTMLInputElement>('article input[type=range]')!
      for (const level of [60, 70]) {
        press(slider)
        change(slider, String(level))
        await settle()
      }
      if (phase === 'confirming') {
        first.resolve({ kind: 'Acknowledged', pending: false, check: { kind: 'Different' } })
        await settle()
      }
      const old = fixture.componentInstance.controls()!
      session.set({ id: 1, revision: 1 })
      if (phase !== 'revision only') await replace({ ...bulb, name: 'Renamed' })
      else await settle()
      first.resolve(matched(60))
      await settle()
      expect(panel.open).toBe(true)
      expect(panel.textContent).toContain('Change unconfirmed')
      expect(panel.textContent).toContain('Last change not sent')
      expect(mi.setProperty).toHaveBeenCalledOnce()
      expect(old.pending()).toBe(false)
    })
  }

  for (const change of ['model', 'spec', 'group', 'owner', 'session', 'region']) {
    it('retires the panel and notice on a changed ' + change, async () => {
      const { open, fixture, replace } = await render()
      const panel = await open()
      fixture.componentInstance.controls()!.message.set('Previous notice')
      if (change === 'session') session.set({ id: 2, revision: 0 })
      if (change === 'region') session.set({ id: 1, revision: 1, country: 'us' })
      const next = {
        ...bulb,
        model: change === 'model' ? 'other' : bulb.model,
        spec_type: change === 'spec' ? 'new' : undefined,
        uid: change === 'owner' ? 2 : undefined,
        parent_id: change === 'group' ? 'parent' : undefined,
      }
      await replace(next)
      expect(panel.open).toBe(false)
      expect(fixture.componentInstance.controls()?.message()).toBe('')
    })
  }

  it('refreshes already visible controls once when a sibling replaces the client', async () => {
    const { find, settle, host } = await render()
    const slider = host.querySelector<HTMLInputElement>('article input[type=range]')!
    press(slider)
    move(slider, 77)
    mi.readLanControl.mockResolvedValue({ ...lan, ticket: 'new-client' })
    session.set({ id: 1, revision: 1 })
    await settle()
    await settle()
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
    change(slider, '77')
    expect(mi.setProperty).not.toHaveBeenCalled()
    find('article app-lan-control [role=switch]').click()
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Lan', 'new-client', true)
  })

  describe('MIoT service controls', () => {
    const device = { ...bulb, model: 'example.device.wifi', name: 'Office', lanControl: false }
    const indicator = {
      siid: 3,
      label: 'Indicator Light',
      properties: [
        { ...power, hint: 'Indicator', state: value(true), control: { ...toggle, ticket: 'led' } },
      ],
    }
    const relay = { siid: 2, label: 'Outlet', properties: [{ ...power, hint: 'Relay' }] }

    for (const hint of ['Power', 'Relay']) {
      for (const check of ['pending', 'unavailable', 'different']) {
        it('confirms a slow ' + hint + ' after ' + check + ' without replay', async () => {
          let start = Date.now()
          const times: number[] = []
          mi.getReadings.mockImplementation(async () => {
            const age = Date.now() - start
            times.push(age)
            const row = { ...power, hint, state: value(age >= 2000) }
            return { ...available, services: [{ ...relay, properties: [row] }] }
          })
          mi.setProperty.mockResolvedValue({
            kind: 'Acknowledged',
            pending: check === 'pending',
            check:
              check === 'different'
                ? { kind: 'Different', state: value(false) }
                : { kind: 'Unavailable' },
          })
          const { open, fixture, settle } = await render(device)
          const panel = await open()
          vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
          start = Date.now()
          panel.querySelector<HTMLButtonElement>('[role=switch]')!.click()
          await settle()
          const card = fixture.componentInstance.controls()!
          await vi.advanceTimersByTimeAsync(1500)
          expect(card.pending()).toBe(true)
          await vi.advanceTimersByTimeAsync(3000)
          await settle()
          expect(card.pending()).toBe(false)
          expect(card.message()).toBe('')
          expect(card.view()?.lit).toBe(true)
          await vi.advanceTimersByTimeAsync(60_000)
          expect(times.slice(1)).toEqual([1500, 4500])
          expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 2, 1, 'switch', true)
        })
      }
    }

    it('separates a socket from an indicator even with identical property names and IIDs', async () => {
      mi.getReadings.mockResolvedValue({ ...available, services: [indicator, relay] })
      mi.setProperty.mockResolvedValue({ kind: 'Unknown' })
      const { find, host, fixture, open, settle, button } = await render(device)
      const card = fixture.componentInstance.controls()!
      expect(card.view()).toMatchObject({ lit: false, summary: 'Outlet off', power: undefined })
      expect(host.querySelector('article [role=switch]')).toBeNull()
      const panel = await open()
      expect(panel.textContent).not.toContain('Switch Status')
      const led = find('dialog [aria-label="Indicator light"]')
      expect(led.querySelector('.device-switch.enabled')).not.toBeNull()
      led.click()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 3, 1, 'led', false)
      await settle()
      find('dialog [aria-label="Outlet"]').click()
      expect(mi.setProperty).toHaveBeenLastCalledWith(device, 2, 1, 'switch', true)
      await settle()
      button('Edit card').click()
      await settle()
      button('Add shortcut').click()
      await settle()
      find('dialog [role=checkbox][aria-label="Outlet"]').click()
      await settle()
      expect(panel.querySelector('[data-key="2-1"]')?.textContent).toContain('Outlet')
      expect(panel.querySelector('.layout-pick [role=switch]')).toBeNull()
      expect(mi.setProperty).toHaveBeenCalledTimes(2)
    })

    it('caps the card at two useful measurements and groups the rest without private rows', async () => {
      const measurement = (piid: number, label: string, amount: number, unit: string) => ({
        piid,
        label,
        hint: 'Measurement',
        state: value(amount),
        unit,
      })
      mi.getReadings.mockResolvedValue({
        ...available,
        services: [
          {
            siid: 2,
            label: 'Meter',
            properties: [
              measurement(1, 'Power draw', 0, 'watt'),
              measurement(2, 'Energy used', 1.5, 'kWh'),
              { piid: 3, label: 'Private identifier', state: value('secret') },
            ],
          },
          {
            siid: 7,
            label: 'Other',
            properties: [measurement(4, 'PM2.5', 15, 'μg/m3'), measurement(6, 'CO2', 650, 'ppm')],
          },
        ],
      })
      const { host, open } = await render(device)
      const article = host.querySelector('article')!
      expect(article.querySelectorAll('dt')).toHaveLength(2)
      expect(article.textContent).toMatch(/Power draw\s*0 W.*Energy used\s*1\.5 kWh/)
      const panel = await open()
      expect(panel.textContent).toMatch(/Other.*PM2\.5\s*15 μg\/m³.*CO2\s*650 ppm/)
      expect(host.textContent).not.toMatch(/Private identifier|secret|Edit card/)
      expect(host.querySelector('[role=switch],select,input')).toBeNull()
    })

    it('never counts a lone indicator or work light as appliance power', async () => {
      mi.getReadings.mockResolvedValue({
        ...available,
        services: [
          indicator,
          {
            siid: 2,
            label: 'Light',
            properties: [{ ...power, hint: 'Light', control: undefined }],
          },
        ],
      })
      const { host, fixture, open } = await render(device)
      expect(fixture.componentInstance.controls()!.view()).toMatchObject({
        summary: '',
        lit: undefined,
      })
      expect(host.querySelector('article .power-button')).toBeNull()
      expect(host.querySelector('article dl')?.textContent).toMatch(/Light\s*Off/)
      expect((await open()).querySelectorAll('[role=switch]')).toHaveLength(1)
    })

    it('numbers same-named read-only relays without choosing a primary switch', async () => {
      const services = [3, 2].map((siid) => ({
        siid,
        label: 'Switch',
        properties: [{ ...power, hint: 'Relay', control: undefined, state: value(siid === 2) }],
      }))
      mi.getReadings.mockResolvedValue({ ...available, services })
      const { host, open } = await render(device)
      expect(host.querySelector('article')?.textContent).toContain('Switch 2 on, Switch 3 off')
      const panel = await open()
      expect(panel.textContent).toMatch(/Switch 2.*On.*Switch 3.*Off/)
      expect(host.querySelector('[role=switch], .power-button')).toBeNull()
      expect(mi.setProperty).not.toHaveBeenCalled()
    })

    it('keeps channel names and actions distinct after reordering and losing a grant', async () => {
      const channels = ['Switch 3', 'Switch', 'Switch'].map((label, index) => ({
        siid: index + 2,
        label,
        properties: [
          {
            ...power,
            hint: 'Relay',
            control: index === 0 ? undefined : { ...toggle, ticket: 't' + index },
          },
        ],
      }))
      mi.getReadings.mockResolvedValue({ ...available, services: channels.reverse() })
      const { host, fixture, settle } = await render(device)
      const card = fixture.componentInstance.controls()!
      expect(card.view()?.power).toBeUndefined()
      expect(host.querySelector('article [role=switch]')).toBeNull()
      const names = card.view()!.sections.map((s) => s.name)
      expect(new Set(names).size).toBe(3)
      fixture.componentInstance.order.set([{ key: '4-1' }, { key: '3-1' }])
      await settle()
      const switches = host.querySelectorAll<HTMLButtonElement>('article [role=switch]')
      expect(switches[0].textContent).toContain(names[2])
      expect(switches[1].textContent).toContain(names[1])
      switches[0].click()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 4, 1, 't2', true)
    })

    it('keeps the remaining light switch qualified if the second channel falls beyond the report', async () => {
      const channels = ['Left', 'Right'].map((label, i) => ({
        siid: i + 2,
        label,
        properties: [{ ...power, control: { ...toggle, ticket: label } }],
      }))
      mi.getReadings.mockResolvedValueOnce({ ...available, services: channels }).mockResolvedValue({
        ...available,
        services: channels.slice(0, 1),
        truncated: true,
        omitted: 1,
      })
      const { host, find, fixture, settle, open } = await render(device)
      const card = fixture.componentInstance.controls()!
      expect(card.view()?.summary).toBe('Left off, Right off')
      card.refresh('renew')
      await settle()
      expect(host.querySelector('.power-button')).toBeNull()
      expect(host.textContent).not.toContain('Retry status')
      expect(card.view()?.summary).toBe('Left off')
      expect(card.view()?.lit).toBeUndefined()
      expect(find('article [aria-label="Left power · Office"]').textContent).toContain('Left')
      const panel = await open()
      const left = panel.querySelector<HTMLButtonElement>('[aria-label="Left power"]')!
      expect(left.textContent).toContain('Left')
      left.click()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 2, 1, 'Left', true)
    })

    it('uses a choice for a purifier display, preserving numeric zero and read-only readings', async () => {
      const options = [
        { value: 0, label: 'Bright' },
        { value: 4, label: 'Dim' },
      ]
      const display = {
        piid: 7,
        label: 'Brightness',
        hint: 'DisplayBrightness',
        state: value(4, 'Dim'),
        control: { ticket: 'screen', domain: { kind: 'Choice', options } },
      }
      mi.getReadings.mockResolvedValue({
        ...available,
        services: [
          { siid: 2, label: 'Purifier', properties: [power] },
          { siid: 8, label: 'Screen', properties: [display] },
        ],
      })
      const { host, open, settle } = await render(device)
      const select = host.querySelector<HTMLSelectElement>('article select')!
      expect(select.getAttribute('aria-label')).toBe('Display brightness · Office')
      expect(select.value).toBe('4')
      mi.getReadings.mockResolvedValue({
        ...available,
        services: [
          { siid: 2, label: 'Purifier', properties: [power] },
          { siid: 8, label: 'Screen', properties: [{ ...display, control: undefined }] },
        ],
      })
      mi.setProperty.mockResolvedValue({ kind: 'Rejected' })
      press(select)
      change(select, '0')
      await settle()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 8, 7, 'screen', 0)
      expect(host.querySelector('article select')).toBeNull()
      expect((await open()).textContent).toMatch(/Display brightness\s*Dim/)
    })

    const report = (local: string, ticket: string, target = 55, led = true, step = 5) => ({
      ...available,
      local,
      services: [
        {
          siid: 2,
          label: 'Humidifier',
          properties: [
            { ...power, state: value(true) },
            {
              ...brightness,
              hint: 'TargetHumidity',
              label: '目标湿度',
              state: value(target),
              control: { ticket, domain: { kind: 'Range', min: 30, max: 80, step } },
            },
          ],
        },
        {
          ...indicator,
          properties: [{ ...indicator.properties[0], state: value(led), control: undefined }],
        },
        {
          siid: 4,
          label: 'Environment',
          properties: [{ piid: 1, hint: 'Humidity', state: value(44), unit: 'percentage' }],
        },
      ],
    })
    const slider = (host: HTMLElement) =>
      host.querySelector<HTMLInputElement>('article input[type=range]')!

    it('keeps a Color5 color control on the main light when an indicator is present', async () => {
      mi.getReadings.mockResolvedValue({
        ...snapshot,
        services: [{ ...light, properties: [power, brightness, color] }, indicator],
      })
      const { fixture, host } = await render({ ...bulb, lanControl: false })
      const view = fixture.componentInstance.controls()!.view()!
      expect(view.sections.map((s) => s.fields.map((f) => f.hint))).toEqual([
        ['Power', 'Brightness', 'Rgb'],
        ['Indicator'],
      ])
      expect(view.lit).toBe(false)
      expect(host.querySelector('article input[type=color]')).toBeNull()
      expect(host.querySelector('article [aria-label^="Indicator light"]')).not.toBeNull()
    })

    const purifier = (mode: number, ticket: string) => ({
      ...available,
      services: [
        {
          siid: 2,
          label: 'Air purifier',
          properties: [
            { ...power, state: value(true) },
            {
              piid: 4,
              label: 'Mode',
              hint: 'Mode',
              state: value(mode, mode ? 'Manual' : 'Auto'),
              control: {
                ticket: 'mode',
                domain: {
                  kind: 'Choice',
                  options: [
                    { value: 0, label: 'Auto' },
                    { value: 1, label: 'Manual' },
                  ],
                },
              },
            },
            {
              piid: 5,
              label: 'Fan level',
              hint: 'Speed',
              state: value(1),
              control: { ticket, domain: { kind: 'Range', min: 1, max: 3, step: 1 } },
            },
          ],
        },
      ],
    })

    for (const check of ['Matched', 'Different']) {
      for (const confirmed of [true, false]) {
        it(
          'holds speed until the chosen mode is reported, ' + check + ', confirmed=' + confirmed,
          async () => {
            mi.getReadings
              .mockResolvedValueOnce(purifier(0, 'first'))
              .mockResolvedValueOnce(purifier(0, 'lagging'))
              .mockResolvedValue(purifier(confirmed ? 1 : 0, 'fresh'))
            const first = pending()
            mi.setProperty
              .mockReturnValueOnce(first.promise)
              .mockResolvedValue({ kind: 'Rejected' })
            const { host, button, settle } = await render(device)
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
            button('Manual').click()
            await settle()
            for (const speed of [2, 3]) {
              press(slider(host))
              change(slider(host), String(speed))
              await settle()
            }
            first.resolve({
              kind: 'Acknowledged',
              pending: false,
              check: { kind: check, state: value(check === 'Matched' ? 1 : 0) },
            })
            await settle()
            expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 2, 4, 'mode', 1)
            await vi.advanceTimersByTimeAsync(20_000)
            await settle()
            if (confirmed)
              expect(mi.setProperty.mock.calls).toEqual([
                [device, 2, 4, 'mode', 1],
                [device, 2, 5, 'fresh', 3],
              ])
            else {
              expect(mi.setProperty).toHaveBeenCalledTimes(1)
              expect(mi.getReadings).toHaveBeenCalledTimes(3)
              expect(host.textContent).toContain('not sent')
            }
          }
        )
      }
    }

    it('never adjusts a display while its switch-off is unconfirmed', async () => {
      mi.getReadings.mockImplementation(async () => ({
        ...available,
        services: [
          {
            siid: 9,
            label: 'Screen',
            properties: [
              { ...power, state: value(true), hint: 'Display' },
              { ...brightness, hint: 'DisplayBrightness' },
            ],
          },
        ],
      }))
      const first = pending()
      mi.setProperty.mockReturnValueOnce(first.promise).mockResolvedValue({ kind: 'Rejected' })
      const { host, find, settle } = await render(device)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      find('article [role=switch]').click()
      await settle()
      press(slider(host))
      change(slider(host), '80')
      first.resolve({
        kind: 'Acknowledged',
        pending: false,
        check: { kind: 'Different', state: value(true) },
      })
      await settle()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 9, 1, 'switch', false)
      expect(host.textContent).toContain('not sent')
    })

    it.each(['Unavailable', 'Unsupported', 'changed', 'renamed', 'offline', 'truncated'])(
      'checks the unreadable middle relay before sending Right (%s)',
      async (kind) => {
        const middle = kind === 'Unsupported' ? 'Unsupported' : 'Unavailable'
        const updated = kind === 'changed' ? 'Unsupported' : kind === 'offline' ? 'Offline' : middle
        const wall = (fresh: boolean) => ({
          ...available,
          ...(kind === 'truncated' && { truncated: true, omitted: 1 }),
          services: ['Left', 'Middle', 'Right'].map((label, i) => ({
            siid: i + 2,
            label: fresh && kind === 'renamed' && i === 1 ? 'Other' : label,
            properties: [
              {
                ...power,
                hint: 'Relay',
                state: i !== 1 ? value(i === 0 && !fresh) : { kind: fresh ? updated : middle },
                control: i === 1 ? undefined : { ...toggle, ticket: label + (fresh ? '2' : '1') },
              },
            ],
          })),
        })
        mi.getReadings.mockResolvedValueOnce(wall(false)).mockResolvedValue(wall(true))
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise).mockResolvedValue({ kind: 'Rejected' })
        const { open, find, settle, host } = await render(device)
        await open()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        find('dialog [aria-label="Left"]').click()
        await settle()
        find('dialog [aria-label="Right"]').click()
        first.resolve(matched(false, ''))
        await vi.advanceTimersByTimeAsync(0)
        await settle()
        const expected = [[device, 2, 1, 'Left1', false]]
        if (kind === 'Unavailable' || kind === 'Unsupported')
          expected.push([device, 4, 1, 'Right2', true])
        else expect(host.textContent).toContain('not sent')
        expect(mi.setProperty.mock.calls).toEqual(expected)
      }
    )

    it.each(['stable settings', 'mode', 'power', 'changed mode'])(
      'checks queued speed with a missing indicator and %s',
      async (missing) => {
        const report = (fresh: boolean) => {
          const view = purifier(fresh && missing === 'changed mode' ? 0 : 1, fresh ? 'new' : 'old')
          const properties = view.services[0].properties.map((row) => {
            if (row.hint.toLowerCase() === missing)
              return { ...row, state: { kind: 'Unsupported' }, control: undefined }
            return row.hint === 'Speed' && fresh ? { ...row, state: value(2) } : row
          })
          return {
            ...view,
            services: [
              { ...view.services[0], properties },
              {
                ...indicator,
                properties: [
                  {
                    ...indicator.properties[0],
                    state: { kind: 'Unsupported' },
                    control: undefined,
                  },
                ],
              },
            ],
          }
        }
        mi.getReadings.mockResolvedValueOnce(report(false)).mockResolvedValue(report(true))
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise).mockResolvedValue({ kind: 'Rejected' })
        const { host, settle } = await render(device)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        for (const speed of [2, 3]) {
          press(slider(host))
          change(slider(host), String(speed))
          await settle()
        }
        first.resolve(matched(2, ''))
        await vi.advanceTimersByTimeAsync(0)
        await settle()
        const expected = [[device, 2, 5, 'old', 2]]
        if (missing === 'stable settings') expected.push([device, 2, 5, 'new', 3])
        else expect(host.textContent).toContain('not sent')
        expect(mi.setProperty.mock.calls).toEqual(expected)
      }
    )

    it('keeps an explicitly chosen independent relay usable while another is unconfirmed', async () => {
      const wall = (ticket: string) => ({
        ...available,
        services: ['Left', 'Right'].map((label, i) => ({
          siid: i + 2,
          label,
          properties: [
            {
              ...power,
              hint: 'Relay',
              state: value(i === 0),
              control: { ...toggle, ticket: label + ticket },
            },
          ],
        })),
      })
      mi.getReadings.mockResolvedValueOnce(wall('1')).mockResolvedValue(wall('2'))
      const first = pending()
      mi.setProperty.mockReturnValueOnce(first.promise).mockResolvedValue({ kind: 'Rejected' })
      const { open, find, settle } = await render(device)
      await open()
      find('dialog [aria-label="Left"]').click()
      await settle()
      find('dialog [aria-label="Right"]').click()
      first.resolve({
        kind: 'Acknowledged',
        pending: false,
        check: { kind: 'Different', state: value(true) },
      })
      await settle()
      await expect
        .poll(() => mi.setProperty.mock.calls)
        .toEqual([
          [device, 2, 1, 'Left1', false],
          [device, 3, 1, 'Right2', true],
        ])
    })

    for (const confirms of [true, false]) {
      it('ignores a pending ticket and view, confirmation=' + confirms, async () => {
        mi.getReadings.mockResolvedValueOnce(report('Standby', 'grant'))
        if (confirms) mi.getReadings.mockResolvedValue(report('Standby', 'fresh', 60))
        else mi.getReadings.mockRejectedValue(new Error('synthetic'))
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { host, settle, fixture } = await render(device)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        for (const level of [60, 65]) {
          press(slider(host))
          change(slider(host), String(level))
          await settle()
        }
        first.resolve({
          ...matched(60),
          pending: true,
          view: report('Standby', 'unsafe', 60),
        })
        await settle()
        const card = fixture.componentInstance.controls()!
        expect(card.locked()).toBe(true)
        expect(card.message()).toContain('Pending.')
        await vi.advanceTimersByTimeAsync(60_000)
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 2, 2, 'grant', 60)
        expect(mi.getReadings).toHaveBeenCalledTimes(confirms ? 2 : 3)
        expect(card.pending()).toBe(false)
        expect(card.message()).toContain('Later changes were not sent.')
        expect(card.message()).not.toContain('Pending.')
        if (confirms) expect(card.message()).toBe('Later changes were not sent.')
        else expect(card.message()).toContain('Change unconfirmed')
      })
    }

    it('does not send queued choices while readback is uncertain', async () => {
      mi.getReadings.mockImplementation(async () => report('Standby', 'grant'))
      const first = pending()
      mi.setProperty.mockReturnValueOnce(first.promise).mockResolvedValue({ kind: 'Rejected' })
      const { host, settle } = await render(device)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      for (const level of [60, 65]) {
        press(slider(host))
        change(slider(host), String(level))
        await settle()
      }
      first.resolve({ kind: 'Acknowledged', pending: true, check: { kind: 'Unavailable' } })
      await settle()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 2, 2, 'grant', 60)
      expect(host.textContent).toContain('not sent')
      expect(host.textContent).toContain('Device reported')
      expect(host.textContent).not.toContain('Pending.')
      expect(mi.getReadings).toHaveBeenCalledTimes(3)
    })

    for (const route of ['Active', 'Standby']) {
      for (const changed of ['none', 'target', 'indicator', 'range']) {
        it('checks a held humidity gesture on ' + route + ', changed ' + changed, async () => {
          const renewal = pending()
          const first = report(route, 'old')
          const next = report(
            route,
            'fresh',
            changed === 'target' ? 60 : 55,
            changed !== 'indicator',
            changed === 'range' ? 1 : 5
          )
          next.services[0].properties.reverse()
          next.services[2].properties[0].state = value(45)
          next.services.reverse()
          mi.getReadings
            .mockResolvedValueOnce(first)
            .mockReturnValueOnce(renewal.promise)
            .mockResolvedValue(next)
          mi.setProperty.mockResolvedValue({ kind: 'Rejected' })
          const { fixture, host, settle } = await render(device)
          const input = slider(host)
          expect([input.min, input.max, input.step, input.value]).toEqual(['30', '80', '5', '55'])
          expect(input.getAttribute('aria-label')).toBe('Target humidity · Office')
          expect(input.getAttribute('aria-valuetext')).toBe('55%')
          const card = fixture.componentInstance.controls()!
          card.refresh('renew')
          press(input)
          move(input, 70)
          renewal.resolve(next)
          await settle()
          change(input, '70')
          await settle()
          if (changed === 'none')
            expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(device, 2, 2, 'fresh', 70)
          else {
            expect(mi.setProperty).not.toHaveBeenCalled()
            expect(card.message()).toContain('not sent')
          }
        })
      }
      it('keeps only the latest target after our confirmed change on ' + route, async () => {
        const next = report(route, 'next', 60)
        mi.getReadings.mockResolvedValueOnce(report(route, 'old')).mockResolvedValue(next)
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise).mockResolvedValue({ kind: 'Rejected' })
        const { host, settle } = await render(device)
        for (const level of [60, 65, 70]) {
          press(slider(host))
          change(slider(host), String(level))
          await settle()
        }
        first.resolve({
          kind: 'Acknowledged',
          pending: false,
          check: { kind: 'Matched', state: value(60) },
          view: route === 'Active' ? next : undefined,
        })
        await settle()
        await expect
          .poll(() => mi.setProperty.mock.calls)
          .toEqual([
            [device, 2, 2, 'old', 60],
            [device, 2, 2, 'next', 70],
          ])
      })
    }

    for (const result of ['Unsent', 'Unknown']) {
      for (const changed of [true, false]) {
        it('checks the indicator before fallback, changed=' + changed + ', ' + result, async () => {
          mi.getReadings
            .mockResolvedValueOnce(report('Active', 'lan'))
            .mockResolvedValue(report('Standby', 'cloud', 55, !changed))
          mi.setProperty
            .mockResolvedValueOnce({ kind: result })
            .mockResolvedValue({ kind: 'Rejected' })
          const { host, settle } = await render(device)
          press(slider(host))
          change(slider(host), '65')
          await settle()
          const expected = [[device, 2, 2, 'lan', 65]]
          if (result === 'Unsent' && !changed) expected.push([device, 2, 2, 'cloud', 65])
          await expect.poll(() => mi.setProperty.mock.calls).toEqual(expected)
        })
      }
    }
  })

  it('defaults to both channel switches and labels the sliders after rearranging', async () => {
    const channels = ['Left', 'Right'].map((label, i) => ({
      siid: i + 2,
      label,
      properties: [{ ...power, control: { ...toggle, ticket: label } }, { ...brightness }],
    }))
    mi.getReadings.mockImplementation(async () =>
      structuredClone({ ...available, services: channels })
    )
    const { host, fixture, settle } = await render({ ...bulb, lanControl: false })
    const toggles = host.querySelectorAll('article [role=switch]')
    expect(Array.from(toggles, (el) => el.textContent)).toEqual([
      expect.stringContaining('Left'),
      expect.stringContaining('Right'),
    ])
    fixture.componentInstance.order.set([{ key: '3-2' }, { key: '2-2' }, { key: '3-1' }])
    await settle()
    const sliders = host.querySelectorAll('article .level-track')
    expect(Array.from(sliders, (el) => el.textContent)).toEqual([
      expect.stringContaining('Right'),
      expect.stringContaining('Left'),
    ])
    host.querySelector<HTMLButtonElement>('article [role=switch]')!.click()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(expect.anything(), 3, 1, 'Right', true)
  })

  it('visibly names the main and ambient channels when lamp15 sliders and RGB are mixed', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [],
      lights: [
        { field: 'Temperature', state: value(42), control: range },
        { field: 'BackgroundTemperature', state: value(62), control: range },
        { field: 'BackgroundRgb', state: value(255), control: rgb },
      ],
    })
    const { host } = await render({ ...bulb, model: 'yeelink.light.lamp15' })
    const content = host.querySelector('article')!.textContent
    expect(content).toMatch(/Main.*42 K/i)
    expect(content).toMatch(/Ambient.*62 K/i)
    expect(host.querySelector('[aria-label^="Ambient color"] span')?.textContent).toContain(
      'Ambient'
    )
  })

  it('filters presets by each light channel’s range and step and uses its own ticket', async () => {
    const lamp = { ...bulb, model: 'yeelink.light.lamp15' }
    const control = (ticket: string, min: number, max: number, step: number) => ({
      ticket,
      domain: { kind: 'Range', min, max, step },
    })
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [],
      lights: [
        { field: 'Temperature', state: value(3500), control: control('main', 3000, 5500, 500) },
        {
          field: 'BackgroundTemperature',
          state: value(2900),
          control: control('ambient', 2700, 6500, 200),
        },
      ],
    })
    mi.setLight.mockResolvedValue({ kind: 'Rejected' })
    const { open, settle } = await render(lamp)
    const panel = await open()
    const presets = (channel: string) => [
      ...panel.querySelectorAll<HTMLButtonElement>(
        `[aria-label^="${channel}"][aria-label$="presets"] button`
      ),
    ]
    expect(presets('Main').map((b) => b.textContent.trim())).toEqual(['4000 K', '5000 K'])
    expect(presets('Ambient').map((b) => b.textContent.trim())).toEqual(['2700 K', '6500 K'])
    presets('Ambient')[0].click()
    await settle()
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(
      lamp,
      'BackgroundTemperature',
      'ambient',
      2700
    )
  })

  it('keeps both read-only fan speed labels and exposes no speed controls', async () => {
    const levels = ['Gear Fan Level', 'Stepless Fan Level'].map((label, i) => ({
      piid: 4 + i * 2,
      hint: 'Speed',
      label,
      state: value(i + 2),
    }))
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [{ siid: 2, label: 'Fan', properties: [power, ...levels] }],
    })
    const { open } = await render({ ...bulb, model: 'dmaker.fan.p5', lanControl: false })
    const panel = await open()
    for (const field of levels) expect(panel.textContent).toContain(field.label)
    expect(panel.querySelector('[role=group],input,select')).toBeNull()
  })

  function press(target: Element, init: PointerEventInit = {}) {
    target.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        button: 0,
        isPrimary: true,
        bubbles: true,
        ...init,
      })
    )
  }

  function mockModeChoices() {
    const mode = {
      piid: 5,
      label: 'Mode',
      hint: 'Mode',
      state: value(1),
      control: {
        ticket: 'mode',
        domain: {
          kind: 'Choice',
          options: ['Auto', 'Normal', 'Night', 'Breeze'].map((label, value) => ({ label, value })),
        },
      },
    }
    mi.getReadings.mockImplementation(async () =>
      structuredClone({ ...available, services: [{ siid: 2, label: 'Fan', properties: [mode] }] })
    )
  }

  for (const end of ['right click', 'secondary touch', 'context menu']) {
    it('never traps Escape or renewal after a slider ' + end, async () => {
      const { host, advance } = await clockCard()
      const slider = host.querySelector<HTMLInputElement>('article input[type=range]')!
      if (end === 'context menu') {
        press(slider)
        move(slider, 70)
        slider.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      } else
        press(
          slider,
          end === 'right click' ? { button: 2 } : { isPrimary: false, pointerType: 'touch' }
        )
      expect(
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
      ).toBe(true)
      change(slider, '72')
      expect(mi.setProperty).not.toHaveBeenCalled()
      await advance(271000)
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
    })
  }

  for (const end of ['release outside', 'letter', 'arrow', 'Escape release', 'right click']) {
    it('requires an actual color picker activation after ' + end, async () => {
      const { host, advance } = await clockCard()
      const input = host.querySelector<HTMLInputElement>('article input[type=color]')!
      input.focus()
      if (end === 'release outside') {
        press(input)
        document.body.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }))
      } else if (end === 'right click') press(input, { button: 2 })
      else if (end === 'Escape release') {
        input.click()
        input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape' }))
      } else
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: end === 'letter' ? 'z' : 'ArrowLeft' })
        )
      await advance(10)
      change(input, '#112233')
      expect(mi.setLight).not.toHaveBeenCalled()
      await advance(271000)
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
    })
  }

  for (const end of ['current option', 'other option', 'outside', 'refresh', 'expiry', 'escape']) {
    it(
      'holds one original choice while focus moves into options, then retires on ' + end,
      async () => {
        mockModeChoices()
        const { host, advance, fixture } = await clockCard()
        const select = host.querySelector<HTMLSelectElement>('article select')!
        const current = select.options[1]
        const next = select.options[2]
        press(select)
        select.dispatchEvent(new FocusEvent('blur', { relatedTarget: current }))
        select.dispatchEvent(new FocusEvent('focusout', { relatedTarget: current, bubbles: true }))
        current.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }))
        await advance(271000)
        expect(mi.getReadings).toHaveBeenCalledTimes(1)
        if (end === 'expiry') await advance(30000)
        if (end === 'refresh') {
          fixture.componentInstance.controls()!.refresh('manual')
          await advance(10)
        }
        if (end === 'outside')
          current.dispatchEvent(
            new FocusEvent('focusout', { relatedTarget: document.body, bubbles: true })
          )
        else if (end === 'escape')
          current.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        else {
          const option = end === 'current option' ? current : next
          press(option)
          option.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }))
          if (option === next) change(select, '2')
          option.dispatchEvent(new FocusEvent('focusout', { relatedTarget: select, bubbles: true }))
          option.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
        }
        await advance(20)
        expect(mi.getReadings).toHaveBeenCalledTimes(2)
        change(select, '3')
        if (end === 'other option')
          expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(expect.anything(), 2, 5, 'mode', 2)
        else expect(mi.setProperty).not.toHaveBeenCalled()
      }
    )
  }

  it('rejects a secondary press or unmatched typeahead without capturing a later change', async () => {
    mockModeChoices()
    const { open } = await render()
    const select = (await open()).querySelector('select')!
    press(select, { button: 2 })
    change(select, '0')
    for (const key of ['z', ' ']) {
      select.dispatchEvent(new KeyboardEvent('keydown', { key }))
      select.dispatchEvent(new KeyboardEvent('keyup', { key }))
      change(select, '0')
    }
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('does not transfer a held color press across a refresh', async () => {
    const { open, find, settle } = await render()
    const input = (await open()).querySelector<HTMLInputElement>('input[type=color]')!
    press(input)
    find('dialog [aria-label="Refresh status"]').click()
    await settle()
    input.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }))
    input.dispatchEvent(new MouseEvent('click', { detail: 1 }))
    change(input, '#112233')
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('retires a dismissed color picker but accepts a changed value after Enter is released', async () => {
    const { open, settle } = await render()
    const input = (await open()).querySelector<HTMLInputElement>('input[type=color]')!
    const enter = () => input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }))
    input.click()
    enter()
    change(input, '#112233')
    expect(mi.setLight).not.toHaveBeenCalled()
    input.click()
    input.value = '#aabbcc'
    input.dispatchEvent(new Event('input'))
    enter()
    change(input, '#aabbcc')
    await settle()
    change(input, '#112233')
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Rgb', 'color', 0xaabbcc)
  })

  function change(el: HTMLInputElement | HTMLSelectElement, value: string) {
    el.value = value
    el.dispatchEvent(new Event('change'))
  }

  for (const end of ['commit', 'refresh', 'blur', 'pointercancel', 'cancel']) {
    it(
      'requires new picker intent after ' + end + ' even with repeated native changes',
      async () => {
        const { open, find, settle } = await render()
        const picker = (await open()).querySelector<HTMLInputElement>('input[type=color]')!
        const updated = structuredClone(snapshot)
        updated.lights[0].control.ticket = 'rgb-2'
        mi.getReadings.mockResolvedValue(updated)
        picker.click()
        if (end === 'commit') change(picker, '#0102ff')
        else if (end === 'refresh') find('dialog [aria-label="Refresh status"]').click()
        else picker.dispatchEvent(new Event(end))
        await settle()
        for (const hex of ['#0203fe', '#0304ff']) {
          change(picker, hex)
          await settle()
        }
        expect(mi.setLight).toHaveBeenCalledTimes(end === 'commit' ? 1 : 0)
        picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
        picker.click()
        change(picker, '#123456')
        expect(mi.setLight).toHaveBeenLastCalledWith(
          bulb,
          'Rgb',
          end === 'commit' || end === 'refresh' ? 'rgb-2' : 'color',
          0x123456
        )
      }
    )
  }

  it('ties each native selection to one activation including an assistive click', async () => {
    mockModeChoices()
    // Keep Normal selected so a second deliberate choice of Auto is meaningful.
    mi.setProperty.mockResolvedValueOnce({ kind: 'Rejected' })
    const { open, settle, find } = await render()
    const select = (await open()).querySelector('select')!
    // Arrowing past the last choice produces no native change. That key
    // must not arm a later, unrelated selection.
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    select.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown' }))
    change(select, '0')
    expect(mi.setProperty).not.toHaveBeenCalled()
    select.dispatchEvent(new MouseEvent('click', { detail: 0 }))
    change(select, '0')
    await settle()
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
    change(select, '0')
    await settle()
    press(select)
    expect(select.dispatchEvent(new MouseEvent('click', { detail: 1, cancelable: true }))).toBe(
      true
    )
    select.dispatchEvent(new FocusEvent('focusout', { relatedTarget: document.body }))
    change(select, '0')
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    find('dialog [aria-label="Refresh status"]').click()
    await settle()
    change(select, '0')
    await settle()
    change(select, '0')
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    change(select, '0')
    expect(mi.setProperty).toHaveBeenCalledTimes(2)
  })

  function move(slider: HTMLInputElement, n: number) {
    slider.value = String(n)
    slider.dispatchEvent(new Event('input'))
  }

  it('does not transfer a native activation across device replacement or teardown', async () => {
    const { host, replace, settle, fixture } = await render()
    const picker = host.querySelector<HTMLInputElement>('article input[type=color]')!
    picker.click()
    await replace({ ...bulb, did: 'other' })
    change(picker, '#ef01ab')
    await settle()
    const current = host.querySelector<HTMLInputElement>('article input[type=color]')!
    change(current, '#ef01ab')
    current.click()
    fixture.destroy()
    change(current, '#ef01ab')
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('lets a keyboard adjustment start after a cancelled drag and refresh', async () => {
    const { open, find, settle } = await render()
    const slider = (await open()).querySelector<HTMLInputElement>('input[type=range]')!
    press(slider)
    move(slider, 78)
    slider.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }))
    find('dialog [aria-label="Refresh status"]').click()
    await settle()
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    move(slider, 65)
    change(slider, '65')
    slider.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }))
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(bulb, 2, 2, 'level', 65)
  })

  describe('slider wheel', () => {
    function wheel(slider: HTMLInputElement, deltaY = -100, options: WheelEventInit = {}) {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, ...options })
      // happy-dom omits the inherited mouse modifiers on WheelEvent.
      for (const key of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey'] as const)
        if (options[key]) Object.defineProperty(event, key, { value: true })
      slider.dispatchEvent(event)
      return event.defaultPrevented
    }

    async function focused() {
      const card = await clockCard()
      const slider = card.host.querySelector<HTMLInputElement>('article input[type=range]')!
      slider.focus()
      return { ...card, slider }
    }

    it('leaves hover, horizontal scroll, zoom, modifiers and locked controls alone', async () => {
      const { slider, fixture, advance } = await focused()
      slider.blur()
      expect(wheel(slider)).toBe(false)
      slider.focus()
      const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
      expect(wheel(slider)).toBe(false)
      focus.mockRestore()
      expect(wheel(slider, 0)).toBe(false)
      expect(wheel(slider, -2, { deltaX: 5 })).toBe(false)
      expect(wheel(slider, -1, { cancelable: false })).toBe(false)
      for (const key of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey'])
        expect(wheel(slider, -100, { [key]: true })).toBe(false)
      fixture.componentInstance.controls()!.refreshingDevice.set(true)
      expect(wheel(slider)).toBe(false)
      await advance(500)
      expect(slider.value).toBe('64')
      expect(mi.setProperty).not.toHaveBeenCalled()
    })

    it('paints each step, gathers fine pixel deltas and releases the burst once', async () => {
      mi.setProperty.mockReturnValueOnce(pending().promise)
      const { slider, host, advance } = await focused()
      expect(wheel(slider)).toBe(true)
      await advance(150)
      expect(slider.getAttribute('aria-valuetext')).toBe('65%')
      expect(host.querySelector('article .level-track')!.textContent).toContain('65%')
      for (let i = 0; i < 20; i++) wheel(slider, -2)
      expect(slider.value).toBe('66')
      await advance(150)
      wheel(slider, -3, { deltaMode: WheelEvent.DOM_DELTA_LINE })
      wheel(slider, 1, { deltaMode: WheelEvent.DOM_DELTA_PAGE })
      await advance(150)
      expect(mi.setProperty).not.toHaveBeenCalled()
      await advance(200)
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(expect.anything(), 2, 2, 'level', 66)
    })

    it('honors a non-unit step and both bounds without writing a round trip', async () => {
      const domain = { ...range.domain, min: 59, max: 72, step: 5 }
      const level = { ...brightness, control: { ...range, domain } }
      mi.getReadings.mockResolvedValueOnce({
        ...snapshot,
        services: [{ ...light, properties: [light.properties[0], level] }],
      })
      const { slider, advance } = await focused()
      wheel(slider)
      wheel(slider)
      expect(slider.value).toBe('69')
      wheel(slider, 100)
      await advance(500)
      expect(mi.setProperty).not.toHaveBeenCalled()
      wheel(slider, 100)
      wheel(slider, 100)
      expect(slider.value).toBe('59')
      await advance(500)
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(expect.anything(), 2, 2, 'level', 59)
    })

    for (const cause of [
      'blur',
      'window',
      'Escape',
      'hidden',
      'destroy',
      'refresh',
      'session',
      'expiry',
    ]) {
      it('discards a queued release on ' + cause, async () => {
        const { slider, show, fixture } = await focused()
        expect(wheel(slider)).toBe(true)
        if (cause === 'blur') slider.blur()
        if (cause === 'window') window.dispatchEvent(new Event('blur'))
        if (cause === 'Escape')
          slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        if (cause === 'hidden') show(false)
        if (cause === 'destroy') fixture.destroy()
        if (cause === 'refresh') fixture.componentInstance.controls()!.refresh('manual')
        if (cause === 'session') session.set({ id: 1, revision: 1 })
        if (cause === 'expiry') vi.setSystemTime(Date.now() + 300_000)
        vi.advanceTimersByTime(500)
        expect(slider.value).toBe('64')
        expect(mi.setProperty).not.toHaveBeenCalled()
      })
    }

    it('cancels on panel close even when the card remains visible', async () => {
      const { open, find } = await render()
      const slider = (await open()).querySelector<HTMLInputElement>('input[type=range]')!
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      slider.focus()
      expect(wheel(slider)).toBe(true)
      find('dialog [aria-label="Close"]').click()
      await vi.advanceTimersByTimeAsync(500)
      expect(mi.setProperty).not.toHaveBeenCalled()
    })

    for (const pointer of [false, true]) {
      it('yields to a new ' + (pointer ? 'drag' : 'key press'), async () => {
        const { slider, advance } = await focused()
        wheel(slider)
        move(slider, 89)
        change(slider, '89')
        expect(slider.value).toBe('65')
        if (pointer) press(slider)
        else slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
        expect(slider.value).toBe('64')
        expect(wheel(slider)).toBe(false)
        move(slider, 63)
        await advance(500)
        expect(mi.setProperty).not.toHaveBeenCalled()
        if (pointer) change(slider, '63')
        else slider.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft' }))
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(expect.anything(), 2, 2, 'level', 63)
      })
    }

    function levelReport(level: number, ticket: string, local = false) {
      const row = { ...brightness, state: value(level), control: { ...range, ticket } }
      return {
        ...available,
        local: local ? 'Active' : undefined,
        services: [{ ...light, properties: [light.properties[0], row] }],
      }
    }

    for (const local of [false, true]) {
      for (const gap of [60, 300, 400, 600, 900]) {
        for (const input of ['wheel', 'key', 'drag']) {
          it(input + ' reaches 74 at ' + gap + ' ms intervals, local=' + local, async () => {
            const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
            let level = 64
            let serial = 0
            const ticket = () => 'grant-' + ++serial
            mi.getReadings.mockImplementation(async () => {
              if (serial) await wait(local ? 75 : 350)
              return levelReport(level, ticket(), local)
            })
            mi.setProperty.mockImplementation(async (_device, _siid, _piid, _grant, next) => {
              await wait(local ? 150 : 700)
              level = next
              return local
                ? { ...matched(next), view: levelReport(level, ticket(), true) }
                : matched(next, ticket())
            })
            const { slider, advance, fixture } = await focused()
            for (let step = 0; step < 10; step++) {
              if (input === 'wheel') expect(wheel(slider)).toBe(true)
              else {
                const key = { key: 'ArrowRight' }
                if (input === 'key') slider.dispatchEvent(new KeyboardEvent('keydown', key))
                else press(slider)
                const next = slider.valueAsNumber + 1
                move(slider, next)
                change(slider, String(next))
                if (input === 'key') slider.dispatchEvent(new KeyboardEvent('keyup', key))
              }
              await advance(gap)
            }
            await advance(15_000)
            expect(level).toBe(74)
            expect(slider.value).toBe('74')
            expect(document.activeElement).toBe(slider)
            expect(fixture.componentInstance.controls()!.pending()).toBe(false)
            const calls = mi.setProperty.mock.calls
            expect(new Set(calls.map((call) => call[3])).size).toBe(calls.length)
            if (input === 'wheel' && gap === 60) expect(calls).toHaveLength(1)
          })
        }
      }
    }

    // A reply during the next burst retires the old grant, not the user's
    // new step. Release must reconcile it against the waiting report.
    for (const reply of ['new report', 'rotated grant']) {
      it('releases the next wheel edit with a fresh ticket after a ' + reply, async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise).mockReturnValueOnce(pending().promise)
        const { slider, advance } = await focused()
        wheel(slider)
        await advance(300)
        expect(wheel(slider)).toBe(true)
        expect(slider.value).toBe('66')
        const report = levelReport(65, 'fresh')
        mi.getReadings.mockResolvedValueOnce(report)
        first.resolve(reply === 'new report' ? { ...matched(65), view: report } : matched(65))
        await advance(500)
        expect(slider.value).toBe('66')
        expect(mi.setProperty.mock.calls.map((call) => call.slice(3))).toEqual([
          ['level', 65],
          ['fresh', 66],
        ])
      })
    }

    for (const reply of ['off', 'pending', 'unknown']) {
      it('does not send a wheel step across a reply of ' + reply, async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { slider, advance } = await focused()
        wheel(slider)
        await advance(300)
        wheel(slider)
        const off = levelReport(65, 'fresh')
        off.services[0].properties[0] = power
        if (reply === 'off') first.resolve({ ...matched(65), view: off })
        if (reply === 'pending') first.resolve({ ...matched(65), pending: true })
        if (reply === 'unknown') first.resolve({ kind: 'Unknown' })
        await advance(15_000)
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(expect.anything(), 2, 2, 'level', 65)
      })
    }

    it('cannot queue brightness behind a switch-off before the next paint', async () => {
      mi.setProperty.mockReturnValueOnce(pending().promise)
      const { slider, fixture, find, host, advance } = await focused()
      const write = vi.spyOn(fixture.componentInstance.controls()!, 'write')
      wheel(slider)
      find('article [role=switch]').click()
      vi.advanceTimersByTime(300)
      await advance(1)
      expect(write).toHaveBeenCalledTimes(1)
      expect(host.querySelector('article input[type=range]')).toBeNull()
      expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        2,
        1,
        'switch',
        false
      )
    })
  })

  it('consumes only an active slider Escape and rejects late release', async () => {
    const { open, settle } = await render()
    const panel = await open()
    const slider = panel.querySelector<HTMLInputElement>('input[type=range]')!
    slider.focus()
    const escape = () =>
      slider.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true })
      )
    press(slider)
    move(slider, 76)
    expect(escape()).toBe(false)
    await settle()
    expect(slider.value).toBe('64')
    expect(panel.open && document.activeElement === slider).toBe(true)
    change(slider, '76')
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(escape()).toBe(true)
  })

  for (const cause of ['saved', 'memory', 'lan', 'superseded']) {
    it('publishes only a consistent pair of grants after renewal during ' + cause, async () => {
      if (cause === 'lan') mi.readLanControl.mockResolvedValueOnce({ kind: 'Renewed' })
      else
        mi.getReadings.mockImplementationOnce(async () => {
          if (cause !== 'memory') session.set({ id: 1, revision: 1 })
          return cause === 'superseded' ? snapshot : { kind: 'Renewed' }
        })
      const { find, settle } = await render()
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      expect(mi.readLanControl).toHaveBeenCalledTimes(cause === 'lan' ? 2 : 1)
      expect(mi.setLight).not.toHaveBeenCalled()
      find('article app-lan-control [role=switch]').click()
      expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Lan', 'lan', true)
    })
  }

  it('stops after a second renewal without exposing mixed grants', async () => {
    mi.readLanControl.mockResolvedValue({ kind: 'Renewed' })
    const { host, settle } = await render()
    await settle()
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(host.querySelector('article [role=switch]')).toBeNull()
    expect(host.textContent).toContain('Retry status')
  })

  async function clockCard(lanControl = false) {
    const card = await render({ ...bulb, lanControl }, false)
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms)
      card.fixture.detectChanges()
    }
    card.show()
    await advance(5)
    return { ...card, advance }
  }
  it('keeps an idle visible card ready for one tap after six minutes, never polls while hidden', async () => {
    const { advance, find, show } = await clockCard()
    await advance(360000)
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    find('article app-property-control button').click()
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
    await advance(10)
    show(false)
    await advance(900000)
    expect(mi.getReadings).toHaveBeenCalledTimes(3)
    show()
    await advance(10)
    expect(mi.getReadings).toHaveBeenCalledTimes(4)
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
  })

  it('renews actionable cloud controls without polling a failed LAN check', async () => {
    mi.readLanControl.mockResolvedValue({ kind: 'Unavailable' })
    const { host, find, advance } = await clockCard(true)
    await advance(360000)
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(mi.readLanControl).toHaveBeenCalledTimes(1)
    expect(host.textContent).not.toContain('Retry status')
    expect(host.querySelector('article app-lan-control')).toBeNull()
    find('article app-property-control button').click()
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
  })

  it('rechecks a busy LAN once per conflict on renewal, never a failed one', async () => {
    mi.readLanControl
      .mockResolvedValueOnce({ kind: 'Busy' })
      .mockResolvedValueOnce(lan)
      .mockResolvedValueOnce({ kind: 'Busy' })
      .mockResolvedValueOnce({ kind: 'Busy' })
      .mockResolvedValue({ kind: 'Unavailable' })
    const { host, advance, fixture } = await clockCard(true)
    const lanState = () => fixture.componentInstance.controls()!.lan()?.kind
    expect(lanState()).toBe('Busy')
    expect(host.querySelector('article app-lan-control')).toBeNull()
    await advance(271000)
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
    expect(host.querySelector('article [role=switch]')).not.toBeNull()
    await advance(271000)
    expect(lanState()).toBe('Busy')
    await advance(271000)
    await advance(810000)
    expect(mi.getReadings).toHaveBeenCalledTimes(7)
    expect(mi.readLanControl).toHaveBeenCalledTimes(4)
    expect(lanState()).toBe('Busy')
    expect(host.querySelector('article app-lan-control')).toBeNull()
    expect(host.textContent).not.toContain('Retry status')
    expect(mi.setLight).not.toHaveBeenCalled()
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('gives a busy LAN-only card one renewal and no failed LAN check', async () => {
    mi.getReadings.mockResolvedValue({ ...available, services: [] })
    for (const kind of ['Busy', 'Unavailable']) {
      mi.getReadings.mockClear()
      mi.readLanControl.mockReset().mockResolvedValue({ kind })
      const { advance, fixture } = await clockCard(true)
      await advance(1200000)
      const reads = kind === 'Busy' ? 2 : 1
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
      expect(mi.readLanControl).toHaveBeenCalledTimes(reads)
      fixture.destroy()
      vi.useRealTimers()
    }
  })

  it('reports a busy device without dropping a queued renewal or replaying the tap', async () => {
    const { host, find, advance } = await clockCard()
    const wait = pending()
    TestBed.inject(ReadQueue).enqueue(bulb.did, async () => {
      await wait.promise
    })
    await advance(275000)
    find('article app-property-control button').click()
    await advance(5)
    expect(host.textContent).toContain('Device busy. Nothing sent.')
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
    wait.resolve(null)
    await advance(5)
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(mi.setProperty).not.toHaveBeenCalled()
    find('article app-property-control button').click()
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
  })

  it('defers refresh during a drag, retires it at expiry and rejects the late change', async () => {
    const { host, advance } = await clockCard()
    const slider = host.querySelector<HTMLInputElement>('input[type=range]')!
    press(slider)
    move(slider, 85)
    await advance(299900)
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
    expect(slider.value).toBe('85')
    await advance(1000)
    expect(slider.value).toBe('64')
    change(slider, '85')
    expect(mi.setProperty).not.toHaveBeenCalled()
  })
  it('clears drafts on hide even without focus loss', async () => {
    const { host, show, settle } = await render()
    const slider = host.querySelector<HTMLInputElement>('input[type=range]')!
    press(slider)
    move(slider, 88)
    await settle()
    show(false)
    await settle()
    expect(slider.value).toBe('64')
    change(slider, '88')
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  for (const kind of ['Offline', 'Unsupported', 'Busy', 'SpecUnavailable', 'Failed']) {
    it('does not schedule stale notices or automatic retries for ' + kind, async () => {
      if (kind === 'Failed') mi.getReadings.mockRejectedValue('private')
      else mi.getReadings.mockResolvedValue({ kind })
      const { advance, host } = await clockCard()
      await advance(600000)
      expect(host.textContent).not.toContain('out of date')
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
    })
  }

  it('keeps a stable inert draft through a failed automatic refresh and recovery', async () => {
    const { open, button, settle, fixture } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    const first = panel.querySelector('[data-key]')
    mi.getReadings.mockRejectedValueOnce('failed')
    fixture.componentInstance.controls()!.refresh('renew')
    await settle()
    expect(panel.querySelector('[data-key]')).toBe(first)
    expect(panel.querySelector('input,select,[role=switch]')).toBeNull()
    button('Back').click()
    await settle()
    button('Retry status').click()
    await settle()
    expect(panel.querySelector('app-shortcut-order')).toBeNull()
    expect(panel.textContent).toContain('Edit card')
  })

  it('formats units and labeled empty values without treating arbitrary RGB as colors', () => {
    const row = {
      ...brightness,
      control: undefined,
      format: 'uint8',
      hint: 'Brightness' as const,
      state: { kind: 'Value' as const, value: 42, choice: null },
    }
    expect(format(row)).toBe('42%')
    expect(format({ ...row, unit: 'kelvin' })).toBe('42 K')
    expect(format({ ...row, unit: 'celsius' })).toBe('42 °C')
    expect(
      format({ ...row, unit: null, state: { ...row.state, value: '', choice: 'Quiet' } }, true)
    ).toBe('Quiet (“”)')
    expect(format({ ...row, hint: 'Rgb', state: { ...row.state, value: 'invalid' } })).toBe(
      'Unavailable'
    )
  })

  it('waits to refresh in the same two read slots and leaves queued cards usable', async () => {
    const cards = await Promise.all(
      ['1', '2', '3', '4'].map((did) => render({ ...bulb, did, lanControl: false }, false))
    )
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    for (const card of cards) card.show()
    await vi.advanceTimersByTimeAsync(1)
    for (const card of cards) card.fixture.detectChanges()
    const a = pending(),
      b = pending()
    mi.getReadings.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    await vi.advanceTimersByTimeAsync(275000)
    expect(mi.getReadings).toHaveBeenCalledTimes(6)
    cards[2].find('article app-property-control button').click()
    cards[3].show(false)
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ did: '3' }),
      2,
      1,
      'switch',
      false
    )
    a.resolve(snapshot)
    b.resolve(snapshot)
    await vi.advanceTimersByTimeAsync(10)
    expect(mi.getReadings.mock.calls.slice(4).map(([d]) => d.did)).toEqual(['1', '2', '3'])
  })

  it('stops before a second request when a card leaves the screen mid-refresh', async () => {
    const wait = pending()
    mi.getReadings.mockReturnValueOnce(wait.promise)
    const { show, settle } = await render()
    show(false)
    wait.resolve(snapshot)
    await settle()
    expect(mi.readLanControl).not.toHaveBeenCalled()
    show()
    await settle()
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(mi.readLanControl).toHaveBeenCalledTimes(1)
  })

  it('discards in-flight grants when another device renews a memory-only session', async () => {
    const wait = pending()
    mi.readLanControl.mockReturnValueOnce(wait.promise)
    const desk = await render()
    mi.getReadings.mockImplementationOnce(async () => {
      session.set({ id: 1, revision: 1 })
      return { kind: 'Renewed' }
    })
    await render({ ...bulb, did: 'other', lanControl: false })
    wait.resolve({ ...lan, ticket: 'previous-session' })
    await expect.poll(() => mi.readLanControl.mock.calls.length).toBe(2)
    await desk.settle()
    desk.find('article app-lan-control [role=switch]').click()
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Lan', 'lan', true)
  })

  it('retains read-only outage values without repeatedly refreshing the registry', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      verifySpec: true,
      services: [
        {
          siid: 2,
          label: 'Sensor',
          properties: [{ piid: 1, hint: 'AirTemperature', unit: 'celsius', state: value(21) }],
        },
      ],
    })
    const { host, advance } = await clockCard()
    await advance(600000)
    expect(host.textContent).toContain('21 °C')
    expect(host.textContent).toContain('Read-only')
    expect(host.querySelector('app-property-control, [role=switch]')).toBeNull()
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
  })

  it('resets a rejected black draft when the current valid color is selected again', async () => {
    const { open, settle } = await render()
    const panel = await open()
    const picker = panel.querySelector<HTMLInputElement>('input[type=color]')!
    for (const hex of ['#000000', '#ff8000']) {
      picker.click()
      change(picker, hex)
      await settle()
      expect(!!panel.querySelector('[role=alert]')).toBe(hex === '#000000')
    }
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('limits initial work to two visible online devices, serializes LAN and drops hidden or destroyed waiters', async () => {
    const first = pending(),
      second = pending(),
      network = pending()
    mi.getReadings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    mi.readLanControl.mockReturnValueOnce(network.promise)
    const cards = []
    for (let i = 1; i <= 6; i++)
      cards.push(await render({ ...bulb, did: String(i), isOnline: i !== 6 }, false))
    expect(mi.getReadings).not.toHaveBeenCalled()
    for (const card of cards) {
      card.show()
      card.show()
    }
    expect(mi.getReadings.mock.calls.map(([d]) => d.did)).toEqual(['1', '2'])
    cards[2].show(false)
    cards[3].fixture.destroy()
    first.resolve(snapshot)
    await cards[0].settle()
    // The card is usable now. Other first reads go before its LAN setting.
    expect(mi.getReadings.mock.calls.map(([d]) => d.did)).toEqual(['1', '2', '5'])
    expect(cards[0].host.querySelector('article input[type=range]')).not.toBeNull()
    expect(cards[0].host.querySelector('article app-lan-control')).toBeNull()
    await expect.poll(() => mi.readLanControl.mock.calls.map(([d]) => d.did)).toEqual(['1'])
    network.resolve(lan)
    second.resolve(snapshot)
    await cards[1].settle()
    expect(cards[5].host.textContent).toContain('Offline')
    expect(mi.setLight).not.toHaveBeenCalled()
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(mi.invokeAction).not.toHaveBeenCalled()
  })

  it('explains LAN control on each card without changing the light', async () => {
    const other = await render({ ...bulb, did: '2' })
    const { find, settle } = await render()
    const row = 'article app-lan-control'
    const help = find(row + ' app-help-tip button')
    const tip = find(row + ' [role=tooltip]')
    const control = find(row + ' [role=switch]')
    expect(find(row + ' .lan-row > span').textContent).toBe('Yeelight LAN control')
    expect(help.getAttribute('aria-label')).toBe('About Yeelight LAN control')
    expect(control.getAttribute('aria-label')).toBe('Yeelight LAN control · ' + bulb.name)
    expect(help.getAttribute('aria-describedby')).toBe(tip.id)
    expect(other.find(row + ' [role=tooltip]').id).not.toBe(tip.id)
    expect(tip.classList.contains('invisible')).toBe(true)
    help.focus()
    await settle()
    expect(tip.classList.contains('invisible')).toBe(false)
    expect(tip.textContent).toContain('Yeelight setting uses Xiaomi Cloud')
    expect(tip.textContent).toContain('without a password')
    expect(control.getAttribute('aria-description')).toBe(tip.textContent?.trim())
    help.click()
    help.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await settle()
    expect(tip.classList.contains('invisible')).toBe(true)
    expect(control.getAttribute('aria-checked')).toBe('false')
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('by default only enables LAN from the card and keeps the full switch in Device info', async () => {
    const { find, open, button, settle } = await render()
    const control = find('article app-lan-control [role=switch]')
    expect(control.getAttribute('aria-description')).toContain('local network')
    expect(control.getAttribute('aria-checked')).toBe('false')
    const ack = pending()
    mi.setLight.mockReturnValueOnce(ack.promise).mockResolvedValueOnce(matched(false))
    control.focus()
    control.click()
    control.click()
    find('article app-property-control button').click()
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Lan', 'lan', true)
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(control.getAttribute('aria-checked')).toBe('false')
    ack.resolve(matched(true))
    await settle()
    expect(find('article app-lan-control')).toBeNull()
    expect(document.activeElement).toBe(find('article [aria-label="Refresh device"]'))
    control.click()
    expect(mi.setLight).toHaveBeenCalledTimes(1)
    await open()
    button('Device info').click()
    await settle()
    const full = find('dialog app-lan-control [role=switch]')
    expect(full.getAttribute('aria-checked')).toBe('true')
    full.click()
    expect(mi.setLight).toHaveBeenLastCalledWith(bulb, 'Lan', 'rotated', false)
    await settle()
    expect(full.getAttribute('aria-checked')).toBe('false')
    expect(find('article app-lan-control [role=switch]').getAttribute('aria-checked')).toBe('false')
    expect(mi.readLanControl).toHaveBeenCalledTimes(1)
  })

  it('retains no LAN ticket from pending or unverified replies and never retries a send', async () => {
    const { find, settle, host, open, button } = await render()
    const next = pending()
    mi.readLanControl.mockReturnValueOnce(next.promise)
    mi.setLight.mockResolvedValueOnce({ ...matched(true), pending: true })
    const control = find('article app-lan-control [role=switch]')
    control.click()
    await expect.poll(() => mi.readLanControl.mock.calls.length).toBe(2)
    control.click()
    expect(mi.setLight).toHaveBeenCalledTimes(1)
    next.resolve({ kind: 'Available', enabled: true, ticket: 'confirmed' })
    await settle()
    expect(find('article app-lan-control')).toBeNull()
    expect(host.textContent).toContain('Pending')
    mi.setLight.mockResolvedValueOnce({
      kind: 'Acknowledged',
      pending: false,
      check: { kind: 'Unavailable' },
    })
    mi.readLanControl.mockRejectedValueOnce('private')
    await open()
    button('Device info').click()
    await settle()
    find('dialog app-lan-control [role=switch]').click()
    await expect.poll(() => mi.readLanControl.mock.calls.length).toBe(3)
    await settle()
    expect(mi.setLight).toHaveBeenLastCalledWith(bulb, 'Lan', 'confirmed', false)
    expect(mi.setLight).toHaveBeenCalledTimes(2)
    expect(find('article app-lan-control [role=switch]')).toBeNull()
    expect(host.textContent).toContain('unconfirmed')
    expect(host.textContent).not.toContain('private')
  })

  it('ignores a late LAN read after device replacement', async () => {
    const late = pending()
    mi.readLanControl.mockReturnValueOnce(late.promise)
    const { replace, find, settle } = await render()
    await replace({ ...bulb, did: 'other', lanControl: false })
    late.resolve({ kind: 'Available', enabled: true, ticket: 'old' })
    await settle()
    expect(find('article app-lan-control')).toBeNull()
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('retries a missed Yeelight check on card refresh but not inventory refresh', async () => {
    mi.getDevice.mockResolvedValueOnce({ ...bulb })
    mi.readLanControl.mockRejectedValueOnce(Error('timeout'))
    const { find, replace } = await render()
    await replace({ ...bulb })
    expect(mi.readLanControl).toHaveBeenCalledOnce()
    expect(find('article app-lan-control')).toBeNull()
    find('article [aria-label="Refresh device"]').click()
    await expect.poll(() => find('article app-lan-control [role=switch]')).not.toBeNull()
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('keeps a successful retry when Device info closes before the light answers', async () => {
    const late = pending()
    mi.readLanControl
      .mockResolvedValueOnce({ kind: 'Unavailable' })
      .mockReturnValueOnce(late.promise)
    const { find, open, button, settle } = await render()
    await open()
    button('Device info').click()
    await settle()
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
    button('Back').click()
    await settle()
    late.resolve(lan)
    await expect.poll(() => find('article app-lan-control [role=switch]')).not.toBeNull()
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('waits for Device info after a failed check on an unfamiliar light', async () => {
    const device = { ...bulb, model: 'yeelink.light.future' }
    mi.getReadings.mockResolvedValue({ kind: 'NoSpec' })
    mi.readLanControl.mockResolvedValueOnce({ kind: 'Unavailable' })
    const { find, replace, open, button, settle } = await render(device)
    await replace({ ...device })
    expect(mi.readLanControl).toHaveBeenCalledOnce()
    expect(find('article app-lan-control')).toBeNull()
    await open()
    button('Device info').click()
    await settle()
    await expect
      .poll(() => find('dialog app-lan-control [role=switch]')?.getAttribute('aria-checked'))
      .toBe('false')
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
    expect(find('article app-lan-control [role=switch]')).not.toBeNull()
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('never assumes LAN from a model, invents Off or exposes a raw error', async () => {
    mi.readLanControl.mockResolvedValueOnce({ kind: 'Busy' }).mockRejectedValueOnce('private')
    mi.getReadings.mockResolvedValue({ kind: 'Unsupported' })
    const { host, find, button, settle, replace } = await render()
    expect(find('article app-lan-control')).toBeNull()
    button('Retry status').click()
    await settle()
    expect(find('article app-lan-control')).toBeNull()
    expect(host.textContent).not.toMatch(/private|Off/)
    expect(find('[role=switch]')).toBeNull()
    await replace({ ...bulb, model: 'yeelink.light.mbulb3', lanControl: false })
    expect(find('app-lan-control')).toBeNull()
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
  })

  it('keeps a local slider draft through repeated key changes and commits only once per gesture', async () => {
    const { host, settle } = await render()
    const slider = host.querySelector<HTMLInputElement>('input[type=range]')!
    function move(n: number) {
      slider.value = String(n)
      slider.dispatchEvent(new Event('input'))
    }
    press(slider)
    move(65)
    move(66)
    expect(mi.setProperty).not.toHaveBeenCalled()
    slider.dispatchEvent(new Event('change'))
    slider.dispatchEvent(new Event('change'))
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(bulb, 2, 2, 'level', 66)
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    const next = host.querySelector<HTMLInputElement>('input[type=range]')!
    for (const n of [65, 66, 67]) {
      next.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', repeat: n !== 65 }))
      next.value = String(n)
      next.dispatchEvent(new Event('input'))
      next.dispatchEvent(new Event('change'))
    }
    next.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' }))
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
    next.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight' }))
    await settle()
    expect(mi.setProperty).toHaveBeenCalledTimes(2)
    expect(mi.setProperty).toHaveBeenLastCalledWith(bulb, 2, 2, 'level', 67)
    expect(mi.getReadings).toHaveBeenCalledTimes(3)
  })

  it('sends black once for an exact published RGB setting that includes zero', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [
        {
          siid: 71,
          label: 'Station',
          properties: [
            {
              ...color,
              control: {
                setting: true,
                ticket: 'exact',
                domain: { kind: 'Rgb', allowBlack: true },
              },
            },
          ],
        },
      ],
    })
    const { open, settle } = await render(station)
    const dialog = await open()
    expect(dialog.textContent).toContain('Station · Color')
    const picker = dialog.querySelector<HTMLInputElement>('input[type=color]')!
    picker.click()
    picker.value = '#000000'
    picker.dispatchEvent(new Event('change'))
    picker.dispatchEvent(new Event('change'))
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(station, 71, 4, 'exact', 0)
    expect(dialog.textContent).not.toContain('other than black')
  })

  it('shows one color5 picker per surface, ignores black and never grants one to color2', async () => {
    const { host, open, settle, replace } = await render()
    const dialog = await open()
    expect(dialog.querySelectorAll('input[type=color]')).toHaveLength(1)
    expect(dialog.textContent).not.toContain('16744448')
    const picker = dialog.querySelector<HTMLInputElement>('input[type=color]')!
    picker.click()
    picker.value = '#000000'
    picker.dispatchEvent(new Event('change'))
    await settle()
    expect(dialog.textContent).toContain('other than black')
    picker.click()
    picker.value = '#0102ff'
    picker.dispatchEvent(new Event('input'))
    expect(mi.setLight).not.toHaveBeenCalled()
    picker.dispatchEvent(new Event('change'))
    picker.dispatchEvent(new Event('change'))
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Rgb', 'color', 0x0102ff)
    await settle()
    mi.getReadings.mockResolvedValue({ ...available, services: [light] })
    await replace({ ...bulb, model: 'yeelink.light.color2' })
    await open()
    expect(host.querySelector('input[type=color]')).toBeNull()
    expect(host.textContent).toContain('#FF8000')
  })

  it('sends a single color preset through the existing RGB grant and drops it when the grant disappears', async () => {
    const { find, settle } = await render()
    const amber = find('article [aria-label^="Amber"]')
    const ready = pending()
    mi.setLight.mockReturnValueOnce(ready.promise)
    mi.getReadings.mockResolvedValueOnce({ ...available, services: [light] })
    amber.click()
    amber.click()
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(bulb, 'Rgb', 'color', 0xffac44)
    ready.resolve(matched(0xffac44))
    await settle()
    await expect.poll(() => !!find('article [aria-label^="Amber"]')).toBe(false)
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
  })

  it('keeps lamp15 main and ambient separate even when aggregate power says on', async () => {
    const lamp = { ...bulb, model: 'yeelink.light.lamp15' }
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [
        { ...light, properties: [{ ...power, state: value(true), control: undefined }] },
        {
          siid: 7,
          label: 'Indicator',
          properties: [{ ...power, hint: 'Indicator', control: undefined }],
        },
      ],
      lights: [
        { field: 'Power', state: value(false), control: toggle },
        { field: 'BackgroundPower', state: value(true), control: { ...toggle, ticket: 'ambient' } },
        { field: 'BackgroundBrightness', state: value(40), control: range },
      ],
    })
    const { host, find, settle } = await render(lamp)
    expect(host.textContent).toContain('Main off, Ambient on')
    expect(host.querySelector('[aria-label^="Ambient brightness"]')).not.toBeNull()
    expect(host.textContent).not.toContain('Switch Status')
    find('[aria-label^="Ambient light"]').click()
    await settle()
    expect(mi.setLight).toHaveBeenCalledExactlyOnceWith(lamp, 'BackgroundPower', 'ambient', false)
    find('[aria-label^="Power"]').click()
    expect(mi.setLight).toHaveBeenLastCalledWith(lamp, 'Power', 'switch', true)
  })

  it('releases action confirmation when power takes over and accepts the next tap', async () => {
    const report = (on: boolean) => ({
      ...available,
      services: [
        { ...light, properties: [{ ...power, state: value(on) }] },
        ...actionView(command('Generic', 'Stop', 6)).services,
      ],
    })
    mi.getReadings.mockResolvedValueOnce(report(true)).mockResolvedValue(report(false))
    mi.setProperty.mockResolvedValueOnce(matched(false))
    const { button, find, settle, open, fixture } = await render(station)
    await open()
    button('Controls · Stop #4.6').click()
    await settle()
    expect(button('Confirm Stop')).toBeTruthy()
    const togglePower = () => find('dialog [role=switch]')
    togglePower().click()
    await settle()
    const controls = fixture.componentInstance.controls()!
    await expect.poll(() => controls.pending()).toBe(false)
    expect(togglePower().getAttribute('aria-checked')).toBe('false')
    mi.getReadings.mockResolvedValue(report(true))
    togglePower().click()
    await settle()
    await expect
      .poll(() => mi.setProperty.mock.calls.map((args) => args.at(-1)))
      .toEqual([false, true])
    expect(mi.invokeAction).not.toHaveBeenCalled()
  })

  function fanFixture() {
    const fan = { ...bulb, model: 'zhimi.fan.za5', lanControl: false }
    const choice = (labels: string[], start = 0) => ({
      ticket: 'fan',
      domain: { kind: 'Choice', options: labels.map((label, i) => ({ label, value: i + start })) },
    })
    const speed = {
      piid: 2,
      hint: 'Speed',
      state: value(2),
      control: choice(['1', '2', '3', '4'], 1),
    }
    const mode = {
      piid: 5,
      hint: 'Mode',
      state: value(1, 'Straight Wind'),
      control: choice(['Natural Wind', 'Straight Wind']),
    }
    const debug = { piid: 7, label: 'Vendor debug', state: value(1820) }
    const view = (level: unknown) => ({
      ...available,
      services: [{ siid: 2, label: 'Fan', properties: [power, level, mode, debug] }],
    })
    mi.getReadings.mockResolvedValue(view(speed))
    return { fan, speed, view }
  }

  it('withdraws a queued speed when its pending mode is reversed', async () => {
    const { fan } = fanFixture()
    const first = pending()
    mi.setProperty.mockReturnValueOnce(first.promise)
    const { button, settle, fixture } = await render(fan)
    button('Natural Wind').click()
    await settle()
    button('4').click()
    await settle()
    const speed = () =>
      fixture.componentInstance
        .controls()!
        .view()!
        .sections[0].fields.find((field) => field.hint === 'Speed')!.row.state
    expect(speed()).toMatchObject({ value: 4 })
    button('Straight Wind').click()
    await settle()
    expect(speed()).toMatchObject({ value: 2 })
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
    first.resolve(matched(0))
  })

  it('previews the same full-width choice groups and selection without live controls', async () => {
    const { fan } = fanFixture()
    const { open, button, settle, host } = await render(fan)
    const panel = await open()
    button('Edit card').click()
    await settle()
    const groups = (parent: Element) =>
      Array.from(parent.querySelectorAll('.shortcut-tiles > .full'), (tile) =>
        Array.from(tile.querySelectorAll('.choice-row .btn'), (option) => [
          option.textContent?.trim(),
          option.classList.contains('btn-ghost'),
        ])
      )
    const preview = groups(panel)
    expect(panel.querySelector('.choice-row > span')?.textContent?.trim()).toBe('Speed')
    expect(preview.map((row) => row.map(([label]) => label))).toEqual([
      ['1', '2', '3', '4'],
      ['Natural Wind', 'Straight Wind'],
    ])
    expect(panel.querySelector('.layout-pick :is(button, select, input, [role=group])')).toBeNull()
    panel.querySelector<HTMLElement>('.choice-row span')!.click()
    await settle()
    expect(panel.textContent).toContain('Always full width')
    button('Done').click()
    await settle()
    expect(groups(host.querySelector('article')!)).toEqual(preview)
    const title = host.querySelector('article [role=group][aria-label^="Speed"] > span')
    expect(title?.textContent?.trim()).toBe('Speed')
    expect(title?.classList.contains('sr-only')).toBe(false)
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('keeps localized speed labels paired with their nonsequential codes', async () => {
    const { fan, speed, view } = fanFixture()
    mi.getReadings.mockResolvedValue(
      view({
        ...speed,
        piid: 9,
        state: value(17, '静音'),
        control: {
          ticket: 'localized',
          domain: {
            kind: 'Choice',
            options: [
              { value: 17, label: '静音' },
              { value: 0, label: '強風' },
            ],
          },
        },
      })
    )
    const { button, settle } = await render(fan)
    expect(button('静音').getAttribute('aria-pressed')).toBe('true')
    button('強風').click()
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(fan, 2, 9, 'localized', 0)
  })

  it('uses only granted fan levels and sends numeric mode zero directly', async () => {
    const { fan, speed, view } = fanFixture()
    const { button, host, settle, replace, open } = await render(fan)
    button('4').click()
    await settle()
    expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(fan, 2, 2, 'fan', 4)
    button('Natural Wind').click()
    await settle()
    expect(mi.setProperty).toHaveBeenLastCalledWith(fan, 2, 5, 'fan', 0)
    expect(host.textContent).not.toContain('Vendor debug')
    const fanPanel = await open()
    expect(fanPanel.querySelector('[role=group] span')?.classList.contains('sr-only')).toBe(false)
    mi.getReadings.mockResolvedValue(view({ ...speed, control: undefined }))
    await replace({ ...fan, model: 'dmaker.fan.p5' })
    expect(host.querySelector('[role=group][aria-label^="Speed"]')).toBeNull()
    expect(button('Straight Wind')).toBeDefined()
    const panel = await open()
    const select = panel.querySelector('select')!
    press(select)
    select.value = '0'
    select.dispatchEvent(new Event('change'))
    await settle()
    expect(mi.setProperty).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'dmaker.fan.p5' }),
      2,
      5,
      'fan',
      0
    )
  })

  it('renders sensor values without write affordances', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [
        {
          siid: 2,
          properties: [
            { piid: 1, hint: 'AirTemperature', unit: 'celsius', state: value(22.4) },
            { piid: 2, hint: 'Humidity', unit: 'percentage', state: value(48.5) },
            { piid: 3, hint: 'Battery', unit: 'percentage', state: value(87) },
          ],
        },
      ],
    })
    const { host } = await render({ ...bulb, model: 'miaomiaoce.sensor_ht.t2', lanControl: false })
    expect(Array.from(host.querySelectorAll('dd'), (e) => e.textContent?.trim())).toEqual([
      '22.4 °C',
      '48.5%',
      '87%',
    ])
    expect(host.querySelector('input,select,[role=switch]')).toBeNull()
  })

  it.each(['Play', 'Yeelight LAN control'])(
    'keeps only the last %s outcome beside a keyed property warning',
    async (label) => {
      const play = { ...command('Playback', 'Play', 3), playback: 'play' }
      mi.getReadings.mockImplementation(async () => ({
        ...available,
        services: [light, ...actionView(play).services],
      }))
      mi.setProperty.mockResolvedValue({ kind: 'Rejected' })
      mi.setLight.mockResolvedValue({ kind: 'Rejected' })
      const { fixture, find, button, settle } = await render(label === 'Play' ? station : bulb)
      const card = fixture.componentInstance.controls()!
      find('article [role=switch]').click()
      await settle()
      const warning = 'Power · Request rejected.'
      expect(card.message()).toBe(warning)
      for (let i = 0; i < 3; i++) {
        if (label === 'Play') button('Play').click()
        else find('article app-lan-control [role=switch]').click()
        await settle()
        await settle()
      }
      expect(label === 'Play' ? mi.invokeAction : mi.setLight).toHaveBeenCalledTimes(3)
      const outcome = label === 'Play' ? 'Sent. Completion unconfirmed.' : 'Request rejected.'
      expect(card.message()).toBe(warning + ' ' + label + ' · ' + outcome)
      card.refresh('manual')
      await settle()
      expect(card.message()).toBe('')
    }
  )

  it('keeps sorted playback on a mixed service and confirms Stop only in the panel', async () => {
    const play = { ...command('Playback', 'Play', 3), playback: 'play' }
    const next = { ...command('Playback', 'Next', 4), playback: 'next' }
    const stop = command('Generic', 'Stop', 6)
    mi.getReadings.mockResolvedValue(actionView(next, stop, play))
    const { host, open, settle, button } = await render(station)
    const icons = (el: Element) =>
      Array.from(el.querySelectorAll('app-device-actions .btn-circle'), (b) =>
        b.textContent?.trim()
      )
    expect(icons(host)).toEqual(['Play', 'Next'])
    expect(host.querySelector('article')!.textContent).not.toContain('Stop')
    button('Play').click()
    await settle()
    expect(mi.invokeAction).toHaveBeenCalledExactlyOnceWith(station, 4, {
      action: play,
      inputs: [],
    })
    const panel = await open()
    expect(icons(panel)).toEqual(['Play', 'Next'])
    button('Controls · Stop #4.6').click()
    await settle()
    expect(mi.invokeAction).toHaveBeenCalledTimes(1)
    button('Confirm Stop').click()
    await settle()
    expect(mi.invokeAction).toHaveBeenLastCalledWith(station, 4, { action: stop, inputs: [] })
  })

  for (const mode of ['Playback', 'Identify']) {
    it(
      'sends a stateless ' + mode + ' action once and restores fresh controls after pending',
      async () => {
        const device = {
          ...bulb,
          model: mode === 'Playback' ? 'xiaomi.wifispeaker.lx06' : 'roborock.vacuum.a15',
          lanControl: false,
        }
        const actions = mode === 'Playback' ? ['Play', 'Pause', 'Next', 'Previous'] : ['Identify']
        const grants = actions.map((label, i) => ({
          ...command(mode, label, i + 1),
          playback: mode === 'Playback' ? ['play', 'pause', 'next', 'previous'][i] : undefined,
        }))
        mi.getReadings.mockResolvedValue(actionView(...grants))
        mi.invokeAction.mockResolvedValue({ kind: 'Pending' })
        const { host, button, settle } = await render(device)
        if (mode === 'Playback') {
          expect(
            Array.from(host.querySelectorAll('app-device-actions button'), (b) =>
              b.textContent?.trim()
            )
          ).toEqual(['Previous', 'Play', 'Pause', 'Next'])
        }
        const trigger = button(mode === 'Playback' ? 'Play' : 'Locate (may sound)')
        trigger.focus()
        trigger.click()
        trigger.click()
        await settle()
        expect(mi.invokeAction).toHaveBeenCalledExactlyOnceWith(device, 4, {
          action: grants[0],
          inputs: [],
        })
        expect(mi.getReadings).toHaveBeenCalledTimes(2)
        expect(host.textContent).toContain('Pending')
        expect(host.textContent).not.toMatch(/Playing|Completed/)
        expect(host.querySelector('dialog[open]')).toBeNull()
        expect(document.activeElement === trigger).toBe(true)
      }
    )
  }

  it.each([false, true])('confirms an addressed generic action with inputs %s', async (typed) => {
    const action = {
      ...command('Generic', typed ? 'Seek' : 'Stop', 6),
      inputs: typed
        ? [
            {
              piid: 1,
              label: 'Seek Time',
              unit: 'seconds',
              domain: { kind: 'Range', min: -30000, max: 30000, step: 10 },
            },
          ]
        : [],
    }
    mi.getReadings.mockResolvedValue(actionView(action))
    const { host, button, open, settle } = await render(station)
    expect(host.querySelector('app-device-actions')).toBeNull()
    const panel = await open()
    button('Controls · ' + action.label + ' #4.6').click()
    await settle()
    const confirm = button('Confirm ' + action.label)
    expect(panel.textContent).toContain('Xiaomi Cloud')
    if (typed) {
      const field = panel.querySelector<HTMLInputElement>('app-device-actions input')!
      for (const text of ['-11', '-10']) {
        field.value = text
        field.dispatchEvent(new Event('input'))
        await settle()
        expect(confirm.disabled).toBe(text === '-11')
      }
    }
    expect(mi.invokeAction).not.toHaveBeenCalled()
    confirm.click()
    confirm.click()
    await settle()
    expect(mi.invokeAction).toHaveBeenCalledExactlyOnceWith(station, 4, {
      action,
      inputs: typed ? [{ piid: 1, value: -10 }] : [],
    })
  })

  it('marks actions by service and action ID in Capabilities', async () => {
    mi.getReadings.mockResolvedValue(actionView(command('Generic', 'Stop', 6)))
    mi.getSpec.mockResolvedValue({
      services: [4, 5].map((iid) => ({
        iid,
        label: 'Controls',
        properties: [],
        actions: [{ iid: 6, label: 'Stop', inputs: [], outputs: [] }],
      })),
    })
    const { open, button, settle } = await render(station)
    const panel = await open()
    button('Device info').click()
    await settle()
    button('Capabilities').click()
    await settle()
    expect(panel.textContent).toContain('AIID 6 · Cloud action')
    expect(panel.textContent).toContain('AIID 6 · Unavailable')
  })

  it('dismisses a pending confirmation first even after tabbing to Device info', async () => {
    const action = {
      ...command('Adjust', 'Brightness Up', 2),
      inputs: [{ piid: 3, label: 'Amount', unit: 'percentage', domain: range.domain }],
    }
    mi.getReadings.mockResolvedValue(actionView(action))
    const { open, button, settle } = await render()
    const dialog = await open()
    const trigger = button('Brightness Up')
    trigger.click()
    await settle()
    const info = button('Device info')
    info.focus()
    const escape = () =>
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    expect(info.dispatchEvent(escape())).toBe(false)
    await settle()
    expect(dialog.open).toBe(true)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
    expect(trigger.dispatchEvent(escape())).toBe(true)
    expect(mi.invokeAction).not.toHaveBeenCalled()
  })

  it('requires a clean, validated, stepped form for relative and timed operations', async () => {
    const adjust = {
      ...command('Adjust', 'Color Temperature Up', 2),
      inputs: [
        {
          piid: 16,
          label: 'Amount',
          unit: 'kelvin',
          domain: { kind: 'Range', min: 100, max: 500, step: 100 },
        },
      ],
    }
    const fade = {
      ...command('Transition', 'Set Brightness', 3),
      inputs: [
        {
          piid: 3,
          label: 'Brightness',
          unit: 'percentage',
          domain: { kind: 'Range', min: 5, max: 100, step: 5 },
        },
        {
          piid: 2,
          label: 'Duration',
          unit: 'minutes',
          domain: { kind: 'Range', min: 1, max: 30, step: 1 },
        },
      ],
    }
    const lamp = { ...bulb, model: 'xiaomi.light.cd40', lanControl: false }
    mi.getReadings.mockResolvedValue(actionView(adjust, fade))
    const { host, button, open, settle } = await render(lamp)
    expect(host.querySelector('app-device-actions')).toBeNull()
    const dialog = await open()
    button('Color Temperature Up').click()
    await settle()
    const select = dialog.querySelector('select')!
    select.value = '200'
    select.dispatchEvent(new Event('change'))
    button('Cancel').click()
    await settle()
    button('Color Temperature Up').click()
    await settle()
    expect(dialog.querySelector('select')!.value).toBe('')
    button('Cancel').click()
    await settle()
    const trigger = button('Set Brightness')
    trigger.click()
    await settle()
    expect(host.querySelectorAll('dialog[open]')).toHaveLength(1)
    const [level, minutes] = Array.from(dialog.querySelectorAll('input'))
    const edit = (el: HTMLInputElement, v: string) => {
      el.value = v
      el.dispatchEvent(new Event('input'))
    }
    edit(minutes, '3')
    const confirm = button('Confirm Set Brightness')
    for (const v of ['0', '56', '105', '55.5', '']) {
      edit(level, v)
      await settle()
      expect(confirm.disabled).toBe(true)
    }
    edit(level, '55')
    await settle()
    expect(mi.invokeAction).not.toHaveBeenCalled()
    confirm.focus()
    confirm.click()
    confirm.click()
    await settle()
    expect(mi.invokeAction).toHaveBeenCalledExactlyOnceWith(lamp, 4, {
      action: fade,
      inputs: [
        { piid: 3, value: 55 },
        { piid: 2, value: 3 },
      ],
    })
    expect(document.activeElement === trigger).toBe(true)
  })

  it('handles successive Escape presses inside the editor and info before native dialog close', async () => {
    const { open, button, settle, find } = await render()
    const panel = await open()
    const escape = async () => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      expect(panel.dispatchEvent(event)).toBe(false)
      await settle()
      expect(panel.open).toBe(true)
    }
    button('Edit card').click()
    await settle()
    find('[data-key="Brightness"]').click()
    await settle()
    await escape()
    expect(find('[data-key="Brightness"]').getAttribute('aria-pressed')).toBe('false')
    await escape()
    expect(document.activeElement).toBe(button('Edit card'))
    button('Device info').click()
    await settle()
    await escape()
    expect(document.activeElement).toBe(button('Device info'))
  })

  it('offers Cancel only while the layout differs and discards it, keeping focus', async () => {
    const { open, button, settle, find, fixture } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    const head = panel.querySelector<HTMLButtonElement>('app-shortcut-order .sheet-head button')!
    expect(head.textContent?.trim()).toBe('Back')
    expect(head.classList.contains('icon-button')).toBe(true)
    const level = find('[data-key="Brightness"]')
    level.click()
    await settle()
    button('Full width').click()
    await settle()
    expect(head.textContent?.trim()).toBe('Cancel')
    expect(head.classList.contains('btn')).toBe(true)
    button('Auto').click()
    await settle()
    expect(panel.querySelector('app-shortcut-order .sheet-head button')).toBe(head)
    expect(head.textContent?.trim()).toBe('Back')
    find('[aria-label="Move earlier"]').click()
    await settle()
    head.focus()
    expect(head.textContent?.trim()).toBe('Cancel')
    head.click()
    await settle()
    expect(fixture.componentInstance.order()).toBeNull()
    expect(document.activeElement).toBe(button('Edit card'))
    button('Edit card').click()
    await settle()
    find('[data-key="Brightness"]').click()
    await settle()
    find('[aria-label="Move earlier"]').click()
    await settle()
    button('Done').click()
    await settle()
    expect(fixture.componentInstance.order()?.[0]).toEqual({ key: 'Brightness' })
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('treats a layout equal to the defaults as no choice', async () => {
    const { open, button, settle, find, fixture } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    const resetShown = () =>
      Array.from(panel.querySelectorAll('button')).some((b) => b.textContent.includes('Reset'))
    find('[data-key="Brightness"]').click()
    await settle()
    button('Auto').click()
    await settle()
    expect(resetShown()).toBe(false)
    button('Full width').click()
    await settle()
    expect(resetShown()).toBe(true)
    button('Auto').click()
    await settle()
    expect(resetShown()).toBe(false)
    button('Done').click()
    await settle()
    expect(fixture.componentInstance.order()).toBeNull()
  })

  for (const removed of [['Brightness'], ['Rgb', 'Brightness']]) {
    it(
      'keeps a choice of ' + (2 - removed.length) + ' while removed grants are missing',
      async () => {
        const { host, open, button, settle, find, fixture } = await render()
        const order = () => fixture.componentInstance.order()
        const head = () =>
          host.querySelector('app-shortcut-order .sheet-head button')!.textContent!.trim()
        const reset = () =>
          Array.from(host.querySelectorAll('button')).some((b) => b.textContent.includes('Reset'))
        const edit = async () => {
          await open()
          button('Edit card').click()
          await settle()
        }
        const read = async (granted: boolean) => {
          mi.getReadings.mockResolvedValue({
            ...snapshot,
            services: [
              {
                ...light,
                properties: [
                  light.properties[0],
                  { ...brightness, control: granted || removed.length > 1 ? range : undefined },
                  color,
                ],
              },
            ],
            lights: [
              {
                ...snapshot.lights[0],
                control: granted || !removed.includes('Rgb') ? rgb : undefined,
              },
            ],
          })
          fixture.componentInstance.controls()!.refresh('manual')
          await settle()
        }
        await edit()
        for (const key of removed) {
          find('[data-key="' + key + '"]').click()
          await settle()
          button('Remove').click()
          await settle()
        }
        button('Done').click()
        await settle()
        const choice = order()
        expect(choice).not.toBeNull()

        // The defaults shrink to the choice. An unchanged Done keeps it.
        await read(false)
        await edit()
        expect([head(), reset()]).toEqual(['Back', true])
        button('Done').click()
        await settle()
        expect(order()).toEqual(choice)
        await read(true)
        expect(host.querySelector('article input[type=range]')).toBeNull()

        // Reset is a real change even when it looks the same. Cancel keeps the choice.
        await read(false)
        await edit()
        button('Reset to default').click()
        await settle()
        expect([head(), reset()]).toEqual(['Cancel', false])
        button('Cancel').click()
        await settle()
        expect(order()).toEqual(choice)
        button('Edit card').click()
        await settle()
        button('Reset to default').click()
        await settle()
        button('Done').click()
        await settle()
        expect(order()).toBeNull()
        await read(true)
        expect(host.querySelector('article input[type=range]')).not.toBeNull()
      }
    )
  }

  it('mirrors the card header in an inert preview', async () => {
    const { open, button, settle, host } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    const preview = panel.querySelector('app-shortcut-order .device-card')!
    const header = preview.firstElementChild!
    expect(header.getAttribute('aria-hidden')).toBe('true')
    expect(header.querySelector('.device-name app-chevron')).not.toBeNull()
    expect(header.querySelector('.icon-button app-icon')).not.toBeNull()
    expect(header.querySelector('button, a, input, [tabindex]')).toBeNull()
    const calls = mi.getReadings.mock.calls.length
    ;(header.querySelector('.icon-button') as HTMLElement).click()
    await settle()
    expect(mi.getReadings).toHaveBeenCalledTimes(calls)
    expect(host.querySelector('article .device-name')!.textContent).toContain(
      preview.querySelector('.device-name')!.textContent!.trim()
    )
  })

  it('shows delayed, stable progress only for a slow desktop spec open', async () => {
    const opening = pending()
    const shell = vi
      .spyOn(platform, 'openSpec')
      .mockReturnValueOnce(opening.promise as Promise<void>)
      .mockResolvedValueOnce(undefined)
    const { open, button, settle, fixture } = await render()
    const panel = await open()
    button('Device info').click()
    await settle()
    const link = panel.querySelector<HTMLButtonElement>('.device-data button.link')!
    const status = () => panel.querySelector('.device-data [role=status]')!.textContent!.trim()
    const spinner = () => link.querySelector('.loading')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    link.click()
    fixture.detectChanges()
    expect(link.getAttribute('aria-disabled')).toBe('true')
    await vi.advanceTimersByTimeAsync(599)
    fixture.detectChanges()
    expect([link.getAttribute('aria-busy'), status(), spinner()]).toEqual(['false', '', null])
    await vi.advanceTimersByTimeAsync(1)
    fixture.detectChanges()
    expect([link.getAttribute('aria-busy'), status()]).toEqual(['true', 'Opening the spec…'])
    expect(spinner()).not.toBeNull()
    expect(link.textContent).toContain('↗')
    link.click()
    expect(shell).toHaveBeenCalledTimes(1)
    opening.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    fixture.detectChanges()
    expect([link.getAttribute('aria-busy'), link.getAttribute('aria-disabled'), status()]).toEqual([
      'false',
      'false',
      '',
    ])
    link.click()
    await vi.advanceTimersByTimeAsync(1000)
    fixture.detectChanges()
    expect(shell).toHaveBeenCalledTimes(2)
    expect([link.getAttribute('aria-busy'), status(), spinner()]).toEqual(['false', '', null])
  })

  for (const late of [false, true]) {
    it(
      'clears progress and retries after a ' + (late ? 'slow' : 'quick') + ' spec failure',
      async () => {
        let fail!: (error: unknown) => void
        const failing = new Promise<void>((_, no) => (fail = no))
        const shell = vi
          .spyOn(platform, 'openSpec')
          .mockReturnValueOnce(failing)
          .mockResolvedValueOnce(undefined)
        const { open, button, settle, fixture } = await render()
        const panel = await open()
        button('Device info').click()
        await settle()
        const link = panel.querySelector<HTMLButtonElement>('.device-data button.link')!
        const state = () => {
          fixture.detectChanges()
          return {
            busy: link.getAttribute('aria-busy'),
            disabled: link.getAttribute('aria-disabled'),
            status: panel.querySelector('.device-data [role=status]')!.textContent!.trim(),
            alert: panel.querySelector('.device-data [role=alert]')?.textContent?.trim() ?? null,
            spinner: !!link.querySelector('.loading'),
          }
        }
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const timers = vi.getTimerCount()
        link.click()
        await vi.advanceTimersByTimeAsync(late ? 700 : 100)
        expect(state().busy).toBe(late ? 'true' : 'false')
        fail(new Error('denied'))
        await vi.advanceTimersByTimeAsync(0)
        expect(state()).toEqual({
          busy: 'false',
          disabled: 'false',
          status: '',
          alert: 'Could not open the spec. Try again.',
          spinner: false,
        })
        expect(vi.getTimerCount()).toBe(timers)
        link.click()
        await vi.advanceTimersByTimeAsync(0)
        expect(shell).toHaveBeenCalledTimes(2)
        expect(state()).toEqual({
          busy: 'false',
          disabled: 'false',
          status: '',
          alert: null,
          spinner: false,
        })
        expect(vi.getTimerCount()).toBe(timers)
      }
    )
  }

  for (const end of ['Back', 'teardown']) {
    for (const outcome of ['resolve', 'reject']) {
      it('drops a pending spec open on ' + end + ' and ignores its late ' + outcome, async () => {
        let finish!: (ok: boolean) => void
        const opening = new Promise<void>((yes, no) => (finish = (ok) => (ok ? yes() : no())))
        const shell = vi.spyOn(platform, 'openSpec').mockReturnValue(opening)
        const { open, button, settle, fixture } = await render()
        await open()
        button('Device info').click()
        await settle()
        const details = fixture.debugElement.query(By.directive(DeviceDetailsComponent))
          .componentInstance as DeviceDetailsComponent
        const link = fixture.nativeElement.querySelector('.device-data button.link')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const set = vi.spyOn(globalThis, 'setTimeout')
        const clear = vi.spyOn(globalThis, 'clearTimeout')
        link.click()
        const slow = set.mock.results[set.mock.calls.findIndex(([, ms]) => ms === 600)].value
        expect(clear).not.toHaveBeenCalledWith(slow)
        if (end === 'Back') {
          button('Back').click()
          fixture.detectChanges()
          expect(fixture.nativeElement.querySelector('app-device-details')).toBeNull()
        } else fixture.destroy()
        expect(clear).toHaveBeenCalledWith(slow)
        await vi.advanceTimersByTimeAsync(1000)
        finish(outcome === 'resolve')
        await vi.advanceTimersByTimeAsync(0)
        expect(details.specLink()).toBe('opening')
        expect(shell).toHaveBeenCalledTimes(1)
      })
    }
  }

  it('lifts only the current shortcut after a stationary touch, before any movement', async () => {
    const { open, button, settle, find } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    const tile = find('[data-key="Brightness"]')
    tile.setPointerCapture = vi.fn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    press(tile, { pointerType: 'touch' })
    await vi.advanceTimersByTimeAsync(200)
    tile.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 }))
    press(tile, { pointerType: 'touch', pointerId: 2 })
    await vi.advanceTimersByTimeAsync(150)
    await settle()
    expect(panel.querySelector('.lifted')).toBeNull()

    await vi.advanceTimersByTimeAsync(160)
    await settle()
    expect(panel.querySelector('.lifted')).toBe(tile)
    tile.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2 }))
    await vi.advanceTimersByTimeAsync(10)
    await settle()
    expect(panel.querySelector('.lifted')).toBeNull()
    expect(mi.setLight).not.toHaveBeenCalled()
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('edits a draft with the keyboard, preserves widths by identity, and scopes saves to the device', async () => {
    const { host, open, button, settle, replace, find } = await render()
    const first = () =>
      host.querySelector('article app-device-readings input')!.getAttribute('type')
    const dialog = await open()
    button('Edit card').click()
    await settle()
    const level = find('[data-key="Brightness"]')
    level.click()
    await settle()
    button('Full width').click()
    await settle()
    level.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    await settle()
    expect(dialog.querySelector('[data-key]')).toBe(level)
    expect(document.activeElement).toBe(level)
    expect(level.classList.contains('full')).toBe(true)
    expect(first()).toBe('color')
    button('Done').click()
    await settle()
    expect(first()).toBe('range')
    expect(
      host
        .querySelector('article app-device-readings app-property-control')
        ?.classList.contains('full')
    ).toBe(true)
    expect(document.activeElement).toBe(find('article [aria-haspopup]'))
    await open()
    button('Edit card').click()
    await settle()
    button('Reset to default').click()
    await settle()
    button('Cancel').click()
    await settle()
    expect(document.activeElement).toBe(button('Edit card'))
    expect(first()).toBe('range')
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(mi.setLight).not.toHaveBeenCalled()
    await replace({ ...bulb })
    expect(first()).toBe('range')
    await replace({ ...bulb, did: 'another' })
    expect(first()).toBe('color')
  })

  it('keeps a saved account layout per server and spec, through renewals and failed readings', async () => {
    const lamp = { ...bulb, did: 'did-sample-42', spec_type: 'urn:sample:1' }
    const layouts = TestBed.inject(Layouts)
    layouts.keep(['profile-a'])
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const writes = vi.spyOn(Storage.prototype, 'setItem')
    const { host, open, button, settle, replace, find, fixture } = await render(lamp)
    const first = () =>
      host.querySelector('article app-device-readings input')?.getAttribute('type')
    const edit = async () => {
      const panel = await open()
      button('Edit card').click()
      await settle()
      return panel
    }
    expect((await edit()).textContent).toContain('aved for this account on this computer')
    find('[data-key="Brightness"]').click()
    await settle()
    button('Full width').click()
    await settle()
    find('[data-key="Brightness"]').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft' })
    )
    await settle()
    button('Cancel').click()
    await settle()
    expect(writes).not.toHaveBeenCalled()
    button('Edit card').click()
    await settle()
    find('[data-key="Brightness"]').click()
    await settle()
    find('[data-key="Brightness"]').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft' })
    )
    await settle()
    button('Done').click()
    await settle()
    expect(first()).toBe('range')
    expect(writes).toHaveBeenCalledTimes(1)
    const raw = localStorage.getItem('card-layouts-v1:profile-a')!
    expect(localStorage.length).toBe(1)
    expect(raw).not.toMatch(/did-sample-42|yeelink|urn:sample|Desk lamp|dummy-secret|"de"/)

    // A renewal, a failed read and a new sign-in to the same account keep it.
    session.set({ id: 1, revision: 1, country: 'de', profile: 'profile-a' })
    mi.getReadings.mockResolvedValueOnce({ kind: 'SpecUnavailable' })
    fixture.componentInstance.controls()!.refresh('manual')
    await settle()
    expect(fixture.componentInstance.order()).toEqual([{ key: 'Brightness' }, { key: 'Rgb' }])
    layouts.begin('profile-a')
    await replace({ ...lamp })
    fixture.componentInstance.controls()!.refresh('manual')
    await settle()
    expect(first()).toBe('range')

    // Other servers, specs and accounts start from defaults.
    const order = () => fixture.componentInstance.order()
    const saved = order()
    const sign = async (revision: number, country: string, profile: string | null) => {
      session.set({ id: 1, revision, country, profile })
      fixture.componentInstance.controls()!.refresh('manual')
      await settle()
    }
    await sign(2, 'us', 'profile-a')
    expect(order()).toBeNull()
    await sign(3, 'de', 'profile-a')
    expect(order()).toEqual(saved)
    const changed = { ...lamp, spec_type: 'urn:sample:2' }
    await replace(changed)
    expect(order()).toBeNull()
    await replace({ ...lamp })
    expect(order()).toEqual(saved)
    // Another sign-in starts without this account's choices.
    for (const profile of ['profile-b', null]) {
      layouts.begin(profile)
      await sign(4, 'de', profile)
      expect(order()).toBeNull()
    }

    // Reset clears the override. Unsaved and unknown accounts never write.
    layouts.begin('profile-a')
    await sign(5, 'de', 'profile-a')
    expect(first()).toBe('range')
    await edit()
    button('Reset to default').click()
    await settle()
    button('Done').click()
    await settle()
    expect(first()).toBe('color')
    expect(localStorage.length).toBe(0)
    writes.mockClear()
    layouts.begin(null)
    await sign(6, 'de', null)
    expect((await edit()).textContent).toContain('Kept until you sign out')
    find('[data-key="Brightness"]').click()
    await settle()
    button('Remove').click()
    await settle()
    button('Done').click()
    await settle()
    expect(host.querySelector('article app-device-readings input[type=range]')).toBeNull()
    expect(writes).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('stores nothing for a no-op or a round trip back to the defaults', async () => {
    TestBed.inject(Layouts).keep(['profile-a'])
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const { open, button, settle, find, fixture } = await render()
    for (const steps of [['Auto'], ['Full width', 'Auto']]) {
      await open()
      button('Edit card').click()
      await settle()
      find('[data-key="Brightness"]').click()
      await settle()
      for (const step of steps) {
        button(step).click()
        await settle()
      }
      button('Done').click()
      await settle()
      expect(fixture.componentInstance.order()).toBeNull()
      expect(localStorage.length).toBe(0)
    }
  })

  // The editor rules for this case are covered above. This checks what is stored.
  it('keeps a stored choice while missing grants make it match the defaults', async () => {
    const layouts = TestBed.inject(Layouts)
    layouts.keep(['profile-a'])
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const { host, open, button, settle, find, fixture, replace } = await render()
    const card = () => fixture.componentInstance.controls()!
    const stored = () => localStorage.getItem('card-layouts-v1:profile-a')
    const level = () => host.querySelector('article app-device-readings input[type=range]')
    const edit = async () => {
      await open()
      button('Edit card').click()
      await settle()
    }
    const missing = {
      ...snapshot,
      services: [
        {
          ...light,
          properties: [light.properties[0], { ...brightness, control: undefined }, color],
        },
      ],
    }
    await edit()
    find('[data-key="Brightness"]').click()
    await settle()
    button('Remove').click()
    await settle()
    button('Done').click()
    await settle()
    const choice = stored()
    expect(choice).not.toBeNull()

    // Brightness is temporarily read-only, so the defaults now equal the choice.
    mi.getReadings.mockResolvedValue(structuredClone(missing))
    card().refresh('manual')
    await settle()
    await edit()
    button('Done').click()
    await settle()
    expect(stored()).toBe(choice)

    // It survives a restart and still applies when brightness returns.
    layouts.begin('profile-a')
    mi.getReadings.mockImplementation(async () => structuredClone(snapshot))
    await replace({ ...bulb })
    card().refresh('manual')
    await settle()
    expect(fixture.componentInstance.order()).toEqual([{ key: 'Rgb' }])
    expect(level()).toBeNull()

    // Reset then Done removes it from storage in the same state.
    mi.getReadings.mockResolvedValue(structuredClone(missing))
    card().refresh('manual')
    await settle()
    await edit()
    button('Reset to default').click()
    await settle()
    button('Done').click()
    await settle()
    expect(stored()).toBeNull()
    expect(fixture.componentInstance.order()).toBeNull()
  })

  it('keeps a choice only for the session when a renewal loses the saved account', async () => {
    TestBed.inject(Layouts).keep(['profile-a'])
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const { open, button, settle, find, fixture, replace } = await render()
    await open()
    button('Edit card').click()
    await settle()
    find('[data-key="Brightness"]').click()
    await settle()
    button('Remove').click()
    await settle()
    session.set({ id: 1, revision: 1, country: 'de', profile: null })
    await replace({ ...bulb })
    button('Done').click()
    await settle()
    expect(fixture.componentInstance.order()).toEqual([{ key: 'Rgb' }])
    expect(localStorage.length).toBe(0)
  })

  it('keeps layouts through a renewal that cannot keep the account saved', async () => {
    const layouts = TestBed.inject(Layouts)
    const name = 'card-layouts-v1:profile-a'
    layouts.keep(['profile-a'])
    layouts.begin('profile-a')
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const { open, button, settle, find, fixture } = await render()
    const order = () => fixture.componentInstance.order()
    const edit = async () => {
      const panel = await open()
      button('Edit card').click()
      await settle()
      return panel
    }
    await edit()
    find('[data-key="Brightness"]').click()
    await settle()
    button('Remove').click()
    await settle()
    button('Done').click()
    await settle()
    const stored = localStorage.getItem(name)
    expect(stored).not.toBeNull()

    // Same session, but the renewed account could not be saved again.
    session.set({ id: 1, revision: 1, country: 'de', profile: null })
    await settle()
    expect(order()).toEqual([{ key: 'Rgb' }])
    expect((await edit()).textContent).toContain('Kept until you sign out')
    button('Reset to default').click()
    await settle()
    button('Done').click()
    await settle()
    expect(order()).toBeNull()
    session.set({ id: 1, revision: 2, country: 'de', profile: null })
    await settle()
    expect(order()).toBeNull()
    expect(localStorage.getItem(name)).toBe(stored)
  })

  it('applies a stored layout once the account list arrives and an unchanged Done writes nothing', async () => {
    const name = 'card-layouts-v1:profile-a'
    TestBed.inject(Layouts).keep(['profile-a'])
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const before = await render()
    await before.open()
    before.button('Edit card').click()
    await before.settle()
    before.find('[data-key="Brightness"]').click()
    await before.settle()
    before.button('Remove').click()
    await before.settle()
    before.button('Done').click()
    await before.settle()
    const stored = localStorage.getItem(name)
    before.fixture.destroy()

    // A restart renders the card before the saved account list is read.
    const layouts = new Layouts()
    layouts.begin('profile-a')
    TestBed.resetTestingModule()
    TestBed.configureTestingModule({
      providers: [
        ReadQueue,
        { provide: MiService, useValue: mi },
        { provide: Layouts, useValue: layouts },
      ],
    })
    const writes = vi.spyOn(Storage.prototype, 'setItem')
    const removals = vi.spyOn(Storage.prototype, 'removeItem')
    const { open, button, settle, fixture } = await render()
    expect(fixture.componentInstance.order()).toBeNull()
    await open()
    button('Edit card').click()
    await settle()
    button('Done').click()
    await settle()
    layouts.keep(['profile-a'])
    await settle()
    expect(fixture.componentInstance.order()).toEqual([{ key: 'Rgb' }])
    await open()
    button('Edit card').click()
    await settle()
    button('Done').click()
    await settle()
    expect(writes).not.toHaveBeenCalled()
    expect(removals).not.toHaveBeenCalled()
    expect(localStorage.getItem(name)).toBe(stored)
  })

  it('writes nothing for an unchanged Done on a default or saved card, even if storage refuses', async () => {
    const layouts = TestBed.inject(Layouts)
    const name = 'card-layouts-v1:profile-a'
    layouts.keep(['profile-a'])
    layouts.begin('profile-a')
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    // Another card on this account already has a saved choice.
    layouts.set({ profile: 'profile-a', country: 'de', did: 'other', model: 'm', group: false }, [])
    const real = localStorage
    const refused = {
      get length() {
        return real.length
      },
      key: (i: number) => real.key(i),
      getItem: (key: string) => real.getItem(key),
      setItem: vi.fn(() => {
        throw new DOMException('Full', 'QuotaExceededError')
      }),
      removeItem: vi.fn(),
    }
    const { host, open, button, settle, find, fixture } = await render()
    const noop = async () => {
      const panel = await open()
      button('Edit card').click()
      await settle()
      expect(panel.textContent).toContain('aved for this account on this computer')
      button('Done').click()
      await settle()
      expect(host.querySelector('dialog[open]')).toBeNull()
    }
    const stored = real.getItem(name)
    vi.stubGlobal('localStorage', refused)
    await noop()
    vi.unstubAllGlobals()

    // A saved card.
    await open()
    button('Edit card').click()
    await settle()
    find('[data-key="Brightness"]').click()
    await settle()
    button('Remove').click()
    await settle()
    button('Done').click()
    await settle()
    const saved = real.getItem(name)
    expect(saved).not.toBe(stored)
    vi.stubGlobal('localStorage', refused)
    await noop()
    expect(fixture.componentInstance.order()).toEqual([{ key: 'Rgb' }])
    expect(refused.setItem).not.toHaveBeenCalled()
    expect(refused.removeItem).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
    expect(real.getItem(name)).toBe(saved)
  })

  it('keeps a choice for the session and says so when saving fails', async () => {
    TestBed.inject(Layouts).keep(['profile-a'])
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const full = () => {
      throw new DOMException('Full', 'QuotaExceededError')
    }
    const setItem = vi.fn((): void => full())
    vi.stubGlobal('localStorage', { length: 0, getItem: () => null, setItem })
    const { host, open, button, settle, find } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    find('[data-key="Brightness"]').click()
    await settle()
    button('Remove').click()
    await settle()
    button('Done').click()
    await settle()
    expect(host.querySelector('article app-device-readings input[type=range]')).toBeNull()
    // The editor stays to say so. Only Try again writes again.
    const failed = 'Could not save on this computer. Kept until you sign out'
    expect(panel.textContent).toContain(failed)
    button('Try again').click()
    await settle()
    expect(setItem).toHaveBeenCalledTimes(2)
    expect(panel.textContent).toContain(failed)
    button('Done').click()
    await settle()
    expect(host.querySelector('dialog[open]')).toBeNull()
    expect(setItem).toHaveBeenCalledTimes(2)
    await open()
    button('Edit card').click()
    await settle()
    expect(panel.textContent).toContain(failed)
    setItem.mockImplementation(() => {})
    button('Try again').click()
    await settle()
    expect(host.querySelector('dialog[open]')).toBeNull()
    await open()
    button('Edit card').click()
    await settle()
    expect(panel.textContent).toContain('Saved for this account on this computer')
    expect(setItem).toHaveBeenCalledTimes(3)
  })

  it('offers another try after a failed reset, so the old layout cannot return later', async () => {
    const layouts = TestBed.inject(Layouts)
    layouts.keep(['profile-a'])
    layouts.begin('profile-a')
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const { open, button, settle, find, fixture } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    find('[data-key="Brightness"]').click()
    await settle()
    button('Remove').click()
    await settle()
    button('Done').click()
    await settle()
    const real = localStorage
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => real.getItem(key),
      removeItem: () => {
        throw new DOMException('Denied', 'SecurityError')
      },
    })
    await open()
    button('Edit card').click()
    await settle()
    button('Reset to default').click()
    await settle()
    button('Done').click()
    await settle()
    expect(fixture.componentInstance.order()).toBeNull()
    expect(panel.textContent).toContain('Could not save on this computer')
    expect(real.length).toBe(1)
    vi.unstubAllGlobals()
    button('Try again').click()
    await settle()
    expect(localStorage.length).toBe(0)
  })

  it('never erases a stored layout that arrives while the editor is open', async () => {
    const name = 'card-layouts-v1:profile-a'
    const scope = {
      profile: 'profile-a',
      country: 'de',
      did: bulb.did,
      model: bulb.model,
      group: false,
    }
    const layouts = TestBed.inject(Layouts)
    layouts.keep(['profile-a'])
    layouts.set(scope, [{ key: 'Rgb' }])
    const stored = localStorage.getItem(name)
    // The account list is not read yet after a restart.
    const list = () => layouts.keep(['profile-a'])
    ;(layouts as unknown as { saved: { set(v: Set<string>): void } }).saved.set(new Set())
    layouts.begin('profile-a')
    session.set({ id: 1, revision: 0, country: 'de', profile: 'profile-a' })
    const { open, button, settle, find, fixture } = await render()
    const panel = await open()
    button('Edit card').click()
    await settle()
    expect(panel.textContent).toContain('Kept until you sign out')
    list()
    await settle()
    button('Done').click()
    await settle()
    expect(localStorage.getItem(name)).toBe(stored)
    expect(fixture.componentInstance.order()).toEqual([{ key: 'Rgb' }])

    // A real edit made before the list arrives stays for this sign-in only,
    // and is not called saved until it is.
    ;(layouts as unknown as { saved: { set(v: Set<string>): void } }).saved.set(new Set())
    layouts.begin('profile-a')
    await settle()
    await open()
    button('Edit card').click()
    await settle()
    find('[data-key="Rgb"]').click()
    await settle()
    button('Remove').click()
    await settle()
    button('Done').click()
    await settle()
    list()
    await settle()
    expect(fixture.componentInstance.order()).toEqual([{ key: 'Brightness' }])
    expect(localStorage.getItem(name)).toBe(stored)
    await open()
    button('Edit card').click()
    await settle()
    expect(panel.textContent).toContain('Kept until you sign out')
    button('Save').click()
    await settle()
    expect(localStorage.getItem(name)).not.toBe(stored)
  })

  it('adds all distinct shortcuts, removes without replacement, and keeps the checklist stable', async () => {
    const lamp = { ...bulb, model: 'yeelink.light.lamp15' }
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [],
      lights: [
        { field: 'Power', state: value(true), control: toggle },
        { field: 'Brightness', state: value(30), control: range },
        {
          field: 'Temperature',
          state: value(3200),
          control: { ticket: 'kelvin', domain: { kind: 'Range', min: 2700, max: 6500, step: 1 } },
        },
        { field: 'BackgroundPower', state: value(true), control: toggle },
        { field: 'BackgroundBrightness', state: value(60), control: range },
        { field: 'BackgroundRgb', state: value(0xff8000), control: rgb },
      ],
    })
    const { open, button, settle, find } = await render(lamp)
    const panel = await open()
    button('Edit card').click()
    await settle()
    const keys = () =>
      Array.from(panel.querySelectorAll<HTMLElement>('[data-key]'), (e) => e.dataset['key'])
    expect(keys()).toEqual(['Brightness', 'BackgroundPower', 'BackgroundBrightness'])
    expect(panel.querySelector('input,select,app-property-control,app-lan-control')).toBeNull()
    button('Choose shortcuts').click()
    await settle()
    const checks = Array.from(panel.querySelectorAll<HTMLButtonElement>('[role=checkbox]'))
    expect(checks[2].textContent).toContain('On/off')
    expect(checks[2].getAttribute('aria-label')).toBe('On/off · Ambient light')
    expect(checks.map((el) => el.getAttribute('aria-checked'))).toEqual([
      'true',
      'false',
      'true',
      'true',
      'false',
    ])
    checks[1].click()
    checks[4].click()
    await settle()
    expect(new Set(keys()).size).toBe(5)
    expect(panel.querySelectorAll('[role=checkbox]')[4]).toBe(checks[4])
    checks[0].click()
    await settle()
    expect(keys()).toEqual([
      'BackgroundPower',
      'BackgroundBrightness',
      'Temperature',
      'BackgroundRgb',
    ])
    panel.dispatchEvent(new Event('cancel'))
    await settle()
    find('[data-key="BackgroundRgb"]').click()
    await settle()
    expect(panel.textContent).toContain('Always full width')
    button('Remove').click()
    await settle()
    expect(keys()).toEqual(['BackgroundPower', 'BackgroundBrightness', 'Temperature'])
    button('Done').click()
    await settle()
    expect(find('article input[type=color]')).toBeNull()
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
    expect(mi.readLanControl).toHaveBeenCalledTimes(1)
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('supports an empty layout and restores hidden keys in place after a grant returns', async () => {
    const { open, button, settle, fixture, find, host } = await render()
    const card = fixture.componentInstance.controls()!
    fixture.componentInstance.order.set([{ key: 'Brightness', full: true }, { key: 'Rgb' }])
    mi.getReadings.mockResolvedValueOnce({ ...available, services: [light] })
    card.refresh('manual')
    await settle()
    expect(find('article input[type=color]')).toBeNull()
    await open()
    button('Edit card').click()
    await settle()
    find('[data-key]').click()
    await settle()
    button('Remove').click()
    await settle()
    button('Done').click()
    await settle()
    expect(host.querySelector('article input')).toBeNull()
    card.refresh('manual')
    await settle()
    expect(find('article input[type=color]')).not.toBeNull()
    expect(find('article input[type=range]')).toBeNull()
  })

  it('keeps a read-only overall service separate from both independently granted channels', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [
        { siid: 2, label: 'Overall', properties: [{ ...power, control: undefined }] },
        ...['Top', 'Bottom'].map((label, i) => ({
          siid: 3 + i,
          label,
          properties: [{ ...power, state: value(!i) }, { ...brightness }],
        })),
      ],
    })
    const { host, open, button, settle } = await render({
      ...bulb,
      model: 'xiaomi.light.ceil06',
      lanControl: false,
    })
    expect(
      Array.from(
        host.querySelectorAll('article [role=switch],article input,article [role=img]'),
        (el) => el.getAttribute('aria-label')?.split(' · ')[0]
      )
    ).toEqual(['Top power', 'Top brightness', 'Bottom power', 'Bottom brightness'])
    expect(host.querySelector('.power-button')).toBeNull()
    const panel = await open()
    expect(panel.textContent).toContain('Overall')
    for (const surface of [host.querySelector('article')!, panel]) {
      expect(surface.querySelectorAll('input[type=range]')).toHaveLength(1)
      expect(surface.querySelector('.channel-off')?.textContent).toContain('Off')
      expect(surface.querySelector('[aria-label^="Top brightness"]')?.tagName).toBe('INPUT')
    }
    button('Device info').click()
    await settle()
    expect(panel.querySelector('details')?.textContent?.match(/64%/g)).toHaveLength(2)
  })

  it('does not dim controls from a missing or ambiguous switch, or an unrelated service', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [
        { siid: 2, label: 'Overall', properties: [power] },
        {
          siid: 3,
          label: 'Left',
          properties: [
            { ...power, state: { kind: 'Unavailable' }, control: undefined },
            brightness,
          ],
        },
        {
          siid: 4,
          label: 'Right',
          properties: [power, { ...power, piid: 5, control: undefined }, brightness],
        },
        { siid: 5, label: 'Side', properties: [brightness] },
      ],
    })
    const { host } = await render({ ...bulb, lanControl: false })
    expect(host.querySelectorAll('article input[type=range]')).toHaveLength(3)
    expect(host.querySelector('.channel-off')).toBeNull()
  })

  it('identifies read-only channels even when a power value is missing', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      services: ['Left', 'Right'].map((label, i) => ({
        siid: 2 + i,
        label,
        properties: [
          { ...power, control: undefined, state: i ? { kind: 'Unavailable' } : value(true) },
        ],
      })),
    })
    const { host, open } = await render({ ...bulb, model: 'dummy.switch.wall', lanControl: false })
    expect(host.textContent).toContain('Left on, Right state unavailable')
    expect((await open()).textContent).toMatch(/Left.*On.*Right.*Unavailable/)
    expect(host.querySelector('[role=switch],input')).toBeNull()
  })

  for (const identity of [{ did: 'group.42' }, { pid: '17' }, { pid: 17 }]) {
    it(
      'never exposes group secrets, commands or stray grants for ' + JSON.stringify(identity),
      async () => {
        const device = {
          ...bulb,
          ...identity,
          extra: { member_list: { status: '1', member_ship: { secret: '1' } } },
        }
        const action = command('Identify', 'Identify', 1)
        const service = { ...light, properties: [power, brightness], actions: [action] }
        mi.getReadings.mockResolvedValue({ ...snapshot, services: [service] })
        const { host, fixture, open, find } = await render(device)
        const card = fixture.componentInstance.controls()!
        await open()
        expect(host.textContent).toContain('view only')
        expect(host.textContent).toContain('Off')
        expect(host.innerHTML).not.toMatch(
          /member_ship|dummy-secret|LAN control|raw command|Edit card|Identify/
        )
        expect(
          host.querySelector('[role=switch],input,select,app-lan-control,app-device-actions')
        ).toBeNull()
        expect(find('.device-data button.link')?.textContent).toContain('for ' + device.model)
        const data = card.readings()!
        if (data.kind !== 'Available') throw new Error('Missing report')
        card.write(card.view()!.sections[0].fields[0], true)
        card.invoke(data.services[0], { action: data.services[0].actions![0], inputs: [] })
        expect(mi.readLanControl).not.toHaveBeenCalled()
        expect(mi.setLight).not.toHaveBeenCalled()
        expect(mi.setProperty).not.toHaveBeenCalled()
        expect(mi.invokeAction).not.toHaveBeenCalled()
      }
    )
  }

  it('keeps the same service focused when duplicate switch names change', async () => {
    const switches = (...labels: string[]) => ({
      ...available,
      services: labels.map((label, i) => ({ siid: i + 2, label, properties: [power] })),
    })
    mi.getReadings.mockResolvedValueOnce(switches('Switch 3', 'Switch', 'Switch'))
    const { open, fixture, settle } = await render()
    const panel = await open()
    const controls = () => panel.querySelectorAll<HTMLButtonElement>('section [role=switch]')
    const second = controls()[1]
    second.focus()
    mi.getReadings.mockResolvedValueOnce(switches('Left', 'Center', 'Right'))
    fixture.componentInstance.controls()!.refresh('renew')
    await settle()
    expect(controls()[1].textContent).toContain('Center')
    expect(document.activeElement).toBe(second)
  })

  it('separates reported choice codes from units even without a control grant', async () => {
    const properties = [
      { piid: 1, label: 'Delay', unit: 'ms', state: value(1, '100') },
      { piid: 2, label: 'Timer', unit: 'minutes', state: value(0, '30 Seconds') },
      { piid: 3, label: 'Level', detail: 'Choice', unit: 'ms', state: value(7) },
      { piid: 4, label: 'Interval', detail: 'Range', unit: 'ms', state: value(25) },
      { piid: 5, label: 'Water', unit: 'celsius', state: value(19) },
    ]
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [{ siid: 3, label: 'Settings', properties }],
    })
    const { open, button, settle } = await render()
    const panel = await open()
    button('Device info').click()
    await settle()
    const values = panel.querySelectorAll('details section > div > span:last-child')
    expect(Array.from(values, (el) => el.textContent?.trim())).toEqual([
      '100 (code 1)',
      '30 Seconds (code 0)',
      'Code 7',
      '25 ms',
      '19 °C',
    ])
  })

  it('reports only populated sections for mixed light and service readings', async () => {
    mi.getReadings.mockResolvedValue({
      ...snapshot,
      services: [
        light,
        { siid: 3, label: 'Side', properties: [power] },
        { siid: 4, label: 'Controls', properties: [], actions: [command('Identify', 'Locate', 1)] },
      ],
    })
    const { open, button, settle } = await render()
    const panel = await open()
    button('Device info').click()
    await settle()
    const sections = panel.querySelectorAll('details section')
    expect(Array.from(sections, (section) => section.textContent)).toEqual([
      expect.stringContaining('PIID 2'),
      expect.stringContaining('PIID 1'),
      expect.stringContaining('#FF8000'),
    ])
  })

  it('explains an action-only service without exposing group actions', async () => {
    mi.getSpec.mockResolvedValue({
      services: [
        { iid: 4, label: 'Controls', properties: [], actions: [{ iid: 1, label: 'Locate' }] },
      ],
    })
    const { open, button, settle } = await render({ ...bulb, did: 'group.42' })
    const panel = await open()
    button('Capabilities').click()
    await settle()
    expect(panel.textContent).toContain('No properties listed')
    expect(panel.textContent).not.toContain('Locate')
  })

  it('shows fixed published access positions and only links safe model segments', () => {
    expect(accessKey([])).toEqual({ letters: '···', name: 'No access listed' })
    expect(accessKey(['notify', 'read'])).toEqual({ letters: 'R·N', name: 'read, notify' })
    expect(accessKey(['write']).letters).toBe('·W·')
    expect(accessKey(['custom']).letters).toBe('???')
    expect(accessKey(undefined).name).toBe('Unknown access')
    for (const model of [
      'a.b',
      'a.b.c/../',
      'a..b.c',
      'https://example.invalid',
      'x.a.b?token=',
      'x.a.b#',
    ])
      expect(specUrl(model)).toBeNull()
  })

  it('rechecks stale grants without dispatching, never replays and accepts only a fresh gesture', async () => {
    const { find, host, settle } = await render()
    const wall = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(wall + 300001)
    const control = find('article app-lan-control [role=switch]')
    control.click()
    await settle()
    expect(mi.setLight).not.toHaveBeenCalled()
    expect(mi.readLanControl).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('Choose again')
    find('article app-lan-control [role=switch]').click()
    await settle()
    expect(mi.setLight).toHaveBeenCalledTimes(1)
    session.set({ id: 1, revision: 1 })
    find('article app-property-control button').click()
    await settle()
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(mi.getReadings).toHaveBeenCalledTimes(3)
  })

  it('refreshes once on resume after clock rollback and ignores repeat focus while current', async () => {
    const { settle } = await render()
    const now = performance.now()
    vi.spyOn(performance, 'now').mockReturnValue(now - 60000)
    for (let i = 0; i < 3; i++) window.dispatchEvent(new Event('focus'))
    await settle()
    window.dispatchEvent(new Event('focus'))
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(mi.setProperty).not.toHaveBeenCalled()
  })

  it('forces discovery only on explicit metadata retries, never for a busy read', async () => {
    mi.getReadings
      .mockResolvedValueOnce({ kind: 'SpecUnavailable' })
      .mockResolvedValueOnce({ kind: 'Busy' })
    const { button, settle, host } = await render()
    button('Retry status').click()
    await settle()
    expect(host.textContent).toContain('Device busy')
    button('Retry status').click()
    await settle()
    expect(mi.getReadings.mock.calls.map(([, force]) => force)).toEqual([false, true, false])
  })

  for (const outcome of ['Unknown', 'Busy', 'Rejected', 'Stale', 'Renewed', 'Interrupted']) {
    it(
      'retires consumed grants after ' +
        outcome +
        ' and lets a failed follow-up be retried without replay',
      async () => {
        if (outcome === 'Interrupted') mi.setProperty.mockRejectedValueOnce('private')
        else mi.setProperty.mockResolvedValueOnce({ kind: outcome })
        const { host, button, find, settle } = await render()
        mi.getReadings.mockRejectedValueOnce('private')
        const power = find('article app-property-control button')
        power.focus()
        power.click()
        power.click()
        await settle()
        expect(host.textContent).not.toMatch(/private|matches/)
        expect(host.querySelector('article app-property-control')).toBeNull()
        expect(host.textContent).toContain('Couldn’t get device status')
        expect(mi.getReadings).toHaveBeenCalledTimes(2)
        button('Retry status').click()
        await settle()
        expect(mi.getReadings).toHaveBeenCalledTimes(3)
        expect(mi.setProperty).toHaveBeenCalledTimes(1)
      }
    )
  }

  it('drops old picker and slider gestures when status is refreshed mid-edit', async () => {
    const { open, find, settle } = await render()
    const dialog = await open()
    const slider = dialog.querySelector<HTMLInputElement>('input[type=range]')!
    const color = dialog.querySelector<HTMLInputElement>('input[type=color]')!
    press(slider)
    slider.value = '80'
    slider.dispatchEvent(new Event('input'))
    color.click()
    find('dialog [aria-label="Refresh status"]').click()
    await settle()
    slider.value = '80'
    slider.dispatchEvent(new Event('change'))
    color.value = '#123456'
    color.dispatchEvent(new Event('change'))
    await settle()
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(mi.setProperty).not.toHaveBeenCalled()
    expect(mi.setLight).not.toHaveBeenCalled()
  })

  it('never promotes a private switch or formats a nonstandard bulb level as percent', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      services: [
        {
          siid: 2,
          label: 'Light',
          properties: [
            { ...power, control: undefined, hint: undefined },
            { ...brightness, control: undefined, hint: undefined, state: value(55000) },
          ],
        },
      ],
    })
    const { host, button, open, settle } = await render({
      ...bulb,
      model: 'yeelink.light.mbulb3',
      lanControl: false,
    })
    expect(host.querySelector('[role=switch],input')).toBeNull()
    expect(host.textContent).not.toMatch(/55000|Off|LAN Control/)
    await open()
    button('Device info').click()
    await settle()
    expect(host.textContent).toContain('55000')
    expect(host.textContent).not.toContain('55000%')
  })

  it('ends checking on a measurement alone, even when the list says offline', async () => {
    mi.auth.lanOnly.set(true)
    try {
      mi.getReadings.mockResolvedValue({
        ...available,
        local: 'Active',
        services: [
          { ...light, properties: [{ ...brightness, control: undefined, hint: 'Measurement' }] },
        ],
      })
      const sensor = { ...bulb, model: 'example.sensor.demo', localControl: true, isOnline: false }
      const { host, open, button, settle } = await render(sensor)
      expect(host.textContent).toContain('Local')
      expect(host.textContent).not.toMatch(/Checking|Online/)
      const panel = await open()
      button('Device info').click()
      await settle()
      expect(panel.textContent).toContain('Offline')
      expect(panel.textContent).toContain('Last read')
      expect(panel.textContent).toContain('Read-only')
      expect(panel.textContent).not.toContain('Cloud check skipped')
    } finally {
      mi.auth.lanOnly.set(false)
    }
  })

  it.each([
    ['failed', null],
    ['offline', { kind: 'Offline' }],
    ['partial', { ...snapshot, batchFailed: true }],
    [
      'mixed',
      {
        ...snapshot,
        services: [
          { ...light, properties: [{ ...power, state: { kind: 'Offline' } }, brightness] },
        ],
      },
    ],
    ['truncated', { ...snapshot, truncated: true }],
    ['unverified', { ...snapshot, verifySpec: true }],
    ['empty', { ...available, services: [] }],
    ['renewed', { kind: 'Renewed' }],
    ['hidden', snapshot],
    ['new notice', snapshot],
    ['complete', snapshot],
  ] as const)(
    'waits for explicit status before clearing uncertain delivery after card refresh (%s)',
    async (outcome, result) => {
      const { fixture, settle, show } = await render()
      const component = fixture.componentInstance
      const message = component.controls()!.message
      const notice = 'Delivery uncertain. Check the device before trying again.'
      message.set(notice)
      const status = pending()
      mi.getDevice.mockResolvedValueOnce({ ...bulb, rowRef: 'new' })
      mi.getReadings.mockReturnValueOnce(status.promise)
      await component.refreshDevice()
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      expect(message()).toBe(notice)
      if (outcome === 'new notice') message.set('New notice')
      if (outcome === 'hidden') show(false)
      status.resolve(result ?? Promise.reject(Error()))
      await settle()
      if (outcome === 'hidden') show()
      await settle()
      const expected =
        outcome === 'complete' ? '' : outcome === 'new notice' ? 'New notice' : notice
      expect(message()).toBe(expected)
      component.controls()!.reload()
      await settle()
      expect(message()).toBe(expected)
    }
  )

  it('clears an old notice only on a successful explicit card refresh', async () => {
    const { fixture, settle } = await render()
    const component = fixture.componentInstance
    const message = component.controls()!.message
    const notice = 'Settings changed. Nothing sent.'
    message.set(notice)
    mi.getDevice.mockRejectedValueOnce(Error())
    await component.refreshDevice()
    expect(message()).toBe(notice)
    mi.getDevice.mockResolvedValueOnce({ ...bulb, rowRef: 'after-command' })
    await component.refreshDevice(true)
    await settle()
    expect(message()).toBe(notice)
    mi.getDevice.mockResolvedValueOnce({ ...bulb, rowRef: 'current' })
    await component.refreshDevice()
    await settle()
    expect(message()).toBe('')
  })

  it('keeps a notice through a failed manual read and clears it after recovery', async () => {
    const { fixture, settle } = await render()
    const card = fixture.componentInstance.controls()!
    card.message.set('Delivery uncertain.')
    mi.getReadings.mockRejectedValueOnce(Error())
    card.refresh('manual')
    await settle()
    expect(card.message()).toBe('Delivery uncertain.')
    card.refresh('manual')
    await settle()
    expect(card.message()).toBe('')
  })

  it('explains an offline list skip in Device info without requesting status', async () => {
    const { host, open, button, settle } = await render({ ...bulb, isOnline: false })
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.textContent).toContain('Cloud check skipped (listed offline)')
    expect(host.querySelector('article')!.textContent).not.toContain('Cloud check skipped')
    expect(mi.getReadings).not.toHaveBeenCalled()
  })

  it('does not attribute LAN only to an offline listing', async () => {
    mi.auth.lanOnly.set(true)
    try {
      const { open, button, settle } = await render({ ...bulb, isOnline: false })
      const panel = await open()
      button('Device info').click()
      await settle()
      expect(panel.textContent).toContain('Unavailable with LAN only')
      expect(panel.textContent).not.toContain('Cloud check skipped')
      expect(mi.getReadings).not.toHaveBeenCalled()
    } finally {
      mi.auth.lanOnly.set(false)
    }
  })

  it('distinguishes a skipped cloud check from a pending read, failure or offline reply', async () => {
    const reply = pending()
    const local = { Skipped: 'Text' }
    mi.getReadings.mockReturnValueOnce(reply.promise)
    const device = { ...station, localControl: true, isOnline: false }
    const { open, button, settle, replace, fixture } = await render(device)
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.textContent).toContain('Checking…')
    expect(panel.textContent).not.toContain('Cloud check skipped')
    reply.resolve({ kind: 'Offline', local })
    await expect.poll(() => panel.textContent).toContain('Local read skipped')
    expect(panel.textContent).toContain('Cloud check skipped (listed offline)')
    mi.getReadings.mockResolvedValueOnce({ kind: 'ReadFailed', local })
    await replace({ ...device, isOnline: true })
    expect(panel.textContent).toContain('Couldn’t get device status.')
    expect(panel.textContent).not.toContain('Cloud check skipped')
    mi.getReadings.mockResolvedValueOnce({
      ...available,
      local,
      services: [{ ...light, properties: [{ ...power, state: { kind: 'Offline' } }] }],
    })
    fixture.componentInstance.controls()!.refresh('manual')
    await expect.poll(() => panel.textContent).toContain('Offline')
    expect(panel.textContent).not.toContain('Cloud check skipped')
    expect(mi.getReadings).toHaveBeenCalledTimes(3)
  })

  it('never calls a candidate online before a reply or after a failed local read', async () => {
    const reply = pending()
    mi.getReadings.mockReturnValueOnce(reply.promise)
    const device = { ...bulb, localControl: true, isOnline: false }
    const { host, settle, button, open } = await render(device)
    expect(host.textContent).not.toContain('Online')
    reply.resolve({ kind: 'Offline', local: 'Standby' })
    await expect.poll(() => host.textContent).toContain('Offline')
    await settle()
    expect(host.textContent).not.toMatch(/Online|Checking/)
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.textContent).toContain('last known address')
    expect(panel.textContent).not.toContain('Cloud check skipped')
    expect(button('Send raw command')).toBeUndefined()
  })

  it.each([
    ['NoSpec', 'No matching specification'],
    ['Unsupported', 'No supported readings or actions'],
    ['SpecUnavailable', 'Couldn’t load the specification'],
  ])('keeps inventory and raw eligibility separate from %s', async (kind, message) => {
    mi.getReadings.mockResolvedValue({ kind })
    const { open, button, settle, host } = await render({ ...bulb, lanControl: false })
    expect(host.querySelector('article')!.textContent).toContain(message)
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.textContent).toContain('Device list')
    expect(panel.textContent).toContain('Online')
    expect(panel.textContent).toContain(message)
    expect(panel.textContent).not.toMatch(/Connection|Last read/)
    expect(button('Send raw command').getAttribute('aria-disabled')).toBe('false')
  })

  it('keeps the last successful read after a failure but retires it with the row', async () => {
    const device = { ...bulb, localControl: true, lanControl: false }
    const next = pending()
    mi.getReadings
      .mockResolvedValueOnce({
        ...snapshot,
        local: { Skipped: 'CloudActions' },
        unavailableActions: 3,
      })
      .mockRejectedValueOnce('private')
      .mockReturnValueOnce(next.promise)
    const { open, button, settle, replace, fixture } = await render(device)
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.textContent).toContain('Local read skipped')
    expect(panel.textContent).toContain('3 published actions unavailable')
    const preview = () => panel.querySelector('textarea')!.value
    expect(preview()).toContain('Local read skipped')
    const card = fixture.componentInstance.controls()!
    const time = card.lastRead()
    expect(time).toBeTruthy()
    card.refresh('manual')
    await settle()
    expect(card.lastRead()).toBe(time)
    expect(panel.textContent).not.toContain('Local read skipped')
    expect(preview()).not.toMatch(/Last route|private|actions/)
    const replacement = { ...device, rowRef: 'new' }
    await replace(replacement)
    expect(panel.textContent).not.toContain('Last read')
    expect(preview()).not.toMatch(/Last route|skipped|private/)
    next.resolve({ kind: 'Busy' })
    await settle()
  })

  it('explains the text field that keeps Auto on cloud', async () => {
    mi.getReadings.mockResolvedValue({ ...snapshot, local: { Skipped: 'Text' } })
    const device = { ...bulb, localControl: true, lanControl: false }
    const { open, button, settle } = await render(device)
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.textContent).toContain('Auto keeps text fields on Xiaomi Cloud.')
    expect(panel.textContent).not.toContain('omitted')
  })

  it('separates LAN text and budget omissions from an incomplete device reply', async () => {
    mi.auth.lanOnly.set(true)
    try {
      mi.getReadings.mockResolvedValue({
        ...snapshot,
        local: 'Active',
        batchFailed: true,
        truncated: true,
        omitted: 3,
        omittedText: 1,
      })
      const device = { ...bulb, localControl: true, lanControl: false }
      const { open, host, button, settle, fixture } = await render(device)
      expect(button('Retry status')).toBeTruthy()
      expect(host.querySelector('.power-button')).toBeNull()
      expect(fixture.componentInstance.controls()!.onCard()).toHaveLength(0)
      const panel = await open()
      button('Device info').click()
      await settle()
      expect(panel.textContent).toContain('1 text field omitted')
      expect(panel.textContent).toContain('2 fields omitted at the 18-field limit')
      expect(panel.textContent).not.toContain('70-field')
      const summary = panel.querySelector('textarea')!.value
      expect(summary).toContain('Local read incomplete')
      expect(summary).toContain('Omitted fields: 3')
      expect(summary).not.toContain('Cloud batch')
    } finally {
      mi.auth.lanOnly.set(false)
    }
  })

  describe('omitted LAN fields', () => {
    const device = { ...station, localControl: true, rowRef: 'row' }
    const report = {
      ...snapshot,
      local: 'Active',
      omitted: 8,
      omittedText: 1,
      truncated: true,
    }
    const first = [
      {
        siid: 2,
        label: 'Light',
        properties: [
          { piid: 1, label: 'Duplicate', state: value(false) },
          { piid: 7, label: 'Runtime', state: value(23), control: range },
        ],
      },
      {
        siid: 17,
        label: 'Appliance',
        properties: [
          { piid: 4, label: 'Device Fault', state: value(42) },
          { piid: 9, label: 'Mode', state: { kind: 'Unsupported' } },
          { piid: 11, label: 'Level', state: { kind: 'Unavailable' } },
          { piid: 12, label: 'Timer', state: value(6) },
          { piid: 13, label: 'Target', state: value(8) },
        ],
      },
    ]
    const last = [
      {
        siid: 17,
        label: 'Appliance',
        properties: [
          { piid: 9, label: 'Duplicate', state: value(3) },
          { piid: 18, label: 'Duration', state: value(10) },
        ],
      },
    ]
    const native = platform.supportsLocalLights
    beforeEach(() => {
      mi.auth.lanOnly.set(true)
      mi.getReadings.mockImplementation(async () => structuredClone(report))
    })
    afterEach(() => {
      mi.auth.lanOnly.set(false)
      platform.supportsLocalLights = native
    })

    async function info(item = device) {
      const rendered = await render(item)
      const panel = await rendered.open()
      rendered.button('Device info').click()
      await rendered.settle()
      const details = panel.querySelector<HTMLDetailsElement>('.device-report details')!
      const toggle = async (open = true) => {
        details.open = open
        details.dispatchEvent(new Event('toggle'))
        await rendered.settle()
      }
      const refresh = () => rendered.find('[aria-label="Refresh reported values"]').click()
      return { ...rendered, panel, details, toggle, refresh }
    }

    it('opens one progressive list, merging by address without changing the card or its grants', async () => {
      const a = pending()
      const b = pending()
      mi.readOmitted.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
      const { panel, details, toggle, settle, fixture } = await info()
      const card = fixture.componentInstance.controls()!
      const original = card.readings()
      const view = card.reported()
      expect(details.open).toBe(false)
      expect(details.querySelector('summary')!.textContent).toContain('Reported values')
      expect(panel.textContent).not.toMatch(
        /Omitted fields|Read next|Read previous|Load more|Page \d/
      )
      expect(mi.readOmitted).not.toHaveBeenCalled()
      await toggle()
      expect(details.textContent).toContain('Brightness')
      expect(details.textContent).toContain('Loading more values')
      expect(mi.readOmitted).toHaveBeenCalledExactlyOnceWith(device, 0)
      a.resolve(first)
      await a.promise
      await Promise.resolve()
      await settle()
      expect(details.textContent).toContain('Device Fault')
      expect(details.textContent).toContain('Unsupported')
      expect(details.textContent).toContain('Unavailable')
      expect(details.textContent).toContain('Loading more values')
      expect(mi.readOmitted.mock.calls.map(([, page]) => page)).toEqual([0, 1])
      b.resolve(last)
      await b.promise
      await Promise.resolve()
      await settle()
      expect(details.textContent).toContain('Duration')
      expect(details.textContent).toContain('Device Fault')
      expect(details.textContent).toContain('Brightness')
      expect(details.textContent).not.toMatch(/Duplicate|Loading|missing/)

      expect(Array.from(details.querySelectorAll('h3 small'), (el) => el.textContent)).toEqual([
        'SIID 2',
        'SIID 17',
      ])
      expect(details.textContent).toMatch(/Runtime\s*PIID 7\s*Read-only/)
      expect(panel.textContent).not.toContain('18-field')
      expect(panel.querySelector('textarea')!.value).toContain('Omitted fields: 1')
      expect(card.readings()).toBe(original)
      expect(card.reported()).toBe(view)
      expect(original).toEqual(report)
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
      expect(mi.setProperty).not.toHaveBeenCalled()
      expect(mi.setLight).not.toHaveBeenCalled()
    })

    it('dispatches a power tap after Back when an extra page releases the device', async () => {
      const late = pending()
      mi.readOmitted.mockReturnValueOnce(late.promise)
      mi.setProperty.mockResolvedValue({ kind: 'Rejected' })
      const { toggle, button, settle, fixture } = await info()
      await toggle()
      button('Back').click()
      await settle()
      const card = fixture.componentInstance.controls()!
      const power = card.view()!.shortcuts.find((f) => f.hint === 'Power')!
      card.write(power, false)
      expect(mi.setProperty).not.toHaveBeenCalled()
      late.resolve(first)
      await settle()
      await settle()
      expect(mi.setProperty).toHaveBeenCalledTimes(1)
      expect(mi.readOmitted).toHaveBeenCalledTimes(1)
    })

    it('loads more fields after a verified local reply even if listed offline', async () => {
      mi.readOmitted.mockResolvedValueOnce(first).mockResolvedValueOnce(last)
      const { toggle, panel, settle } = await info({ ...device, isOnline: false })
      expect(panel.textContent).toContain('7 more fields')
      await toggle()
      await settle()
      expect(panel.textContent).toContain('Duration')
      expect(mi.readOmitted).toHaveBeenCalledTimes(2)
    })

    it('stops a long run of failed pages and keeps the missing count', async () => {
      mi.getReadings.mockResolvedValueOnce({ ...report, omitted: 61 })
      mi.readOmitted.mockResolvedValue(null)
      const { toggle, panel, details, settle } = await info()
      await toggle()
      await settle()
      expect(mi.readOmitted).toHaveBeenCalledTimes(2)
      expect(panel.textContent).toContain('60 more fields')
      expect(details.textContent).toContain('Refresh to try again')
      expect(details.textContent).not.toContain('Loading more')
    })

    it('resets the failure run on a reply and retains earlier values when stopping', async () => {
      mi.getReadings.mockResolvedValueOnce({ ...report, omitted: 61 })
      mi.readOmitted
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(first)
        .mockRejectedValue(Error())
      const { toggle, panel, details, settle } = await info()
      await toggle()
      await settle()
      expect(mi.readOmitted).toHaveBeenCalledTimes(4)
      expect(panel.textContent).toContain('54 more fields')
      expect(details.textContent).toContain('Device Fault')
      expect(details.textContent).toContain('Refresh to try again')
    })

    it('keeps partial results, skips a lost page and refreshes once on request, never on polls', async () => {
      mi.getReadings.mockResolvedValueOnce({ ...report, omitted: 14 })
      mi.readOmitted
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(Error())
        .mockResolvedValueOnce(last)
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(last)
      const { toggle, details, settle, refresh, fixture } = await info()
      await toggle()
      await settle()
      expect(details.textContent).toContain('Device Fault')
      expect(details.textContent).toContain('Refresh to try again')
      expect(mi.readOmitted).toHaveBeenCalledTimes(3)
      expect(details.textContent).toContain('Duration')
      refresh()
      await settle()
      await settle()
      expect(details.textContent).toContain('Duration')
      expect(mi.readOmitted.mock.calls.map(([, page]) => page)).toEqual([0, 1, 2, 0, 1])
      fixture.componentInstance.controls()!.refresh('renew')
      await settle()
      expect(details.textContent).toContain('Duration')
      expect(details.textContent).toContain('Additional values checked')
      expect(mi.readOmitted).toHaveBeenCalledTimes(5)
      expect(mi.getReadings).toHaveBeenCalledTimes(3)
      await toggle(false)
      refresh()
      await settle()
      expect(mi.readOmitted).toHaveBeenCalledTimes(5)
    })

    it('replaces an in-flight pass with one fresh read on manual refresh', async () => {
      const late = pending()
      mi.readOmitted.mockReturnValueOnce(late.promise).mockResolvedValue(null)
      const { toggle, details, refresh, settle } = await info()
      await toggle()
      refresh()
      refresh()
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
      late.resolve(first)
      await late.promise
      await settle()
      await settle()
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      expect(mi.readOmitted.mock.calls.map(([, page]) => page)).toEqual([0, 0, 1])
      expect(details.textContent).not.toContain('Device Fault')
    })

    it('stops when a field reports the device offline', async () => {
      mi.readOmitted.mockResolvedValueOnce([
        {
          siid: 7,
          label: 'Media',
          properties: [{ piid: 5, label: 'Input', state: { kind: 'Offline' } }],
        },
      ])
      const { toggle, details, settle } = await info()
      await toggle()
      await settle()
      expect(details.textContent).toContain('Offline')
      expect(mi.readOmitted).toHaveBeenCalledTimes(1)
    })

    for (const reason of ['collapse', 'back', 'session', 'stale', 'replacement']) {
      it('drops late replies and stops on ' + reason, async () => {
        const next = pending()
        mi.readOmitted.mockReturnValueOnce(next.promise)
        const { toggle, details, button, fixture, replace, settle } = await info()
        await toggle()
        expect(mi.readOmitted).toHaveBeenCalledTimes(1)
        if (reason === 'collapse') await toggle(false)
        if (reason === 'back') button('Back').click()
        if (reason === 'session') session.set({ id: 1, revision: 1 })
        if (reason === 'stale') fixture.componentInstance.controls()!.stale.set(true)
        if (reason === 'replacement') await replace({ ...device, name: 'Replacement' })
        await settle()
        next.resolve(first)
        await next.promise
        await Promise.resolve()
        await settle()
        expect(details.textContent).not.toContain('Device Fault')
        expect(mi.readOmitted).toHaveBeenCalledTimes(1)
      })
    }

    it('waits for the in-flight request when reopening and ignores its result', async () => {
      const next = pending()
      mi.readOmitted.mockReturnValueOnce(next.promise).mockResolvedValue(null)
      const { toggle, details, settle } = await info()
      await toggle()
      await toggle(false)
      await toggle()
      expect(mi.readOmitted).toHaveBeenCalledTimes(1)
      next.resolve(first)
      await next.promise
      await Promise.resolve()
      await settle()
      await settle()
      expect(mi.readOmitted.mock.calls.map(([, page]) => page)).toEqual([0, 0, 1])
      expect(details.textContent).not.toContain('Device Fault')
      expect(details.textContent).toContain('Refresh to try again')
    })

    for (const reason of ['browser', 'auto', 'text', 'missing row', 'standby', 'unverified']) {
      it('skips supplemental reads for ' + reason, async () => {
        if (reason === 'browser') platform.supportsLocalLights = false
        if (reason === 'auto') mi.auth.lanOnly.set(false)
        if (reason === 'text') mi.getReadings.mockResolvedValue({ ...report, omittedText: 8 })
        if (reason === 'unverified')
          mi.getReadings.mockResolvedValue({ ...report, verifySpec: true })
        if (reason === 'standby') mi.getReadings.mockResolvedValue({ ...report, local: 'Standby' })
        const { toggle } = await info({
          ...device,
          rowRef: reason === 'missing row' ? '' : 'row',
        })
        await toggle()
        expect(mi.readOmitted).not.toHaveBeenCalled()
      })
    }
  })

  it('retires partial diagnostics while a renewed client waits for its first reply', async () => {
    const next = pending()
    mi.getReadings
      .mockResolvedValueOnce({
        ...snapshot,
        batchFailed: true,
        omitted: 7,
        local: { Skipped: 'Text' },
      })
      .mockReturnValueOnce(next.promise)
    const { open, button, settle } = await render({ ...bulb, lanControl: false })
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.textContent).toContain('7 fields omitted')
    session.set({ id: 1, revision: 1 })
    await settle()
    expect(panel.textContent).not.toMatch(/Last read|omitted|skipped|interrupted/)
    expect(panel.querySelector('textarea')!.value).not.toMatch(/Cloud|skipped|Omitted|Available/)
    next.resolve({ kind: 'Busy' })
    await settle()
  })

  for (const reason of ['offline', 'batch']) {
    it('keeps read-only values, separates omissions and retries a partial ' + reason, async () => {
      mi.getReadings.mockResolvedValueOnce({
        ...available,
        truncated: true,
        omitted: 7,
        batchFailed: reason === 'batch',
        // Even an inconsistent adapter reply cannot retain a control or action.
        services: [
          {
            ...light,
            actions: [command('Identify', 'Locate', 1)],
            properties: [
              brightness,
              {
                ...power,
                state: { kind: reason === 'offline' ? 'Offline' : 'Unavailable' },
                control: undefined,
              },
            ],
          },
        ],
      })
      const { host, fixture, button, open, settle } = await render()
      expect(host.querySelector('article')!.textContent).toContain('64%')
      expect(button('Retry status')).toBeTruthy()
      expect(fixture.componentInstance.controls()!.onCard()).toHaveLength(0)
      expect(host.querySelector('article input')).toBeNull()
      if (reason === 'offline') expect(mi.readLanControl).not.toHaveBeenCalled()
      const panel = await open()
      expect(button('Edit card')).toBeUndefined()
      expect(button('Locate')).toBeUndefined()
      button('Device info').click()
      await settle()
      expect(panel.textContent).toContain('7 fields omitted')
      expect(panel.textContent).toContain('Read-only')
      expect(panel.textContent).toContain('64%')
      expect(button('Send raw command').textContent).toContain('Xiaomi Cloud')
      panel.querySelector<HTMLButtonElement>('.device-data button.btn')!.click()
      await settle()
      expect(panel.textContent).not.toContain('omitted')
      expect(fixture.componentInstance.controls()!.onCard().length).toBeGreaterThan(0)
      expect(mi.setProperty).not.toHaveBeenCalled()
      expect(mi.invokeAction).not.toHaveBeenCalled()
    })
  }

  it('labels cloud actions without inventing a status read', async () => {
    mi.getReadings.mockResolvedValue(actionView(command('Identify', 'Identify', 1)))
    const { host, button, open, settle } = await render()
    expect(host.textContent).toContain('Cloud actions only')
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.querySelector('textarea')!.value).not.toContain('Last route: Xiaomi Cloud')
    expect(panel.textContent).not.toContain('Last read')
  })

  it('stops after an offline reading even if the inventory still says online', async () => {
    mi.getReadings.mockResolvedValue({
      ...available,
      truncated: true,
      omitted: 1,
      services: [{ ...light, properties: [{ ...power, state: { kind: 'Offline' } }] }],
    })
    const { host, open, button, settle } = await render()
    expect(host.textContent).toContain('Offline')
    expect(host.querySelector('app-lan-control')).toBeNull()
    expect(host.querySelector('[role=switch]')).toBeNull()
    expect(mi.readLanControl).not.toHaveBeenCalled()
    const panel = await open()
    button('Device info').click()
    await settle()
    expect(panel.textContent).toContain('1 field omitted')
    expect(panel.textContent).not.toContain('Last read')
    expect(panel.querySelector('textarea')!.value).not.toContain('Last route')
  })

  for (const moved of [true, false]) {
    it('keeps useful focus after a failed automatic read, moved=' + moved, async () => {
      const late = pending()
      mi.getReadings
        .mockResolvedValueOnce(actionView(command('Playback', 'Next', 3)))
        .mockRejectedValueOnce('private')
      mi.invokeAction.mockReturnValueOnce(late.promise)
      const { button, find, settle } = await render({ ...bulb, lanControl: false })
      const action = button('Next')
      const destination = find(
        moved ? 'article [aria-haspopup]' : 'article [aria-label="Refresh device"]'
      )
      action.focus()
      action.click()
      await settle()
      if (moved) destination.focus()
      late.resolve({ kind: 'Acknowledged' })
      await settle()
      await expect
        .poll(() => !action.isConnected && document.activeElement === destination)
        .toBe(true)
    })
  }

  it('drops queued work and late replies after teardown or session change', async () => {
    const a = pending(),
      b = pending()
    mi.getReadings.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    const first = await render(),
      second = await render({ ...bulb, did: '2' })
    await render({ ...bulb, did: '3' })
    first.fixture.destroy()
    session.set({ id: 2, revision: 0 })
    a.resolve(snapshot)
    b.resolve(snapshot)
    await second.settle()
    expect(mi.getReadings).toHaveBeenCalledTimes(2)
    expect(mi.readLanControl).not.toHaveBeenCalled()
    expect(second.host.querySelector('article [role=switch]')).toBeNull()
  })

  it('holds a replacement for the same DID until the old send settles, then ignores its reply', async () => {
    const pendingWrite = pending()
    mi.setProperty.mockReturnValueOnce(pendingWrite.promise)
    const { host, find, replace } = await render()
    find('article app-property-control button').click()
    await replace({ ...bulb, model: 'yeelink.light.color2', name: 'New Lamp' })
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
    pendingWrite.resolve(matched(true))
    await expect.poll(() => mi.getReadings.mock.calls.length).toBe(2)
    expect(mi.getReadings).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'New Lamp' }),
      false
    )
    expect(host.textContent).not.toContain('matches')
    expect(mi.setProperty).toHaveBeenCalledTimes(1)
  })

  it('shares one snapshot and drops technical data and token on native or explicit dismissal', async () => {
    const debug = { piid: 16, label: 'Debug', state: value('9223372036854775807') }
    mi.getReadings.mockResolvedValue({
      ...snapshot,
      services: [{ ...light, properties: [power, debug] }],
    })
    const { host, find, button, open, settle } = await render()
    for (const close of ['native', 'button']) {
      const dialog = await open()
      expect(host.innerHTML).not.toContain(bulb.token)
      expect(host.textContent).not.toContain('9223372036854775807')
      button('Device info').click()
      await settle()
      expect(host.textContent).toContain('9223372036854775807')
      expect(host.innerHTML).not.toContain(bulb.token)
      button('Reveal token').click()
      await settle()
      expect(host.textContent).toContain(bulb.token)
      if (close === 'native') dialog.close()
      else find('dialog [aria-label="Close"]').click()
      await settle()
      expect(host.innerHTML).not.toContain(bulb.token)
      expect(document.activeElement === find('article [aria-haspopup]')).toBe(true)
    }
    expect(mi.getReadings).toHaveBeenCalledTimes(1)
    expect(mi.readLanControl).toHaveBeenCalledTimes(1)
  })

  describe('diagnostic summary', () => {
    const supported = platform.supportsLocalLights
    afterEach(() => {
      platform.supportsLocalLights = supported
      mi.auth.lanOnly.set(false)
    })

    it('keeps vendor labels, values and tickets out of the shareable summary', async () => {
      mi.getReadings.mockResolvedValue({
        ...available,
        services: [
          {
            label: 'Vendor label',
            siid: 19,
            properties: [
              {
                piid: 9,
                label: 'Custom setting',
                state: value(91, 'Vendor value'),
                control: {
                  setting: true,
                  vendor: true,
                  ticket: 'vendor-ticket',
                  domain: {
                    kind: 'Choice',
                    options: [
                      { value: 91, label: 'Vendor value' },
                      { value: 92, label: 'Other' },
                      { value: 93, label: 'Third' },
                    ],
                  },
                },
              },
            ],
          },
        ],
      })
      const { preview } = await diagnostics()
      expect(preview.value).not.toMatch(/vendor|custom setting|91|19\.9/i)
    })

    async function diagnostics(device = bulb) {
      const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
      const { open, button, settle, fixture } = await render(device)
      const panel = await open()
      button('Device info').click()
      await settle()
      const preview = panel.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Diagnostic summary"]'
      )!
      const disclosure = preview.closest('details')!
      expect(disclosure.open).toBe(false)
      disclosure.querySelector('summary')!.click()
      await settle()
      expect(preview.readOnly).toBe(true)
      expect(write).not.toHaveBeenCalled()
      const copy = button('Copy diagnostic summary')
      const status = disclosure.querySelector('[role=status]')!
      return {
        preview,
        copy,
        status,
        write,
        button,
        settle,
        card: fixture.componentInstance.controls()!,
      }
    }

    it('copies only the preview even with a revealed token and raw readings', async () => {
      mi.getReadings.mockResolvedValue({
        ...snapshot,
        local: 'Active',
        truncated: true,
        verifySpec: true,
        services: [
          {
            ...light,
            properties: [power, { piid: 16, label: 'Debug', state: value('private-value') }],
          },
        ],
      })
      const device = {
        ...bulb,
        did: 'private-id',
        name: 'Private name',
        localip: '192.0.2.123',
        mac: '02:00:ab:cd:ef:01',
        ssid: 'private-network',
        uid: 987654,
        latitude: '12.3456',
        longitude: '78.9012',
        tokenRef: 'private-handle',
        extra: { fw_version: '2.0.8_0022', secret: 'private-extra' },
      }
      const { preview, copy, status, write, button, settle, card } = await diagnostics(device)
      button('Reveal token').click()
      card.message.set('Private error')
      card.stale.set(true)
      await settle()
      expect(preview.closest('dialog')!.textContent).toContain(bulb.token)
      const expected = [
        'Control: Auto',
        'Last route: Local (miIO)',
        'Result: Available',
        'Settings: Stale',
        'Spec: Unverified',
        'Truncated: Yes',
      ].join('\n')
      expect(preview.value).toBe(expected)
      copy.click()
      await settle()
      expect(write).toHaveBeenCalledExactlyOnceWith(expected)
      expect(status.textContent).toBe('Summary copied')
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
      expect(mi.getSpec).not.toHaveBeenCalled()
    })

    it.each([
      ['192.0.2.123', '192.0.2.123'],
      ['yeelink.light.color5\nPrivate', '1.2.3-private'],
      ['example.fan.' + 'a'.repeat(32), '12345678901234567890123456789012'],
    ])('rejects untrusted metadata and result text for %s', async (model, fw_version) => {
      mi.getReadings.mockResolvedValue({ kind: 'private-error' })
      const device = { ...bulb, model, extra: { fw_version } }
      const { preview, copy, write, settle } = await diagnostics(device)
      const expected = 'Control: Auto\nResult: Unknown'
      expect(preview.value).toBe(expected)
      copy.click()
      await settle()
      expect(write).toHaveBeenCalledExactlyOnceWith(expected)
    })

    it('keeps failed and unsupported reports distinct and recovers after clipboard denial', async () => {
      mi.auth.lanOnly.set(true)
      mi.getReadings.mockResolvedValue(null)
      const device = { ...bulb, localControl: true }
      const { preview, copy, status, write, card, settle } = await diagnostics(device)
      const prefix = 'Control: LAN only\nResult: '
      expect(preview.value).toBe(prefix + 'ReadFailed')
      write.mockRejectedValueOnce(new Error('Private clipboard error'))
      copy.click()
      await settle()
      expect(status.textContent).toBe('Select the summary and copy it manually.')
      copy.click()
      await settle()
      expect(status.textContent).toBe('Summary copied')
      card.readings.set({ kind: 'Unsupported' })
      // A report arriving just before the click must not copy unseen text.
      copy.click()
      expect(write).toHaveBeenCalledTimes(2)
      await settle()
      expect(preview.value).toBe(prefix + 'Unsupported')
      expect(status.textContent).toBe('')
      copy.click()
      await settle()
      expect(write).toHaveBeenLastCalledWith(prefix + 'Unsupported')
    })

    it('updates a visible browser preview without carrying over a late copy result', async () => {
      platform.supportsLocalLights = false
      const { preview, copy, status, write, card, settle } = await diagnostics()
      const prefix = 'Control: Browser (cloud only)\n'
      expect(preview.value).toBe(prefix + 'Last route: Xiaomi Cloud\nResult: Available')
      const slow = pending()
      write.mockImplementationOnce(async () => {
        await slow.promise
      })
      copy.click()
      card.readings.set(undefined)
      await settle()
      expect(preview.value).toBe(prefix + 'Result: Checking…')
      slow.resolve(null)
      await settle()
      expect(status.textContent).toBe('')
      expect(write).toHaveBeenCalledExactlyOnceWith(
        prefix + 'Last route: Xiaomi Cloud\nResult: Available'
      )
    })
  })

  describe('write feedback', () => {
    const reading = (level: number) => {
      const data = structuredClone(snapshot)
      data.services[0].properties[1].state = value(level)
      return data
    }
    const warmth = {
      ...brightness,
      piid: 3,
      hint: 'Temperature',
      label: 'Color Temperature',
      unit: 'kelvin',
      state: value(40),
      control: { ...range, ticket: 'warmth' },
    }
    const differs = (v: number) => ({
      kind: 'Acknowledged',
      pending: false,
      check: { kind: 'Different', state: value(v) },
    })

    function drag(slider: HTMLInputElement, level: number) {
      press(slider)
      move(slider, level)
      change(slider, String(level))
    }

    async function choose(gesture: 'pointer' | 'keyboard', level: number) {
      const view = await render()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const slider = () => view.host.querySelector<HTMLInputElement>('article input[type=range]')!
      if (gesture === 'pointer') press(slider())
      else slider().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
      slider().value = String(level)
      slider().dispatchEvent(new Event('input'))
      if (gesture === 'pointer') slider().dispatchEvent(new Event('change'))
      else slider().dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft' }))
      await view.settle()
      return { ...view, slider }
    }

    for (const gesture of ['pointer', 'keyboard'] as const) {
      it('holds a released brightness through lagging reports, ' + gesture, async () => {
        const write = pending()
        mi.setProperty.mockReturnValueOnce(write.promise)
        const { host, slider, settle } = await choose(gesture, 50)
        // Nothing has answered yet. The control keeps the released value.
        expect(slider().value).toBe('50')
        expect(slider().getAttribute('aria-valuetext')).toBe('50%')
        // The next choice stays possible meanwhile.
        expect(slider().getAttribute('aria-disabled')).toBe('false')
        mi.getReadings.mockResolvedValueOnce(reading(64)).mockResolvedValueOnce(reading(50))
        write.resolve(differs(64))
        await settle()
        expect(slider().value).toBe('50')
        expect(host.textContent).not.toMatch(/differs|reports|Sending|matches/)
        expect(mi.getReadings).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(confirmations[0])
        await settle()
        expect(mi.getReadings).toHaveBeenCalledTimes(2)
        expect(slider().value).toBe('50')
        await vi.advanceTimersByTimeAsync(confirmations[1])
        await settle()
        expect(mi.getReadings).toHaveBeenCalledTimes(3)
        expect(slider().value).toBe('50')
        expect(slider().getAttribute('aria-disabled')).toBe('false')
        expect(host.querySelector('[role=status]')).toBeNull()
        await vi.advanceTimersByTimeAsync(60_000)
        expect(mi.getReadings).toHaveBeenCalledTimes(3)
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(bulb, 2, 2, 'level', 50)
      })
    }

    // Synthetic replay of the measured shape: slow LAN status, a stale first
    // confirmation and a correct second one. Times are fake-timer milliseconds.
    for (const lag of [false, true]) {
      it(
        'settles once fresh property grants arrive, without rereading LAN, lag=' + lag,
        async () => {
          const later = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms))
          const view = await render()
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          mi.readLanControl.mockImplementation(() => later(3200, lan))
          const reads = lag ? [reading(64), reading(50)] : [reading(50)]
          mi.getReadings.mockImplementation(() => later(500, reads.shift() ?? reading(50)))
          mi.setProperty.mockImplementation(() => later(500, lag ? differs(64) : matched(50)))
          const slider = () =>
            view.host.querySelector<HTMLInputElement>('article input[type=range]')!
          const refresh = () => view.find('article [aria-label="Refresh device"]')
          let settled = -1
          drag(slider(), 50)
          await view.settle()
          for (let t = 0; t < 15_000 && settled < 0; t += 100) {
            expect(slider().value).toBe('50')
            expect(slider().getAttribute('aria-disabled')).toBe('false')
            await vi.advanceTimersByTimeAsync(100)
            await view.settle()
            if (refresh().getAttribute('aria-busy') === 'false') settled = t + 100
          }
          // Write 500, then reads of 500 after waits of 1500 and 3000 for a lag.
          expect(settled).toBe(lag ? 500 + 1500 + 500 + 3000 + 500 : 500 + 500)
          expect(mi.setProperty).toHaveBeenCalledTimes(1)
          expect(mi.getReadings).toHaveBeenCalledTimes(lag ? 3 : 2)
          expect(mi.readLanControl).toHaveBeenCalledTimes(1)
          expect(view.host.querySelector('[role=status]')).toBeNull()
          expect(
            view.host.querySelector('app-lan-control [role=switch]')!.getAttribute('aria-disabled')
          ).toBe('false')
        }
      )
    }

    it('keeps a held LAN grant on its original deadline', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
      const view = await render()
      await vi.advanceTimersByTimeAsync(1)
      expect(mi.readLanControl).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(60_000)
      mi.getReadings.mockResolvedValue(reading(50))
      drag(view.host.querySelector<HTMLInputElement>('article input[type=range]')!, 50)
      await vi.advanceTimersByTimeAsync(10)
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      expect(mi.readLanControl).toHaveBeenCalledTimes(1)
      // The first LAN grant was issued at zero. Renew 30 s before its expiry.
      await vi.advanceTimersByTimeAsync(270_000 - 60_010 - 1000)
      expect(mi.readLanControl).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(2000)
      expect(mi.readLanControl).toHaveBeenCalledTimes(2)
      // The newer property grants keep their own, later deadline.
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mi.getReadings).toHaveBeenCalledTimes(3)
    })

    it('keeps the released value through a matched check, an old report and a fresh one', async () => {
      mi.setProperty.mockResolvedValueOnce(matched(50))
      mi.getReadings
        .mockResolvedValueOnce(snapshot)
        .mockResolvedValueOnce(reading(64))
        .mockResolvedValueOnce(reading(50))
      const { host, slider, settle, open } = await choose('pointer', 50)
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      await open()
      window.dispatchEvent(new Event('focus'))
      await settle()
      expect(slider().value).toBe('50')
      expect(host.textContent).not.toContain('reports')
      await vi.advanceTimersByTimeAsync(confirmations[1])
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(3)
      expect(slider().value).toBe('50')
      expect(host.querySelector('article app-device-readings > [role=status]')).toBeNull()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mi.getReadings).toHaveBeenCalledTimes(3)
      expect(mi.setProperty).toHaveBeenCalledTimes(1)
    })

    for (const [name, last, text] of [
      [
        'a lasting mismatch',
        () => reading(64),
        'Brightness · Device reported a different value after the change.',
      ],
      [
        'a missing row',
        () => ({ ...available, services: [{ ...light, properties: [power] }] }),
        'Brightness · Change unconfirmed. Check the device.',
      ],
      [
        'a failed read',
        () => Promise.reject('private'),
        'Brightness · Change unconfirmed. Check the device.',
      ],
    ] as const) {
      it('contradicts a matched check only after ' + name, async () => {
        mi.setProperty.mockResolvedValueOnce(matched(50))
        mi.getReadings
          .mockResolvedValueOnce(snapshot)
          .mockResolvedValueOnce(reading(64))
          .mockImplementationOnce(async () => last())
        const { host, slider, settle } = await choose('pointer', 50)
        await settle()
        expect(slider().value).toBe('50')
        await vi.advanceTimersByTimeAsync(confirmations[1])
        await settle()
        expect(host.textContent).toContain(text)
        expect(host.textContent).not.toContain('private')
        expect(slider()?.value ?? 'gone').toBe(name === 'a lasting mismatch' ? '64' : 'gone')
        await vi.advanceTimersByTimeAsync(60_000)
        expect(mi.getReadings).toHaveBeenCalledTimes(3)
        expect(mi.setProperty).toHaveBeenCalledTimes(1)
      })
    }

    it('keeps the actual report in Device info while a choice is shown', async () => {
      const write = pending()
      mi.setProperty.mockReturnValueOnce(write.promise)
      const { open, button, slider, settle } = await choose('pointer', 50)
      const panel = await open()
      button('Device info').click()
      await settle()
      expect(slider().value).toBe('50')
      expect(panel.querySelector('.device-report')!.textContent).toContain('64%')
      expect(panel.querySelector('.device-report')!.textContent).not.toContain('50%')
      expect(button('Send raw command').getAttribute('aria-disabled')).toBe('true')
    })

    it('reads again after hiding between two confirmations', async () => {
      mi.setProperty.mockResolvedValueOnce(differs(64))
      mi.getReadings
        .mockResolvedValueOnce(snapshot)
        .mockResolvedValueOnce(reading(64))
        .mockResolvedValueOnce(reading(50))
      const { slider, settle, show } = await choose('pointer', 50)
      await vi.advanceTimersByTimeAsync(confirmations[0])
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      show(false)
      show(true)
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(3)
      expect(slider().value).toBe('50')
    })

    it('ignores a reply from before the card was hidden and shown', async () => {
      const old = pending()
      const { host, settle, show } = await render(bulb, false)
      mi.getReadings.mockReturnValueOnce(old.promise).mockResolvedValueOnce(reading(33))
      show()
      show(false)
      show()
      old.resolve(reading(99))
      await settle()
      await expect
        .poll(() => host.querySelector<HTMLInputElement>('article input[type=range]')?.value)
        .toBe('33')
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
    })

    it('keeps the next gesture when the previous confirmation deadline passes', async () => {
      mi.setProperty.mockResolvedValueOnce(matched(50)).mockResolvedValueOnce(matched(35))
      mi.getReadings.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(reading(50))
      const { fixture, slider, settle } = await choose('pointer', 50)
      const card = fixture.componentInstance.controls()!
      await settle()
      expect(card.pending()).toBe(false)
      expect(slider().value).toBe('50')
      await vi.advanceTimersByTimeAsync(confirmWithin - 50)
      const read = pending()
      mi.getReadings.mockReturnValueOnce(read.promise).mockResolvedValueOnce(reading(35))
      card.refresh('renew')
      drag(slider(), 35)
      await settle()
      expect(card.pending()).toBe(true)
      expect(slider().value).toBe('35')
      await vi.advanceTimersByTimeAsync(100)
      await settle()
      expect(card.pending()).toBe(true)
      read.resolve(reading(50))
      await vi.advanceTimersByTimeAsync(1)
      await settle()
      expect(mi.setProperty).toHaveBeenCalledTimes(2)
      expect(slider().value).toBe('35')
    })

    it('stops showing a choice when a confirmation stays unanswered', async () => {
      const read = pending()
      mi.setProperty.mockResolvedValueOnce(matched(50))
      mi.getReadings.mockResolvedValueOnce(snapshot).mockReturnValueOnce(read.promise)
      const { host, slider, settle } = await choose('pointer', 50)
      await vi.advanceTimersByTimeAsync(confirmWithin)
      await settle()
      expect(host.textContent).toContain('Brightness · Change unconfirmed. Check the device.')
      expect(slider().value).toBe('64')
      read.resolve(reading(50))
      await expect.poll(() => slider().value).toBe('50')
      expect(mi.setProperty).toHaveBeenCalledTimes(1)
    })

    it('reports a genuine mismatch only after the last bounded read', async () => {
      mi.setProperty.mockResolvedValueOnce(differs(64))
      const { host, slider, settle } = await choose('pointer', 50)
      for (const delay of confirmations) {
        expect(slider().value).toBe('50')
        expect(host.textContent).not.toContain('reports')
        await vi.advanceTimersByTimeAsync(delay)
        await settle()
      }
      expect(slider().value).toBe('64')
      expect(host.querySelector('[role=status]')?.textContent).toContain(
        'Brightness · Device reported a different value after the change.'
      )
      expect(mi.getReadings).toHaveBeenCalledTimes(1 + confirmations.length)
      expect(mi.setProperty).toHaveBeenCalledTimes(1)
    })

    it('restores the report at once when nothing was accepted', async () => {
      mi.setProperty.mockResolvedValueOnce({ kind: 'Rejected' })
      const { host, slider, settle } = await choose('pointer', 50)
      await settle()
      expect(host.textContent).toContain('Brightness · Request rejected.')
      expect(slider().value).toBe('64')
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
    })

    it.each([
      [{ kind: 'Rejected' }, 'Request rejected'],
      [{ kind: 'Renewed' }, 'Session renewed'],
      [{ kind: 'Stale' }, 'Settings changed'],
      [{ ...matched(50), pending: true }, 'Pending.'],
    ] as const)(
      'retains a hidden write outcome %s and blocks a premature return',
      async (reply, text) => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { show, fixture, settle } = await choose('pointer', 50)
        show(false)
        show(true)
        await settle()
        const card = fixture.componentInstance.controls()!
        expect(card.locked()).toBe(true)
        first.resolve(reply)
        await settle()
        expect(card.message()).toContain(text)
        expect(mi.setProperty).toHaveBeenCalledTimes(1)
      }
    )

    it('keeps an unconfirmed change visible when the card scrolls away', async () => {
      mi.setProperty.mockResolvedValueOnce(differs(64))
      const { host, slider, settle, show } = await choose('pointer', 50)
      show(false)
      await settle()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
      expect(host.textContent).toContain('Change unconfirmed')
      show(true)
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      expect(slider().value).toBe('64')
    })

    describe('rapid choices', () => {
      const cutoff = (on: boolean) => {
        const data = reading(64)
        data.services[0].properties[0].state = value(on)
        return data
      }
      const sent = () => mi.setProperty.mock.calls.map(([, , piid, ticket, v]) => [piid, ticket, v])

      it('sends only the last of several values, with the ticket the check returned', async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { slider, settle } = await choose('pointer', 50)
        for (const level of [40, 30, 20]) {
          drag(slider(), level)
          await settle()
          expect(slider().value).toBe(String(level))
        }
        expect(sent()).toEqual([[2, 'level', 50]])
        mi.setProperty.mockResolvedValueOnce(matched(20, 'rotated-2'))
        mi.getReadings.mockResolvedValue(reading(20))
        first.resolve(matched(50))
        await settle()
        await expect.poll(sent).toEqual([
          [2, 'level', 50],
          [2, 'rotated', 20],
        ])
        await settle()
        expect(slider().value).toBe('20')
        expect(mi.getReadings).toHaveBeenCalledTimes(2)
      })

      it('bounds confirmation reads if the next choice loses its grant', async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { host, slider, settle } = await choose('pointer', 50)
        drag(slider(), 40)
        const unavailable = reading(64)
        Reflect.deleteProperty(unavailable.services[0].properties[1], 'control')
        // Cap the mock even if the client regresses to an immediate retry loop.
        mi.getReadings.mockImplementation(async () =>
          mi.getReadings.mock.calls.length > 4 ? { kind: 'Stale' } : unavailable
        )
        first.resolve(differs(64))
        await settle()
        expect(mi.getReadings).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(20_000)
        await settle()
        expect(mi.getReadings.mock.calls.length).toBeLessThanOrEqual(4)
        expect(sent()).toEqual([[2, 'level', 50]])
        expect(host.textContent).toContain('not sent')
      })

      it('sends nothing more after returning to the value in flight', async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { slider, settle } = await choose('pointer', 50)
        drag(slider(), 40)
        drag(slider(), 50)
        mi.getReadings.mockResolvedValue(reading(50))
        first.resolve(matched(50))
        await settle()
        await vi.advanceTimersByTimeAsync(20_000)
        expect(sent()).toEqual([[2, 'level', 50]])
        expect(slider().value).toBe('50')
      })

      it('reports the unsent return when the earlier change never appears', async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { host, slider, settle } = await choose('pointer', 50)
        drag(slider(), 64)
        mi.getReadings.mockResolvedValue(reading(64))
        first.resolve(differs(64))
        await settle()
        await vi.advanceTimersByTimeAsync(20000)
        await settle()
        expect(sent()).toEqual([[2, 'level', 50]])
        expect(host.textContent).toContain('Last change not sent')
        expect(host.textContent).toContain('unconfirmed')
      })

      it('returns to the first value only once the report shows the sent one', async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { slider, settle } = await choose('pointer', 50)
        drag(slider(), 64)
        // The report still shows 64 from before the change, so nothing proves
        // that another send is needed or allowed yet.
        mi.getReadings.mockResolvedValueOnce(reading(64)).mockResolvedValueOnce(reading(50))
        mi.setProperty.mockResolvedValueOnce(matched(64))
        first.resolve(differs(64))
        await settle()
        expect(mi.getReadings).toHaveBeenCalledTimes(2)
        expect(sent()).toHaveLength(1)
        expect(slider().value).toBe('64')
        await vi.advanceTimersByTimeAsync(confirmations[0])
        await settle()
        expect(sent()).toEqual([
          [2, 'level', 50],
          [2, 'level', 64],
        ])
      })

      it('reads fresh grants before a different control, and keeps a quick switch-off', async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { find, host, slider, settle } = await choose('pointer', 50)
        find('article [aria-label^="Amber"]').click()
        await settle()
        expect(host.querySelector('.swatch.chosen')?.getAttribute('aria-label')).toContain('Amber')
        expect(mi.setLight).not.toHaveBeenCalled()
        const fresh = reading(50)
        fresh.lights[0].control!.ticket = 'color-2'
        mi.getReadings.mockResolvedValue(fresh)
        mi.setLight.mockResolvedValue(matched(0xffac44))
        first.resolve(matched(50))
        await settle()
        // A brightness change can alter the light mode. Its old color grant is dead.
        await expect
          .poll(() => mi.setLight.mock.calls)
          .toEqual([[bulb, 'Rgb', 'color-2', 0xffac44]])
        expect(mi.getReadings.mock.invocationCallOrder[1]).toBeLessThan(
          mi.setLight.mock.invocationCallOrder[0]
        )
        expect(slider().value).toBe('50')
      })

      it('switches off with the kept switch grant and drops changes that need the light', async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { find, host, slider, settle } = await choose('pointer', 50)
        find('article [aria-label^="Amber"]').click()
        drag(slider(), 30)
        find('article [role=switch]').click()
        await settle()
        expect(find('article [role=switch]').getAttribute('aria-checked')).toBe('false')
        expect(host.querySelector('article input[type=range]')).toBeNull()
        expect(host.querySelectorAll('article .shortcut-tiles > *')).toHaveLength(2)
        mi.getReadings.mockResolvedValue(cutoff(false))
        mi.setProperty.mockResolvedValueOnce(matched(false))
        first.resolve(matched(50))
        await settle()
        await vi.advanceTimersByTimeAsync(20_000)
        expect(sent()).toEqual([
          [2, 'level', 50],
          [1, 'switch', false],
        ])
        expect(mi.setLight).not.toHaveBeenCalled()
      })

      for (const outcome of ['Rejected', 'Unknown', 'Busy', 'Stale', 'Renewed'] as const) {
        it('sends nothing after ' + outcome + ' and says so', async () => {
          const first = pending()
          mi.setProperty.mockReturnValueOnce(first.promise)
          const { host, slider, settle } = await choose('pointer', 50)
          drag(slider(), 40)
          first.resolve({ kind: outcome })
          await settle()
          await vi.advanceTimersByTimeAsync(20_000)
          await settle()
          expect(sent()).toHaveLength(1)
          expect(host.textContent).toContain('Later changes were not sent.')
          expect(slider().value).toBe('64')
        })
      }

      it('names an unsent choice when the card leaves the screen', async () => {
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise)
        const { host, slider, settle, show } = await choose('pointer', 50)
        drag(slider(), 40)
        show(false)
        mi.getReadings.mockResolvedValue(reading(50))
        first.resolve(matched(50))
        await settle()
        show()
        await settle()
        await expect.poll(() => slider().value).toBe('50')
        expect(sent()).toHaveLength(1)
        expect(host.textContent).toContain('Brightness · Last change not sent. Choose again.')
      })

      for (const cause of ['age', 'session']) {
        it('drops an unsent choice after a change of ' + cause, async () => {
          const first = pending()
          mi.setProperty.mockReturnValueOnce(first.promise)
          const { host, advance } = await clockCard()
          const slider = () => host.querySelector<HTMLInputElement>('article input[type=range]')!
          drag(slider(), 50)
          drag(slider(), 40)
          if (cause === 'age') await advance(sendWithin + 1)
          else session.set({ id: 1, revision: 7 })
          mi.getReadings.mockResolvedValue(reading(50))
          first.resolve(matched(50))
          await advance(1000)
          expect(sent()).toHaveLength(1)
          expect(slider().value).toBe('50')
          if (cause === 'age') expect(host.textContent).toContain('Last change not sent.')
        })
      }

      it('drops brightness when an in-flight renewal finds the light off', async () => {
        const { fixture, host, settle } = await render()
        const read = pending()
        mi.getReadings.mockReturnValueOnce(read.promise)
        fixture.componentInstance.controls()!.refresh('renew')
        drag(host.querySelector<HTMLInputElement>('article input[type=range]')!, 50)
        read.resolve(cutoff(false))
        await settle()
        expect(sent()).toEqual([])
        expect(host.textContent).toContain('not sent')
      })

      it('retires a drag even when a renewal finished while it was active', async () => {
        const { host, advance } = await clockCard()
        const read = pending()
        mi.getReadings.mockReturnValueOnce(read.promise)
        await advance(270_000)
        const slider = host.querySelector<HTMLInputElement>('article input[type=range]')!
        press(slider)
        move(slider, 35)
        read.resolve(reading(58))
        await advance(1)
        expect(slider.value).toBe('35')
        await advance(300_001)
        expect(slider.value).toBe('58')
        expect(sent()).toEqual([])
      })

      it('holds a finished read until an active drag ends', async () => {
        const read = pending()
        mi.setProperty.mockResolvedValueOnce(matched(50))
        mi.getReadings.mockResolvedValueOnce(snapshot).mockReturnValueOnce(read.promise)
        const { slider, settle } = await choose('pointer', 50)
        await settle()
        press(slider())
        move(slider(), 35)
        const fresh = reading(50)
        Object.assign(fresh.services[0].properties[1], { control: { ...range, ticket: 'level-2' } })
        read.resolve(fresh)
        await settle()
        expect(slider().value).toBe('35')
        change(slider(), '35')
        expect(sent()).toEqual([
          [2, 'level', 50],
          [2, 'level-2', 35],
        ])
      })

      // Routing may resolve asynchronously before anything is sent. The seam
      // reports whether the gesture still counts and may decline to send.
      for (const change of ['none', 'newer', 'hidden'] as const) {
        it('lets a route decline a choice that is no longer wanted, change=' + change, async () => {
          const { host, fixture, settle, show } = await render()
          const card = fixture.componentInstance.controls()!
          const routes: { value: unknown; wanted: () => boolean; send: () => void }[] = []
          vi.spyOn(
            card as unknown as { transmit: (...args: never[]) => unknown },
            'transmit'
          ).mockImplementation(
            ((key: string, ticket: string, v: number, wanted: () => boolean) =>
              new Promise((resolve) =>
                routes.push({
                  value: v,
                  wanted,
                  send: () => resolve(wanted() ? mi.setProperty(bulb, 2, 2, ticket, v) : null),
                })
              )) as (...args: never[]) => unknown
          )
          const slider = () => host.querySelector<HTMLInputElement>('article input[type=range]')!
          mi.setProperty.mockImplementation(async (...args) => matched(args[4] as number))
          drag(slider(), 50)
          await settle()
          expect(routes.map((r) => r.wanted())).toEqual([true])
          if (change === 'newer') drag(slider(), 40)
          if (change === 'hidden') show(false)
          expect(routes[0].wanted()).toBe(change === 'none')
          routes[0].send()
          await settle()
          if (change === 'newer') {
            // Nothing was sent, so the first grant still belongs to the newer choice.
            await expect.poll(() => routes.length).toBe(2)
            expect(routes[1].value).toBe(40)
            routes[1].send()
            await settle()
          }
          expect(sent()).toEqual(
            change === 'none' ? [[2, 'level', 50]] : change === 'newer' ? [[2, 'level', 40]] : []
          )
        })
      }

      it('lets a tap wait for the LAN setting check', async () => {
        const network = pending()
        mi.readLanControl.mockReturnValueOnce(network.promise)
        const { host, find, settle } = await render()
        await expect.poll(() => mi.readLanControl.mock.calls.length).toBe(1)
        expect(host.querySelector('app-lan-control')).toBeNull()
        find('article [role=switch]').click()
        await settle()
        expect(find('article [role=switch]').getAttribute('aria-checked')).toBe('false')
        expect(mi.setProperty).not.toHaveBeenCalled()
        network.resolve(lan)
        await expect.poll(sent).toEqual([[1, 'switch', false]])
      })
    })

    const lightReport = (mode: string, kelvin: number, ticket: string) => ({
      ...available,
      services: [
        {
          ...light,
          properties: [
            { ...power, state: value(true) },
            { ...brightness, control: { ...range, ticket: 'level-' + ticket } },
            {
              ...warmth,
              state: value(kelvin),
              control: { ticket, domain: { kind: 'Range', min: 1700, max: 6500, step: 1 } },
            },
            {
              piid: 5,
              hint: 'Mode',
              label: 'Mode',
              format: 'uint8',
              state: value(mode === 'Color' ? 1 : mode === 'Day' ? 2 : 3, mode),
            },
          ],
        },
      ],
    })

    it.each(['stable', 'mode changed', 'incomplete'])(
      'checks queued warmth with a LAN-only text omission (%s)',
      async (result) => {
        mi.auth.lanOnly.set(true)
        try {
          const device = {
            ...bulb,
            model: 'example.light.wifi',
            localControl: true,
            lanControl: false,
          }
          const plan = { local: 'Active', truncated: true, omitted: 1, omittedText: 1 }
          const old = {
            ...lightReport(result === 'mode changed' ? 'Color' : 'Day', 4000, 'old'),
            ...plan,
          }
          const fresh = {
            ...lightReport('Day', 2700, 'fresh'),
            ...plan,
            batchFailed: result === 'incomplete',
          }
          mi.getReadings.mockResolvedValueOnce(old).mockResolvedValue(fresh)
          const first = pending()
          mi.setProperty.mockReturnValueOnce(first.promise).mockResolvedValue({ kind: 'Rejected' })
          const { open, button, settle, fixture } = await render(device)
          await open()
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          button('2700 K').click()
          await settle()
          button('5000 K').click()
          // A separate read can return a partial report. Even stray tickets must be ignored.
          first.resolve(
            result === 'incomplete' ? matched(2700, '') : { ...matched(2700, ''), view: fresh }
          )
          await vi.advanceTimersByTimeAsync(0)
          await settle()
          const card = fixture.componentInstance.controls()!
          const expected = [[device, 2, 3, 'old', 2700]]
          if (result === 'stable') expected.push([device, 2, 3, 'fresh', 5000])
          else expect(card.message()).toContain('not sent')
          expect(mi.setProperty.mock.calls).toEqual(expected)
          if (result === 'incomplete') {
            expect(card.incomplete()).toContain('Local read incomplete')
            expect(card.onCard()).toHaveLength(0)
            card.bulbChanged()
            await vi.advanceTimersByTimeAsync(31_000)
            expect(mi.getReadings).toHaveBeenCalledTimes(2)
          }
        } finally {
          mi.auth.lanOnly.set(false)
        }
      }
    )

    it.each(['Day', 'Color'])(
      'explains a rapid return to the stored cloud mode %s',
      async (start) => {
        const white = start === 'Day'
        const view = (fresh: boolean) => ({
          ...lightReport(
            fresh ? (white ? 'Color' : 'Day') : start,
            !white && fresh ? 2700 : 4000,
            fresh ? 'new' : 'old'
          ),
          lights: [
            { field: 'Rgb', state: value(!white || fresh ? 0xffac44 : 0xff8000), control: rgb },
          ],
        })
        mi.getReadings.mockResolvedValueOnce(view(false)).mockResolvedValue(view(true))
        const first = pending()
        const [send, other] = white ? [mi.setLight, mi.setProperty] : [mi.setProperty, mi.setLight]
        send.mockReturnValueOnce(first.promise)
        const { host, open, button, settle } = await render()
        const panel = await open()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const color = () => host.querySelector<HTMLElement>('dialog [aria-label*="Amber"]')!.click()
        if (white) color()
        else button('2700 K').click()
        await settle()
        await vi.advanceTimersByTimeAsync(300)
        if (white) button('4000 K').click()
        else color()
        first.resolve(matched(white ? 0xffac44 : 2700, ''))
        await vi.advanceTimersByTimeAsync(5000)
        await settle()
        expect(send).toHaveBeenCalledTimes(1)
        expect(other).not.toHaveBeenCalled()
        expect(panel.textContent).toMatch(/not sent|Already stored/)
      }
    )

    it.each(['yeelink.light.color3', 'yeelink.light.color4'])(
      'keeps cloud keys and explains an equal paired warmth for %s',
      async (model) => {
        mi.getReadings.mockResolvedValue({
          ...lightReport('Color', 4000, 'first'),
          lights: snapshot.lights,
        })
        const { open, button, settle, fixture } = await render({ ...bulb, model })
        const panel = await open()
        expect(
          fixture.componentInstance
            .controls()
            ?.view()
            ?.shortcuts.map((f) => f.key)
        ).toContain('Temperature')
        button('4000 K').click()
        await settle()
        expect(panel.textContent).toContain('Already reported')
        expect(mi.setProperty).not.toHaveBeenCalled()
      }
    )

    it.each(['Color', 'Day'])(
      'explains a stored cloud warmth only in color mode (%s)',
      async (mode) => {
        mi.getReadings.mockResolvedValue({
          ...lightReport(mode, 4000, 'first'),
          lights: snapshot.lights,
        })
        mi.setProperty.mockResolvedValue({ kind: 'Rejected' })
        const { open, button, settle } = await render()
        const panel = await open()
        button('4000 K').click()
        await settle()
        expect(mi.setProperty).not.toHaveBeenCalled()
        expect(mi.setLight).not.toHaveBeenCalled()
        expect(panel.textContent?.includes('Choose another temperature')).toBe(mode === 'Color')
        button('5000 K').click()
        expect(mi.setProperty).toHaveBeenCalledExactlyOnceWith(bulb, 2, 3, 'first', 5000)
      }
    )

    it.each([
      ['Active', 'Day', 5000, true],
      ['Active', 'Day', 20, true],
      ['Standby', 'Day', 5000, true],
      ['Standby', 'Day', 20, true],
      ['Active', 'Night', 5000, false],
      ['Active', 'sibling', 5000, false],
      ['Active', 'other route', 5000, false],
      ['Active', 'no proof', 5000, false],
      ['Active', 'off', 5000, false],
      ['Active', 'two modes', 5000, false],
      ['Active', 'wrong service', 5000, false],
      ['Active', 'no grant', 5000, false],
      ['Active', 'from night', 5000, true],
    ] as const)(
      'checks the mode after warmth on %s, %s, next %i',
      async (local, mode, next, allowed) => {
        const device = {
          ...bulb,
          model: 'example.light.wifi',
          localControl: true,
          lanControl: false,
        }
        const before = {
          ...lightReport(mode === 'from night' ? 'Night' : 'Color', 4000, 'old'),
          local,
        }
        const after = {
          ...lightReport(
            mode === 'Night' ? mode : 'Day',
            mode === 'no proof' ? 4000 : 2700,
            'fresh'
          ),
          local: mode === 'other route' ? 'Standby' : local,
        }
        for (const view of [before, after]) {
          const rows = view.services[0].properties
          if (mode === 'two modes') rows.push({ ...rows[3], piid: 6, state: value(3, 'Night') })
          if (mode === 'wrong service')
            view.services.push({ siid: 3, label: 'Other', properties: [rows.pop()!] })
        }
        if (mode === 'no grant') Reflect.deleteProperty(after.services[0].properties[2], 'control')
        if (mode === 'sibling') after.services[0].properties[1].state = value(33)
        if (mode === 'off') after.services[0].properties[0].state = value(false)
        mi.getReadings.mockResolvedValueOnce(before).mockResolvedValue(after)
        const first = pending()
        mi.setProperty.mockReturnValueOnce(first.promise).mockResolvedValue({ kind: 'Rejected' })
        const { open, button, settle, host } = await render(device)
        const panel = await open()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        button('2700 K').click()
        await settle()
        await vi.advanceTimersByTimeAsync(100)
        if (next === 20)
          drag(panel.querySelector<HTMLInputElement>('input[aria-label^="Brightness"]')!, 20)
        else button('5000 K').click()
        await settle()
        first.resolve(local === 'Active' ? { ...matched(2700, ''), view: after } : differs(4000))
        await settle()
        await vi.advanceTimersByTimeAsync(5000)
        await settle()
        const expected = [[device, 2, 3, 'old', 2700]]
        if (allowed)
          expected.push([
            device,
            2,
            next === 20 ? 2 : 3,
            next === 20 ? 'level-fresh' : 'fresh',
            next,
          ])
        else expect(host.textContent).toContain('not sent')
        expect(mi.setProperty.mock.calls).toEqual(expected)
      }
    )

    it('holds a color until the light also reports that it shows one', async () => {
      const mode = (choice: string, rgb: number) => {
        const data = structuredClone(snapshot)
        data.services[0].properties.push(
          warmth as never,
          {
            ...warmth,
            piid: 5,
            hint: 'Mode',
            label: 'Mode',
            control: undefined,
            state: value(choice === 'Day' ? 2 : 1, choice),
          } as never
        )
        data.lights[0].state = value(rgb)
        return data
      }
      mi.getReadings
        .mockResolvedValueOnce(mode('Day', 16744448))
        .mockResolvedValueOnce(mode('Day', 0xffac44))
        .mockResolvedValueOnce(mode('Color', 0xffac44))
      mi.setLight.mockResolvedValueOnce(matched(0xffac44))
      const { host, find, settle } = await render()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const chosen = () => host.querySelector('article .swatch.chosen')?.getAttribute('title')
      expect(chosen()).toBeUndefined()
      find('article [aria-label^="Amber"]').click()
      for (const delay of [0, confirmations[1]]) {
        await settle()
        expect(chosen()).toBe('Amber')
        await vi.advanceTimersByTimeAsync(delay)
      }
      await settle()
      expect(chosen()).toBe('Amber')
      expect(mi.getReadings).toHaveBeenCalledTimes(3)
      expect(host.querySelector('article app-device-readings > [role=status]')).toBeNull()
    })

    it('names the switch plainly and does not confirm a matching power change', async () => {
      mi.getReadings.mockImplementation(async () => {
        const data = structuredClone(snapshot)
        data.services[0].properties[0].state = value(false)
        return data
      })
      mi.setProperty.mockResolvedValueOnce({ kind: 'Rejected' })
      const { host, find, settle } = await render()
      find('article [role=switch]').click()
      await settle()
      expect(host.textContent).toContain('Power · Request rejected.')
      expect(host.textContent).not.toContain('Switch Status')
    })

    it('keeps the color row and order while the light is off, without a control or hex', async () => {
      const off = structuredClone(snapshot)
      off.services[0].properties[0].state = value(false)
      off.lights = [{ field: 'Rgb', state: value(16744448) }] as typeof off.lights
      mi.getReadings.mockResolvedValueOnce(off)
      const { host, find, settle } = await render()
      const tiles = () =>
        Array.from(host.querySelectorAll('article .shortcut-tiles > *')).map(
          (tile) => tile.querySelector('[aria-label]')?.getAttribute('aria-label') ?? ''
        )
      const article = host.querySelector('article')!
      expect(tiles()).toEqual(['Color · Off', 'Brightness · Off'])
      expect(article.querySelector('input[type=color],button.swatch')).toBeNull()
      expect(article.textContent).not.toMatch(/#|FF7F00/i)
      find('article [role=switch]').click()
      await settle()
      expect(tiles().map((label) => label.split(' · ')[0])).toEqual(['Color', 'Brightness'])
      expect(article.querySelector('input[type=color]')).not.toBeNull()
    })

    it('shows the white light mode in place of a vendor label and keeps raw values in details', async () => {
      const day = structuredClone(snapshot)
      day.services[0].properties.push({
        piid: 5,
        hint: 'Mode',
        label: 'Mode',
        state: value(2, 'Day'),
      } as (typeof day.services)[0]['properties'][0])
      day.services[0].properties.push(warmth)
      mi.getReadings.mockResolvedValue(day)
      const { host, open, button, settle } = await render()
      const article = host.querySelector('article')!
      expect(article.textContent).not.toMatch(/Mode|Day/)
      expect(article.querySelector('.swatch.chosen,[aria-pressed=true]')).toBeNull()
      expect(article.querySelector<HTMLElement>('.swatch.wheel i')!.style.backgroundColor).toBe('')
      const panel = await open()
      expect(panel.textContent).toMatch(/Mode\s*White/)
      button('Device info').click()
      await settle()
      expect(panel.textContent).toContain('Day (code 2)')
    })

    it('keeps Night, and Day on any other model or layout, exactly as reported', async () => {
      const cases: [string, string, boolean][] = [
        [bulb.model, 'Night', true],
        ['yeelink.light.other', 'Day', true],
        // Without its own color and warmth controls, Day explains itself to nobody.
        [bulb.model, 'Day', false],
      ]
      for (const [model, choice, warm] of cases) {
        const data = structuredClone(snapshot)
        data.services[0].properties.push({
          ...brightness,
          piid: 5,
          hint: 'Mode',
          label: 'Mode',
          control: undefined,
          state: value(2, choice),
        } as never)
        if (warm) data.services[0].properties.push(warmth)
        mi.getReadings.mockResolvedValue(data)
        const { host, fixture } = await render({ ...bulb, model, did: model + choice })
        expect(host.querySelector('article')!.textContent).toContain(choice)
        expect(host.querySelector('article')!.textContent).not.toContain('White')
        fixture.destroy()
      }
    })

    it.each([true, false])('paints both tracks with pending power %s', async (on) => {
      const report = (power: boolean) => ({
        ...available,
        services: [],
        lights: [
          { field: 'Power', state: value(power), control: toggle },
          { field: 'Brightness', state: value(67), control: power ? range : undefined },
          {
            field: 'Temperature',
            state: value(4100),
            control: power
              ? { ticket: 'ct', domain: { kind: 'Range', min: 1700, max: 6500, step: 1 } }
              : undefined,
          },
        ],
      })
      mi.getReadings.mockResolvedValueOnce(report(!on)).mockResolvedValue(report(on))
      const write = pending()
      mi.setLight.mockReturnValueOnce(write.promise)
      const { host, open, settle } = await render()
      const panel = await open()
      const check = (enabled: boolean) => {
        for (const surface of [host.querySelector('article')!, panel]) {
          const tracks = [...surface.querySelectorAll<HTMLElement>('.level-track')]
          expect(tracks.map((tile) => tile.lastElementChild!.textContent)).toEqual(
            enabled ? ['67%', '4100 K'] : ['Off', 'Off']
          )
          expect(tracks.map((tile) => tile.style.getPropertyValue('--level'))).toEqual(
            enabled ? [String(2 / 3), '0.5'] : ['0', '0']
          )
        }
      }
      check(!on)
      panel.querySelector<HTMLButtonElement>('[role=switch]')!.click()
      await settle()
      check(on)
      expect(host.querySelector('input[type=range]')).toBeNull()
      write.resolve(matched(on))
      await expect.poll(() => mi.getReadings.mock.calls.length).toBe(2)
      await settle()
      check(on)
      expect(host.querySelectorAll('input[type=range]')).toHaveLength(on ? 4 : 0)
    })

    it('keeps every tile in place while the light switches on, and names the change', async () => {
      const off = structuredClone(snapshot)
      off.services[0].properties[0].state = value(false)
      off.lights = [{ field: 'Rgb', state: value(16744448) }] as typeof off.lights
      mi.getReadings.mockResolvedValueOnce(off)
      const write = pending()
      mi.setProperty.mockReturnValueOnce(write.promise)
      const { host, find, settle } = await render()
      const article = host.querySelector('article')!
      const tiles = () => [...article.querySelectorAll('.shortcut-tiles > *')]
      const before = tiles()
      const kinds = () => tiles().map((t) => [t.className, !!t.querySelector('.color-row')])
      const layout = kinds()
      find('article [role=switch]').click()
      await settle()
      expect(find('article [role=switch]').getAttribute('aria-checked')).toBe('true')
      expect(tiles()).toEqual(before)
      expect(kinds()).toEqual(layout)
      const labels = tiles().map((t) => t.querySelector('[aria-label]')!.getAttribute('aria-label'))
      expect(labels).toEqual(['Color · Turning on', 'Brightness · Turning on'])
      // No control exists until the light itself reports on.
      expect(article.querySelector('input')).toBeNull()
      write.resolve(matched(true))
      await expect.poll(() => article.querySelectorAll('input').length).toBe(2)
      expect(tiles()).toEqual(before)
      expect(kinds()).toEqual(layout)
    })

    it('offers no control, shortcut or renewal for a read-only device', async () => {
      const data = structuredClone(snapshot)
      data.services[0].properties = data.services[0].properties.map((p) => ({
        ...p,
        control: undefined,
      })) as (typeof data.services)[0]['properties']
      data.lights = []
      mi.getReadings.mockResolvedValue(data)
      const { host, advance } = await clockCard()
      const article = host.querySelector('article')!
      expect(article.querySelector('input,[role=switch],.shortcut-tiles')).toBeNull()
      await advance(20 * 60_000)
      expect(mi.getReadings).toHaveBeenCalledTimes(1)
      expect(article.textContent).toContain('out of date')
    })

    it('opens the layout editor only on a real report', async () => {
      const { host, fixture, find, open, button, settle, show } = await render()
      const read = pending()
      mi.getReadings.mockReturnValueOnce(read.promise)
      mi.getDevice.mockResolvedValueOnce({ ...bulb })
      find('article [aria-label="Refresh device"]').click()
      await settle()
      await settle()
      show()
      await open()
      expect(button('Edit card').getAttribute('aria-disabled')).toBe('true')
      button('Edit card').click()
      await settle()
      expect(host.querySelector('app-shortcut-order')).toBeNull()
      read.resolve(structuredClone(snapshot))
      await expect.poll(() => fixture.componentInstance.controls()!.reported()).not.toBeNull()
      await settle()
      button('Edit card').click()
      await settle()
      expect(host.querySelector('app-shortcut-order')).not.toBeNull()
    })

    it('reads again in place after the cache was cleared, and later if off screen', async () => {
      const { host, fixture, settle, show } = await render()
      const card = fixture.componentInstance.controls()!
      const slider = () => host.querySelector<HTMLInputElement>('article input[type=range]')!
      const before = slider()
      const read = pending()
      mi.getReadings.mockReturnValueOnce(read.promise)
      card.reload()
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      expect(slider()).toBe(before)
      // The old ticket no longer works, so it must not be sent.
      drag(slider(), 30)
      await settle()
      expect(mi.setProperty).not.toHaveBeenCalled()
      expect(slider().value).toBe('64')
      read.resolve(reading(70))
      await expect.poll(() => slider().value).toBe('70')

      show(false)
      card.reload()
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      show()
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(3)
    })

    it('keeps the last controls inert while a replacement card reads, with no grant', async () => {
      const { host, find, settle, show } = await render()
      const read = pending()
      mi.getReadings.mockReturnValueOnce(read.promise)
      mi.getDevice.mockResolvedValueOnce({ ...bulb })
      find('article [aria-label="Refresh device"]').click()
      await settle()
      await settle()
      show()
      await settle()
      expect(mi.getReadings).toHaveBeenCalledTimes(2)
      const slider = host.querySelector<HTMLInputElement>('article input[type=range]')!
      expect(host.querySelector('article app-device-readings > p[role=status]')).toBeNull()
      expect(slider.getAttribute('aria-disabled')).toBe('true')
      press(slider)
      slider.value = '30'
      slider.dispatchEvent(new Event('input'))
      slider.dispatchEvent(new Event('change'))
      find('article [role=switch]').click()
      await settle()
      expect(mi.setProperty).not.toHaveBeenCalled()
      expect(slider.value).toBe('64')
      read.resolve(reading(70))
      const fresh = () => host.querySelector<HTMLInputElement>('article input[type=range]')!
      await expect.poll(() => fresh().getAttribute('aria-disabled')).toBe('false')
      expect(fresh().value).toBe('70')
    })
  })
})
