import { computed, signal } from '@angular/core'
import { GrantStamp, renewBefore } from '../../card/grant'
import { isGroup, supportsLan } from '../../card/device-view'
import type { ReadQueue } from '../../card/read-queue'
import { writeMessage } from '../../card/write-message'
import type { MiService } from '../../mi.service'
import type { Device, LanControl, WriteResult } from '../../types'

type Status =
  | 'unavailable'
  | 'checking'
  | 'updating'
  | 'unknown'
  | 'on'
  | 'off'
  | 'queued'
  | 'sending'
  | 'confirmed'
  | 'unsent'
  | 'rejected'
  | 'unconfirmed'

class Light {
  status = signal<Status>('checking')
  selected = signal(false)
  description = ''
  grant?: { stamp: GrantStamp; ticket: string }
  cancel?: () => void
  timer?: ReturnType<typeof setTimeout>

  constructor(readonly device: Device) {
    if (!supportsLan(device) || device.isOnline !== true) {
      this.status.set('unavailable')
      this.description = isGroup(device)
        ? 'Set each light instead'
        : !supportsLan(device)
          ? 'Not supported'
          : 'Offline'
    }
  }

  result(outcome: WriteResult) {
    if (outcome.kind === 'Acknowledged') {
      const { check, pending } = outcome
      if (
        pending === false &&
        check.kind === 'Matched' &&
        check.state.kind === 'Value' &&
        check.state.value === true
      ) {
        this.status.set('confirmed')
        this.description = 'Turned on'
        return
      }
      this.status.set('unconfirmed')
      this.description = 'Sent. Not confirmed'
    } else {
      this.status.set(
        outcome.kind === 'Rejected'
          ? 'rejected'
          : outcome.kind === 'Unknown' || outcome.kind === 'Renewed'
            ? 'unconfirmed'
            : 'unsent'
      )
      this.description = this.status() === 'unconfirmed' ? 'Not confirmed' : writeMessage(outcome)
    }
  }
}

// One instance per opening. The list's queue also owns in-flight operations
// from cards or a previously detached dialog, including across a quick reopen.
export class LanSetup {
  readonly lights: Light[]
  readonly supported: boolean
  private closed = false
  private edited = false
  note = signal('')
  run = signal<Light[]>([])
  stopping = signal(false)
  working = computed(() =>
    this.run().some((light) => light.status() === 'queued' || light.status() === 'sending')
  )
  started = computed(() => this.run().filter((light) => light.status() !== 'queued').length)
  confirmed = computed(() => this.run().filter((light) => light.status() === 'confirmed').length)
  uncertain = computed(() => this.run().filter((light) => light.status() === 'unconfirmed').length)
  private byStatus(status: Status) {
    return computed(() => this.lights.filter((light) => light.status() === status))
  }
  checking = this.byStatus('checking')
  off = computed(() =>
    this.lights.filter((light) => light.status() === 'off' || light.status() === 'updating')
  )
  updating = computed(() => this.off().some((light) => light.status() === 'updating'))
  on = this.byStatus('on')
  unknown = this.byStatus('unknown')
  unavailable = this.byStatus('unavailable')
  selected = computed(() => this.off().filter((light) => light.selected()))

  sections = computed(() => [
    { label: 'Not selected', lights: this.run().length ? this.off() : [], status: 'Off' },
    { label: 'Already on', lights: this.on(), status: 'On' },
    { label: 'Not available here', lights: this.unavailable(), open: !this.supported },
  ])

  constructor(
    devices: Device[],
    private mi: MiService,
    private queue: ReadQueue,
    private current: () => boolean
  ) {
    // An inventory can repeat a DID. An ambiguous target must never be sent.
    const ids = new Set<string>()
    const duplicates = new Set<string>()
    for (const device of devices) {
      if (ids.has(device.did)) duplicates.add(device.did)
      ids.add(device.did)
    }
    this.lights = devices.map((device) => {
      const light = new Light(device)
      if (duplicates.has(device.did)) {
        light.status.set('unavailable')
        light.description = 'Duplicate device'
      }
      return light
    })
    this.supported = devices.some(supportsLan)
    for (const light of this.checking()) this.check(light)
  }

  private active() {
    return !this.closed && this.current() && this.mi.auth.session()?.id === this.mi.sessionId
  }

  dispose() {
    this.closed = true
    for (const light of this.lights) {
      clearTimeout(light.timer)
      light.cancel?.()
      light.grant = undefined
    }
  }

