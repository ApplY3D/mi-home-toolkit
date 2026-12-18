import { computed, signal } from '@angular/core'
import type {
  ActionRequest,
  ActionResult,
  Device,
  LanControl,
  LightReading,
  Reading,
  ReadingService,
  Readings,
  WriteResult,
} from '../types'
import type { MiService } from '../mi.service'
import { ReadQueue } from './read-queue'
import { writeMessage } from './write-message'
import { isGroup, present, resolveLayout, supportsLan, type Layout } from './device-view'
import { GrantStamp, renewBefore } from './grant'

export class DeviceControls {
  readings = signal<Readings | null | undefined>(undefined)
  lan = signal<LanControl | null>(null)
  refreshingDevice = signal(false)
  private operating = signal(false)
  working = computed(() => this.refreshingDevice() || this.operating())
  changingLan = signal(false)
  busy = computed(() => this.working() || this.manual())
  message = signal('')
  stale = signal(false)
  view = computed(() => {
    const data = this.readings()
    return data?.kind === 'Available' ? present(this.device, data) : null
  })
  get group() {
    return isGroup(this.device)
  }
  get hasLan() {
    return supportsLan(this.device)
  }
  onCard = computed(() => {
    const view = this.view()
    return view ? resolveLayout(this.order() ?? view.defaults, view.shortcuts) : []
  })
  retry = computed(() => {
    const data = this.readings()
    const lan = this.lan()
    return (
      this.stale() ||
      data === null ||
      (data?.kind === 'Available' && data.verifySpec) ||
      ['Busy', 'Renewed', 'SpecUnavailable', 'Stale'].includes(data?.kind ?? '') ||
      (lan && lan.kind !== 'Available')
    )
  })
  private shown = false
  private lanRechecked = false
  private edit?: () => void
  private stamp?: GrantStamp
  private timer?: ReturnType<typeof setTimeout>
  private cancel?: () => void

  constructor(
    readonly device: Device,
    private mi: MiService,
    private queue: ReadQueue,
    readonly order: () => Layout | null,
    private manual: () => boolean,
    private current: () => boolean
  ) {}

  dispose() {
    this.hidden()
  }

  invalidate() {
    this.cancelEdit()
    this.cancel?.()
    clearTimeout(this.timer)
    this.stale.set(false)
    this.readings.set(undefined)
    this.lan.set(null)
    this.message.set('')
    this.stamp = undefined
  }

  // A sibling command can replace the client without replacing the account.
  // In-flight reads check the revision themselves before publishing.
  revisionChanged(revision?: number) {
    if (!this.stamp || this.stamp.revision === revision || !this.current()) return
    this.invalidate()
    this.refresh()
  }

  private remaining() {
    return this.stamp?.remaining() ?? 0
  }

  beginEdit(cancel: () => void) {
    if (this.busy() || !this.inView()) return false
    if (this.remaining() <= 0) {
      this.refresh()
      return false
    }
    if (this.edit !== cancel) this.cancelEdit()
    this.edit = cancel
    return true
  }

  endEdit(cancel: () => void) {
    if (this.edit !== cancel) return
    this.edit = undefined
    // A release without a change may have deferred the scheduled renewal.
    this.schedule()
  }

  cancelEdit() {
    this.edit?.()
  }

  private inView() {
    return this.shown && !document.hidden && this.current()
  }

  visible() {
    this.shown = true
    if (this.remaining() <= 0) this.refresh()
    else this.schedule()
  }

  hidden() {
    this.shown = false
    this.cancel?.()
    clearTimeout(this.timer)
    this.cancelEdit()
  }

  // Only successful, actionable views need a replacement before the grants expire.
  // While a gesture is in progress, leave its exact snapshot intact until expiry.
  private schedule() {
    clearTimeout(this.timer)
    if (!this.inView() || this.busy()) return
    const view = this.view()
    const lan = this.lan()
    const hasLan = lan?.kind === 'Available' && !!lan.ticket
    const recheckLan = lan?.kind === 'Busy' && !this.lanRechecked
    // Either channel can stay usable while the other is read-only or unavailable.
    const hasControls = view?.power?.row.control || view?.shortcuts.length || view?.actions.length
    if (!hasControls && !recheckLan && (!hasLan || (this.retry() && !view?.snapshot.verifySpec)))
      return
    const remaining = this.remaining()
    if (remaining <= 0) {
      this.cancelEdit()
      this.stale.set(true)
      return
    }
    this.timer = setTimeout(
      () => {
        if (!this.inView()) return
        if (this.edit && this.remaining() > 0) this.schedule()
        else this.refresh('renew')
      },
      this.edit ? remaining : Math.max(0, remaining - renewBefore)
    )
  }

