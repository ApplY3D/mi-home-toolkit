import { computed, signal } from '@angular/core'
import type {
  ActionRequest,
  ActionResult,
  Control,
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
import {
  type Field,
  format,
  granted,
  isGroup,
  type Layout,
  present,
  resolveLayout,
  shortcutLabel,
  supportsLan,
} from './device-view'
import { GrantStamp, renewBefore } from './grant'

type Snapshot = Extract<Readings, { kind: 'Available' }>
type Row = Reading | LightReading
type Value = number | boolean
type Grant = { ticket: string; value: unknown }

// The last deliberate value for one field. It stays on screen until a report
// shows it, or until it can no longer be confirmed or sent.
type Choice = {
  key: string
  label: string
  value: Value
  // The last value sent for this field that no report has shown yet.
  sent?: Value
  // Made at the gesture. An old or foreign choice is never sent.
  stamp: GrantStamp
}

// Cloud reads can trail an acknowledged write by seconds. Confirm with at
// most this many reads, waiting before each one. Never resend.
export const confirmations = [1500, 3000]
// An accepted choice is shown for at most this long without a report.
export const confirmWithin = 12_000
// A choice that waits longer than this for its turn is not sent.
export const sendWithin = 15_000
const slow = 3000

// A light shows one of these at a time, so the last choice replaces the others.
const modes = new Set<Field['hint']>(['Rgb', 'Temperature', 'Mode'])

function rows(snapshot: Snapshot) {
  return [
    ...(snapshot.lights ?? []).map((row): [string, Row] => [row.field, row]),
    ...snapshot.services.flatMap((s) =>
      s.properties.map((row): [string, Row] => [s.siid + '-' + row.piid, row])
    ),
  ]
}

// Paint the chosen values over the report. Grants still follow the report.
function showing(data: Snapshot, choices: ReadonlyMap<string, Choice>) {
  const reported = new Map(choices.size ? rows(data) : [])
  const painted = new Map<Row, Row>()
  for (const { key, value } of choices.values()) {
    const row = reported.get(key)
    if (row?.state.kind !== 'Value') continue
    const domain: Control['domain'] | undefined = row.control?.domain
    const option = domain?.kind === 'Choice' && domain.options.find((o) => o.value === value)
    painted.set(row, {
      ...row,
      state: { kind: 'Value', value, choice: option ? option.label : null },
    })
  }
  return painted
}

export class DeviceControls {
  readings = signal<Readings | null | undefined>(undefined)
  lan = signal<LanControl | null>(null)
  refreshingDevice = signal(false)
  private operating = signal(false)
  // Reads for a choice or a renewal leave the property controls usable.
  private exclusive = signal(false)
  working = computed(() => this.refreshingDevice() || this.operating())
  changingLan = signal(false)
  checkingLan = signal(false)
  choices = signal<ReadonlyMap<string, Choice>>(new Map())
  pending = computed(() => this.choices().size > 0)
  busy = computed(() => this.working() || this.manual() || this.pending())
  // Property controls accept the next choice while an earlier one settles. A
  // replacement card shows the last view without grants until its own read.
  locked = computed(
    () =>
      this.group ||
      !this.device.isOnline ||
      this.manual() ||
      this.refreshingDevice() ||
      this.exclusive() ||
      this.readings()?.kind !== 'Available'
  )
  // Raw commands have their own per-device exclusion in the dialog. Never
  // offer one beside a read, a send or an unconfirmed choice.
  rawBlocked = computed(() => this.working() || this.checkingLan() || this.pending())
  message = signal('')
  stale = signal(false)
  view = computed(() => {
    const read = this.readings()
    const data = read === undefined && this.device.isOnline ? this.recall() : read
    return data?.kind === 'Available'
      ? present(this.device, data, showing(data, this.choices()))
      : null
  })
  // Device info, diagnostics and renewal use only what the device reported.
  reported = computed(() => {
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
  private edit?: () => void
  // The tickets that can still be used, with the value the backend compares.
  private grants = new Map<string, Grant>()
  private stamp?: GrantStamp
  private lanStamp?: GrantStamp
  private lanWanted = true
  private lanRechecked = false
  private renewals = 0
  // The client revision of the last published view, kept while a read runs.
  private revision?: number
  // Hiding the card or replacing its authority advances the generation. An
  // older reply can then never publish, even if the card is shown again.
  private generation = 0
  // A confirmation was cut short. The next visible moment reads again.
  private unread = false
  // A finished read waits here for the end of a gesture.
  private held?: () => void
  private waits: number[] = []
  private timer?: ReturnType<typeof setTimeout>
  private limit?: ReturnType<typeof setTimeout>
  private cancel?: () => void
  private cancelLan?: () => void

  constructor(
    readonly device: Device,
    private mi: MiService,
    private queue: ReadQueue,
    readonly order: () => Layout | null,
    private manual: () => boolean,
    private current: () => boolean
  ) {}

  // The account, server and client revision a placeholder belongs to.
  private scope() {
    const session = this.mi.auth.session()
    return JSON.stringify([this.mi.sessionId, session?.revision, session?.country])
  }

  private recall() {
    return this.queue.recall(this.device, this.scope())
  }

  dispose() {
    this.hidden()
  }

  private retire() {
    this.stamp = undefined
    this.grants.clear()
  }

  private stop() {
    this.generation++
    if (this.pending()) this.choices.set(new Map())
    this.dropEdit()
    this.cancel?.()
    this.cancelLan?.()
    clearTimeout(this.timer)
    clearTimeout(this.limit)
  }

  invalidate() {
    this.stop()
    this.stale.set(false)
    this.queue.forget(this.device.did)
    this.readings.set(undefined)
    this.lan.set(null)
    this.message.set('')
    this.retire()
    this.lanStamp = undefined
  }

  // The data behind these grants is gone, e.g. after clearing the cache. Keep
  // the view in place until the next read replaces it.
  reload() {
    this.retire()
    this.unread = true
    this.resume()
  }

  // A sibling command can replace the client without replacing the account.
  // In-flight reads check the revision themselves before publishing.
  revisionChanged(revision?: number) {
    if (this.revision === undefined || this.revision === revision || !this.current()) return
    this.revision = undefined
    this.invalidate()
    this.refresh()
  }

  private remaining() {
    return this.stamp?.remaining() ?? 0
  }

  beginEdit(cancel: () => void) {
    if (this.locked() || !this.inView()) return false
    if (!this.busy() && this.remaining() <= 0) {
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
    const held = this.held
    this.held = undefined
    held?.()
    // A release without a change may have deferred the scheduled renewal.
    this.advance()
  }

  cancelEdit() {
    this.edit?.()
  }

  // Detach first. Ending the gesture must not start other work here.
  private dropEdit() {
    const edit = this.edit
    this.edit = undefined
    this.held = undefined
    edit?.()
  }

  private inView() {
    return this.shown && !document.hidden && this.current()
  }

  visible() {
    this.shown = true
    if (!this.pending() && (this.unread || this.remaining() <= 0)) this.refresh()
    else this.advance()
  }

  // An unconfirmed choice ends quietly here, an unsent one is named. The next
  // visible moment reads again, even if a confirmation already renewed grants.
  hidden() {
    if (this.pending() || this.operating() || this.held) this.unread = true
    const unsent = [...this.choices().values()].filter((c) => c.value !== c.sent)
    if (unsent.length) this.message.set(this.unsent(unsent))
    this.shown = false
    this.stop()
  }

  private unsent(choices: Choice[]) {
    return choices.map((c) => c.label).join(', ') + ' · Last change not sent. Choose again.'
  }

  // Only successful, actionable views need a replacement before the grants expire.
  // While a gesture is in progress, leave its exact snapshot intact until expiry.
  private schedule() {
    clearTimeout(this.timer)
    if (!this.inView() || this.busy() || this.held) return
    if (this.unread) return this.refresh()
    const view = this.reported()
    // Either channel can stay usable while the other is read-only or unavailable.
    // Count real grants only, never a sleeping or decorative row.
    const hasControls =
      view?.power?.reported.control || view?.shortcuts.some(granted) || view?.actions.length
    const remaining = this.remaining()
    if (hasControls && remaining <= 0) {
      this.dropEdit()
      this.stale.set(true)
      return
    }
    this.checkLan()
    const waits = []
    if (hasControls) waits.push(this.edit ? remaining : remaining - renewBefore)
    const lan = this.lan()
    if (
      !this.checkingLan() &&
      !this.edit &&
      (lan?.kind === 'Available' || (lan?.kind === 'Busy' && !this.lanRechecked))
    )
      waits.push((this.lanStamp?.remaining() ?? 0) - renewBefore)
    if (!waits.length) return
    this.timer = setTimeout(
      () => {
        if (!this.inView()) return
        if (!hasControls || this.remaining() > (this.edit ? 0 : renewBefore)) this.schedule()
        else this.refresh('renew')
      },
      Math.max(0, Math.min(...waits))
    )
  }

  refresh(mode: 'auto' | 'manual' | 'renew' | 'confirm' = 'auto') {
    const manual = mode === 'manual'
    const background = mode === 'renew'
    const confirm = mode === 'confirm'
    if (confirm !== this.pending() || this.working() || this.manual()) return
    if (!this.device.isOnline || !this.inView()) return
    this.cancel?.()
    this.cancelLan?.()
    if (!confirm) this.dropEdit()
    clearTimeout(this.timer)
    const previous = this.readings()
    const force =
      manual &&
      (previous?.kind === 'NoSpec' ||
        previous?.kind === 'Stale' ||
        previous?.kind === 'SpecUnavailable' ||
        (previous?.kind === 'Available' && previous.verifySpec))
    if (manual) this.message.set('')
    // Failed LAN checks wait for Retry status. Nothing polls them.
    if (manual || (mode === 'auto' && this.lan()?.kind !== 'Available')) this.lanWanted = true
    // Keep fresh controls interactive while a pre-expiry read waits for a slot.
    if (!background) this.operating.set(true)
    this.exclusive.set(manual || mode === 'auto')
    const generation = this.generation
    const settle = () => {
      this.cancel = undefined
      if (!background) this.operating.set(false)
      this.exclusive.set(false)
    }
    const cancel = this.queue.enqueue(
      this.device.did,
      async () => {
        this.cancel = undefined
        if (!this.inView() || generation !== this.generation) return settle()
        if (background && (this.busy() || (this.edit && this.remaining() > 0))) return
        if (!confirm) this.dropEdit()
        this.operating.set(true)
        this.stale.set(false)
        this.retire()
        try {
          await this.read(force, generation)
        } finally {
          settle()
          this.operating.set(false)
        }
      },
      {
        priority: confirm || manual ? 'interactive' : background ? 'background' : 'visible',
        dropped: settle,
        after: () => this.advance(),
      }
    )
    if (cancel) {
      this.cancel = () => {
        cancel()
        settle()
      }
    }
  }

  // Reacquire after one renewal. Never mix grants from both sides of it.
  private async read(force: boolean, generation: number) {
    const live = () => this.inView() && generation === this.generation
    for (let attempt = 0; attempt < 2; attempt++) {
      const stamp = new GrantStamp(this.mi)
      const result = await this.mi
        .getReadings(this.device, attempt === 0 && force)
        .catch(() => null)
      if (!live()) return
      if (result?.kind === 'Renewed' || !stamp.current()) continue
      const publish = () => {
        if (live()) this.publish(result, stamp)
      }
      if (!this.edit) return publish()
      // Never replace a field under the pointer or an open picker.
      this.held = publish
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.cancelEdit(), stamp.remaining())
      return
    }
    this.expired()
  }

  private publish(result: Readings | null, stamp: GrantStamp) {
    const offline =
      result?.kind === 'Offline' ||
      (result?.kind === 'Available' &&
        result.services.some((service) =>
          service.properties.some((row) => row.state.kind === 'Offline')
        ))
    const data: Readings | null = offline ? { kind: 'Offline' } : result
    this.stamp = stamp
    this.revision = stamp.revision
    this.unread = false
    this.grants.clear()
    if (data?.kind === 'Available')
      for (const [key, { control, state }] of rows(data))
        if (control?.ticket && state.kind === 'Value')
          this.grants.set(key, { ticket: control.ticket, value: state.value })
    if (offline || this.lanStamp?.revision !== stamp.revision) this.forgetLan()
    this.readings.set(data)
    this.queue.remember(this.device, this.scope(), data)
    this.reconcile()
  }

  private forgetLan() {
    this.lan.set(null)
    this.lanStamp = undefined
    this.lanWanted = true
  }

  // Two renewals: nothing from either side survives.
  private expired() {
    this.retire()
    this.unread = false
    this.queue.forget(this.device.did)
    this.readings.set({ kind: 'Renewed' })
    this.forgetLan()
    this.lanWanted = false
    this.giveUp()
  }

  // The optional LAN setting never delays the property controls. It has its
  // own grant and deadline, and gives way to any other work for this device.
  private checkLan() {
    const lan = this.lan()
    const due = (this.lanStamp?.remaining() ?? 0) <= renewBefore
    const recheck = lan?.kind === 'Busy' && !this.lanRechecked
    if (
      !this.hasLan ||
      this.checkingLan() ||
      this.edit ||
      this.readings() === undefined ||
      this.readings()?.kind === 'Offline' ||
      !(this.lanWanted || ((lan?.kind === 'Available' || recheck) && due))
    )
      return
    const generation = this.generation
    const live = () => this.inView() && generation === this.generation
    this.checkingLan.set(true)
    const settle = () => {
      this.cancelLan = undefined
      this.checkingLan.set(false)
    }
    const cancel = this.queue.enqueue(
      this.device.did,
      async () => {
        this.cancelLan = undefined
        if (!live() || this.busy() || this.edit) return settle()
        const stamp = new GrantStamp(this.mi)
        this.lanStamp = undefined
        const result = await this.mi
          .readLanControl(this.device)
          .catch((): LanControl => ({ kind: 'Unavailable' }))
        settle()
        if (!live()) return
        if (result.kind === 'Renewed' || !stamp.current()) {
          // The property grants belong to the previous client as well.
          this.revision = undefined
          this.forgetLan()
          if (this.renewals++) this.expired()
          else this.retire()
          return
        }
        this.renewals = 0
        this.lanWanted = false
        this.lanRechecked = lan?.kind === 'Busy'
        this.lanStamp = stamp
        this.lan.set(result)
      },
      { priority: 'background', dropped: settle, after: () => this.afterLan() }
    )
    if (cancel) {
      this.cancelLan = () => {
        cancel()
        settle()
      }
    }
  }

  private afterLan() {
    const renewed = !this.stamp && this.readings()?.kind === 'Available'
    if (renewed && !this.pending() && this.inView()) this.refresh()
    else this.advance()
  }

  // Compare every choice with the actual reported rows. Nothing is resent.
  private reconcile() {
    const view = this.reported()
    if (!view) return this.giveUp()
    const fields = new Map(view.sections.flatMap((s) => s.fields).map((f) => [f.key, f]))
    const next = new Map(this.choices())
    const dropped: Choice[] = []
    for (const [key, choice] of next) {
      const field = fields.get(key)
      const state = field?.reported.state
      if (state?.kind !== 'Value') {
        next.delete(key)
        dropped.push(choice)
        continue
      }
      // A stored color can match while the light still reports white light.
      const shown = state.value === choice.sent && !field?.idle
      const sent = shown ? undefined : choice.sent
      if (sent === undefined && state.value === choice.value && !field?.idle) next.delete(key)
      else if (sent === undefined && !this.grants.has(key)) {
        next.delete(key)
        dropped.push({ ...choice, sent })
      } else if (sent !== choice.sent) next.set(key, { ...choice, sent })
    }
    this.choices.set(next)
    if (dropped.length) this.message.set(this.outcome(dropped))
  }

  private outcome(choices: Choice[], timeout = false) {
    const fields = this.reported()?.sections.flatMap((s) => s.fields)
    const unsent = choices.filter((c) => c.sent === undefined)
    const sent = choices.flatMap((choice) => {
      if (choice.sent === undefined) return []
      const field = fields?.find((f) => f.key === choice.key)
      const state = field?.reported.state
      const known = !timeout && field && state?.kind === 'Value'
      // A newer choice that equals the report needed nothing more.
      if (known && state.value === choice.value && !field.idle) return []
      const text = !known
        ? 'Change unconfirmed. Check the device.'
        : field.idle
          ? 'Device reports white light.'
          : 'Device reports ' + format(field.reported) + '.'
      return [
        choice.label +
          ' · ' +
          text +
          (choice.value === choice.sent ? '' : ' Last change not sent. Choose again.'),
      ]
    })
    return [...sent, ...(unsent.length ? [this.unsent(unsent)] : [])].join(' ')
  }

  // Stop showing choices that the device did not confirm in time.
  private giveUp(timeout = false) {
    clearTimeout(this.limit)
    if (!this.pending()) return
    const choices = [...this.choices().values()]
    this.choices.set(new Map())
    this.message.set(this.outcome(choices, timeout))
  }

  // Runs whenever this device is free or a choice was made. Send the next
  // choice, read for fresh grants, or wait for a lagging report.
  private advance(): void {
    if (!this.pending()) return this.schedule()
    if (this.operating() || this.held || !this.inView()) return
    const choices = new Map(this.choices())
    const late = [...choices.values()].filter(
      (c) => c.value !== c.sent && c.stamp.age() > sendWithin
    )
    if (late.length) {
      for (const choice of late) this.withdraw(choices, choice)
      this.choices.set(choices)
      this.message.set(this.unsent(late))
      return this.advance()
    }
    const unsent = [...choices.values()].filter((c) => c.value !== c.sent)
    const granted = this.remaining() > 0 ? this.grants : new Map<string, Grant>()
    for (const choice of unsent) {
      const grant = granted.get(choice.key)
      if (grant && grant.value !== choice.value) return this.dispatch(choice, grant)
    }
    if (unsent.some((c) => !granted.has(c.key))) return this.refresh('confirm')
    const wait = this.waits.shift()
    if (wait === undefined) {
      this.giveUp()
      return this.schedule()
    }
    if (!wait) return this.refresh('confirm')
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.refresh('confirm'), wait)
  }

  // Keep confirming a value that was already sent.
  private withdraw(choices: Map<string, Choice>, choice: Choice) {
    if (choice.sent === undefined) choices.delete(choice.key)
    else choices.set(choice.key, { ...choice, value: choice.sent })
  }

  // The only place that sends a property choice. Pick one route before any
  // send. `wanted` turns false once a newer choice or a hidden card replaces
  // this one. Return null only if nothing was sent for that reason.
  private async transmit(
    key: string,
    ticket: string,
    value: Value,
    _wanted: () => boolean
  ): Promise<WriteResult | null> {
    const [siid, piid] = key.split('-').map(Number)
    return piid === undefined
      ? this.mi.setLight(this.device, key as LightReading['field'], ticket, value)
      : this.mi.setProperty(this.device, siid, piid, ticket, value)
  }

  private dispatch(choice: Choice, grant: Grant) {
    const { key, value, label } = choice
    const generation = this.generation
    const live = () => generation === this.generation
    const started = this.queue.run(
      this.device.did,
      async () => {
        this.cancel?.()
        this.cancelLan?.()
        clearTimeout(this.timer)
        clearTimeout(this.limit)
        this.operating.set(true)
        this.set({ ...choice, sent: value })
        // A change can alter the power or mode that other grants rely on. Only
        // another MIoT switch or brightness stays valid beside a MIoT change.
        const unused = new Map(this.grants)
        for (const id of unused.keys())
          if (id === key || !key.includes('-') || !this.independent(id)) this.grants.delete(id)
        const notice = setTimeout(() => {
          if (live()) this.message.set(label + ' · Still sending…')
        }, slow)
        const wanted = () => live() && this.choices().get(key)?.value === value
        const result = await this.transmit(key, grant.ticket, value, wanted).catch(
          (): WriteResult => ({ kind: 'Unknown' })
        )
        clearTimeout(notice)
        this.operating.set(false)
        if (!this.current()) return
        if (!live()) {
          this.retire()
          this.unread = true
          return
        }
        this.message.set('')
        if (!result && !wanted()) {
          const now = this.choices().get(key)
          if (now) this.set({ ...now, sent: choice.sent })
          this.grants = unused
          return
        }
        this.settle(choice, value, result ?? { kind: 'Unknown' })
      },
      () => (this.unread ? this.resume() : this.advance())
    )
    // This card's own LAN check can hold the device. The choice goes next.
    if (started || this.checkingLan()) return
    this.choices.set(new Map())
    this.message.set(label + ' · ' + writeMessage({ kind: 'Busy' }))
  }

  private resume() {
    if (!this.inView()) return
    if (this.pending()) this.advance()
    else this.refresh()
  }

  private set(choice: Choice) {
    this.choices.update((all) => new Map(all).set(choice.key, choice))
  }

  private independent(key: string) {
    const field = this.reported()
      ?.sections.flatMap((s) => s.fields)
      .find((f) => f.key === key)
    return key.includes('-') && (field?.hint === 'Power' || field?.hint === 'Brightness')
  }

  private settle({ key, label }: Choice, value: Value, result: WriteResult) {
    if (result.kind !== 'Acknowledged' || result.check.kind === 'Renewed') {
      // Anything chosen after an uncertain or refused change is not sent.
      const later = [...this.choices().values()].some((c) => c.value !== c.sent)
      this.choices.set(new Map())
      this.retire()
      this.unread = true
      this.message.set(
        label + ' · ' + writeMessage(result) + (later ? ' Later changes were not sent.' : '')
      )
      return
    }
    const matched = result.check.kind === 'Matched' && !result.pending
    const ticket = result.check.kind === 'Matched' && matched && result.check.ticket
    // Only an exact readback keeps grants, on their original deadline.
    if (ticket) this.grants.set(key, { ticket, value })
    else this.grants.clear()
    // A matching check still needs a read for fresh grants. That read can
    // lag too, so it confirms like any other.
    this.waits = matched ? [0, confirmations[1]] : [...confirmations]
    this.limit = setTimeout(() => {
      this.giveUp(true)
      this.advance()
    }, confirmWithin)
  }

  private send(label: string, operation: () => Promise<WriteResult | ActionResult>, lan = false) {
    if (this.group || !this.inView() || this.busy() || !this.device.isOnline) return
    if ((lan ? (this.lanStamp?.remaining() ?? 0) : this.remaining()) <= 0) {
      this.message.set('Updating settings. Choose again when ready.')
      this.refresh()
      return
    }
    const started = this.queue.run(
      this.device.did,
      async () => {
        this.cancel?.()
        this.cancelLan?.()
        this.dropEdit()
        clearTimeout(this.timer)
        this.operating.set(true)
        this.exclusive.set(true)
        this.changingLan.set(lan)
        this.message.set(label + ' · Sending…')
        const result = await operation().catch((): WriteResult => ({ kind: 'Unknown' }))
        this.changingLan.set(false)
        this.exclusive.set(false)
        this.operating.set(false)
        if (!this.current()) return
        const text = writeMessage(result)
        if (this.inView()) this.message.set(text && label + ' · ' + text)
        // LAN consumes only its own grant and alone receives a rotated view on
        // the original deadline. Property grants stay valid beside it.
        if (lan && result.kind === 'Acknowledged' && 'check' in result) {
          const { check } = result
          if (
            !result.pending &&
            check.kind === 'Matched' &&
            check.ticket &&
            check.state.kind === 'Value' &&
            typeof check.state.value === 'boolean'
          ) {
            this.lan.set({ kind: 'Available', ticket: check.ticket, enabled: check.state.value })
            return
          }
          if (check.kind !== 'Renewed') return this.forgetLan()
        }
        // Retire the consumed view even if a queued read is later cancelled
        // when the card scrolls out of view. Never repeat a send.
        if (lan) this.forgetLan()
        this.retire()
        this.unread = true
      },
      () => (this.unread ? this.resume() : this.advance())
    )
    if (!started) this.message.set(writeMessage({ kind: 'Busy' }))
  }

  setLan(lan: LanControl) {
    if (
      this.lan() !== lan ||
      lan.kind !== 'Available' ||
      !lan.ticket ||
      !this.hasLan ||
      this.checkingLan() ||
      typeof lan.enabled !== 'boolean'
    )
      return
    this.send(
      'LAN control',
      () => this.mi.setLight(this.device, 'Lan', lan.ticket, !lan.enabled),
      true
    )
  }

  // Show the choice at once and send it when this device is free. A newer
  // value for the same field replaces one that was not sent.
  write(field: Field, value: Value) {
    const snapshot = this.readings()
    const { key, hint } = field
    const { state } = field.row
    if (
      this.locked() ||
      !this.inView() ||
      snapshot?.kind !== 'Available' ||
      !rows(snapshot).some(([, row]) => row === field.reported) ||
      field.passive ||
      !granted(field) ||
      state.kind !== 'Value' ||
      (this.choices().get(key)?.value ?? state.value) === value
    )
      return
    if (!this.busy() && !this.held && this.remaining() <= 0) {
      this.message.set('Updating settings. Choose again when ready.')
      this.refresh()
      return
    }
    const section = this.view()?.sections.find((s) => s.fields.some((f) => f.key === key))
    const next = new Map(this.choices())
    for (const other of section?.fields ?? []) {
      const choice = next.get(other.key)
      const replaced =
        (hint === 'Power' && value === false) || (modes.has(hint) && modes.has(other.hint))
      if (choice && choice.value !== choice.sent && replaced) this.withdraw(next, choice)
    }
    const sent = next.get(key)?.sent
    // The latest choice goes last, which also decides what the light shows.
    next.delete(key)
    const { reported } = field
    if (
      sent !== undefined ||
      reported.state.kind !== 'Value' ||
      reported.state.value !== value ||
      field.idle
    )
      next.set(key, {
        key,
        label: shortcutLabel(field),
        value,
        sent,
        stamp: new GrantStamp(this.mi),
      })
    this.message.set('')
    this.choices.set(next)
    this.advance()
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