  select(lights: Light[], checked: boolean) {
    if (this.run().length) return
    this.edited = true
    this.note.set('')
    for (const light of lights) {
      if (light.status() === 'off') light.selected.set(checked)
    }
  }

  // A timer may have been suspended, or another request may have renewed
  // the session. Never rely on a timer alone to authorize a write.
  refreshStale() {
    if (!this.active() || this.run().length) return
    for (const light of this.lights) {
      if (!light.grant) continue
      const stamp = light.grant.stamp
      if (!stamp.current() || (light.status() !== 'on' && stamp.remaining() <= renewBefore))
        this.check(light)
    }
  }

  private check(light: Light) {
    const selected = light.selected()
    clearTimeout(light.timer)
    light.grant = undefined
    // Keep previously selected rows visible but locked during renewal.
    // Never drop and re-add a light to the count while its check is pending.
    light.status.set(selected ? 'updating' : 'checking')
    light.cancel = this.queue.enqueue(light.device.did, async () => {
      light.cancel = undefined
      for (let attempt = 0; attempt < 2 && this.active(); attempt++) {
        const stamp = new GrantStamp(this.mi)
        const reply = await this.mi
          .readLanControl(light.device, true)
          .catch((): LanControl => ({ kind: 'Unavailable' }))
        if (!this.active()) return
        if (reply.kind === 'Busy' && !attempt && !this.run().length) {
          await new Promise((resolve) => setTimeout(resolve, 300))
          if (this.run().length) break
          continue
        }
        if (reply.kind === 'Renewed' || !stamp.current()) {
          this.refreshStale()
          continue
        }
        this.queue.rememberLan(light.device, reply)
        if (
          reply.kind !== 'Available' ||
          typeof reply.ticket !== 'string' ||
          !reply.ticket ||
          typeof reply.enabled !== 'boolean' ||
          stamp.remaining() <= renewBefore
        )
          break
        light.grant = { stamp, ticket: reply.ticket }
        light.status.set(reply.enabled ? 'on' : 'off')
        light.selected.set(!reply.enabled && (!this.edited || selected))
        if (selected && reply.enabled)
          this.note.set(light.device.name + ' is already on and left your selection.')
        if (reply.enabled) return
        light.timer = setTimeout(() => {
          if (this.active() && !this.run().length) this.check(light)
        }, stamp.remaining() - renewBefore)
        return
      }
      if (this.active()) {
        light.selected.set(false)
        light.status.set('unknown')
      }
    })
  }

  recheck() {
    if (!this.active() || this.working()) return
    const retry = this.unknown().slice()
    if (this.run().length) {
      for (const light of this.run()) {
        if (light.status() === 'confirmed') light.status.set('on')
        else retry.push(light)
      }
      this.run.set([])
      this.stopping.set(false)
    }
    for (const light of retry) this.check(light)
    this.refreshStale()
  }

  start(selected = this.selected()) {
    // Only the exact set displayed by the button was confirmed. A late
    // read may have changed the selection before Angular paints the count.
    const current = this.selected()
    if (!selected.length || this.updating() || !this.active() || this.run().length) return
    if (selected.length !== current.length || selected.some((light, i) => light !== current[i]))
      return
    this.edited = true
    this.note.set('')
    this.run.set(selected)
    // Don't put a confirmed batch behind an entire inventory of slow checks.
    for (const light of this.checking()) {
      if (light.cancel) {
        light.cancel()
        light.cancel = undefined
        light.status.set('unknown')
      }
    }
    for (const light of selected) {
      light.status.set('queued')
      light.selected.set(false)
      light.cancel = this.queue.enqueue(light.device.did, async () => {
        light.cancel = undefined
        if (!this.active() || light.status() !== 'queued') return
        const grant = light.grant
        light.grant = undefined
        if (!grant || grant.stamp.remaining() <= 0) {
          light.result({ kind: 'Stale' })
          return
        }
        light.status.set('sending')
        const result = await this.mi
          .setLight(light.device, 'Lan', grant.ticket, true)
          .catch((): WriteResult => ({ kind: 'Unknown' }))
        if (this.active()) light.result(result)
      })
    }
  }

  stop() {
    if (!this.working() || this.stopping()) return
    this.stopping.set(true)
    for (const light of this.run()) {
      if (light.status() !== 'queued') continue
      light.cancel?.()
      light.grant = undefined
      light.status.set('unsent')
      light.description = 'Stopped. Nothing sent'
    }
  }
}