  refresh(mode: 'auto' | 'manual' | 'renew' = 'auto') {
    const manual = mode === 'manual'
    const background = mode === 'renew'
    if (this.busy() || !this.device.isOnline || !this.inView()) return
    this.cancel?.()
    this.cancelEdit()
    clearTimeout(this.timer)
    const previous = this.readings()
    const force =
      manual &&
      (previous?.kind === 'NoSpec' ||
        previous?.kind === 'Stale' ||
        previous?.kind === 'SpecUnavailable' ||
        (previous?.kind === 'Available' && previous.verifySpec))
    if (manual) this.message.set('')
    // Keep fresh controls interactive while a pre-expiry read waits for a slot.
    if (!background) this.operating.set(true)
    const cancel = this.queue.enqueue(this.device.did, async () => {
      this.cancel = undefined
      if (!this.inView()) {
        if (!background) this.operating.set(false)
        return
      }
      if (background && this.busy()) return
      if (this.edit && this.remaining() > 0) return this.schedule()
      this.cancelEdit()
      this.operating.set(true)
      this.stale.set(false)
      this.stamp = undefined
      try {
        await this.read(force, background)
      } finally {
        this.operating.set(false)
        this.schedule()
      }
    })
    if (cancel) {
      this.cancel = () => {
        cancel()
        this.cancel = undefined
        if (!background) this.operating.set(false)
      }
    }
  }

  // Never combine grants from opposite sides of a renewal. Reacquire the
  // pair at most once. No operation is retried.
  private async read(force: boolean, background: boolean) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const stamp = new GrantStamp(this.mi)
      const result = await this.mi
        .getReadings(this.device, attempt === 0 && force)
        .catch(() => null)
      if (!this.inView()) return
      if (result?.kind === 'Renewed' || !stamp.current()) continue
      const offline =
        result?.kind === 'Offline' ||
        (result?.kind === 'Available' &&
          result.services.some((service) =>
            service.properties.some((row) => row.state.kind === 'Offline')
          ))
      // Renew active controls without repeatedly polling a failed LAN check.
      // A busy check gets one automatic recheck. Others wait for Retry status.
      const previous = this.lan()
      const recheck = background && previous?.kind === 'Busy' && !this.lanRechecked
      const reuse = background && !offline && previous?.kind !== 'Available' && !recheck
      let lan: LanControl | null = reuse ? previous : null
      if (this.hasLan && !offline && !lan) {
        lan = await this.mi
          .readLanControl(this.device)
          .catch((): LanControl => ({ kind: 'Unavailable' }))
        if (!this.inView()) return
        if (lan.kind === 'Renewed' || !stamp.current()) continue
      }
      this.stamp = stamp
      if (!reuse) this.lanRechecked = recheck
      this.readings.set(offline ? { kind: 'Offline' } : result)
      this.lan.set(lan)
      return
    }
    this.readings.set({ kind: 'Renewed' })
    this.lan.set(null)
  }

  private send(label: string, operation: () => Promise<WriteResult | ActionResult>, lan = false) {
    if (this.group || !this.inView() || this.busy() || !this.device.isOnline) return
    if (this.remaining() <= 0) {
      this.message.set('Updating settings. Choose again when ready.')
      this.refresh()
      return
    }
    const started = this.queue.run(this.device.did, async () => {
      this.cancel?.()
      this.cancelEdit()
      clearTimeout(this.timer)
      this.operating.set(true)
      this.changingLan.set(lan)
      this.message.set(label + ' · Sending…')
      const result = await operation().catch((): WriteResult => ({ kind: 'Unknown' }))
      if (!this.current()) return
      this.changingLan.set(false)
      this.message.set(label + ' · ' + writeMessage(result))
      this.operating.set(false)
      if (lan && 'check' in result && !result.pending) {
        const { check } = result
        if (
          this.remaining() > 0 &&
          check.kind === 'Matched' &&
          check.ticket &&
          check.state.kind === 'Value' &&
          typeof check.state.value === 'boolean'
        ) {
          // LAN alone receives a complete, independently rotated view.
          this.lan.set({ kind: 'Available', ticket: check.ticket, enabled: check.state.value })
          this.schedule()
          return
        }
      }
      // Retire the consumed view even if a queued read is later cancelled
      // when the card scrolls out of view. Never repeat a send.
      this.stamp = undefined
      this.refresh()
    })
    if (!started) this.message.set(writeMessage({ kind: 'Busy' }))
  }

  setLan(lan: LanControl) {
    if (
      this.lan() !== lan ||
      lan.kind !== 'Available' ||
      !lan.ticket ||
      !this.hasLan ||
      typeof lan.enabled !== 'boolean'
    )
      return
    this.send(
      'LAN control',
      () => this.mi.setLight(this.device, 'Lan', lan.ticket, !lan.enabled),
      true
    )
  }

  write(row: Reading | LightReading, value: number | boolean) {
    const { control, state } = row
    const snapshot = this.readings()
    if (
      snapshot?.kind !== 'Available' ||
      !control?.ticket ||
      state.kind !== 'Value' ||
      state.value === value
    )
      return
    if ('field' in row) {
      if (!snapshot.lights?.includes(row)) return
      this.send('Light', () => this.mi.setLight(this.device, row.field, control.ticket, value))
    } else {
      const service = snapshot.services.find((s) => s.properties.includes(row))
      if (!service) return
      this.send(row.label, () =>
        this.mi.setProperty(this.device, service.siid, row.piid, control.ticket, value)
      )
    }
  }

  invoke(service: ReadingService, request: ActionRequest) {
    const snapshot = this.readings()
    if (
      snapshot?.kind !== 'Available' ||
      !snapshot.services.includes(service) ||
      !service.actions?.includes(request.action) ||
      !request.action.ticket
    )
      return
    this.send(request.action.label, () => this.mi.invokeAction(this.device, service.siid, request))
  }
}
