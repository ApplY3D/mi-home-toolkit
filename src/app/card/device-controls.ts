import { computed, signal, type WritableSignal } from '@angular/core'
import type {
  ActionRequest,
  ActionResult,
  Control,
  Device,
  LanControl,
  LightReading,
  LocalSkip,
  Reading,
  ReadingService,
  Readings,
  WriteResult,
} from '../types'
import { platform } from '../platform/platform'
import type { MiService, RawRoute } from '../mi.service'
import { ReadQueue } from './read-queue'
import type { YeelightCards } from './yeelight-cards'
import { writeMessage } from './write-message'
import {
  answersAtHome,
  type Field,
  granted,
  isGroup,
  localBulb,
  type Layout,
  present,
  remembered,
  resolveLayout,
  rowKey,
  settings,
  shortcutLabel,
  supportsLan,
} from './device-view'
import { GrantStamp, renewBefore } from './grant'

type Snapshot = Extract<Readings, { kind: 'Available' }>
type Row = Reading | LightReading
type Value = number | boolean
// Match the policy's bounded decimal arithmetic without rounding a draft
// through a binary float first. The published minimum is the step origin.
function thousandths(text: string) {
  const parts = /^(-?\d+)(?:\.(\d{1,3})0*)?$/.exec(text)
  if (!parts) return NaN
  const ticks = Number(parts[1] + (parts[2] ?? '').padEnd(3, '0'))
  return Math.abs(ticks) <= 999_999_999_999_999 ? ticks : NaN
}

export function rangeValue(domain: Extract<Control['domain'], { kind: 'Range' }>, text: string) {
  const min = thousandths(String(domain.min))
  const max = thousandths(String(domain.max))
  const step = thousandths(String(domain.step))
  const ticks = thousandths(text)
  if (!(step > 0 && min < max && ticks >= min && ticks <= max)) return
  if ((ticks - min) % step) return
  const value = ticks / 1000
  return thousandths(String(value)) === ticks ? value : undefined
}

// A stored value is one the light does not show, so choosing it is a change.
type Grant = { ticket: string; value: unknown; stored?: boolean }

// The last deliberate value for one field. It stays on screen until a report
// shows it, or until it can no longer be confirmed or sent.
type Choice = {
  key: string
  label: string
  value: Value
  // Mode or switch values shown when the user made this adjustment.
  requires: { key: string; value: Value | string }[]
  // A panel setting is tied to this one report, including its route.
  setting?: boolean
  // The last value sent for this field that no report has shown yet.
  sent?: Value
  // An accepted but uncertain change permits only bounded readback.
  checking?: { later: boolean }
  // The bulb's own connection already failed once before this value was sent.
  retried?: boolean
  // A newer mode or Off cancels fallback, but we still need the send result.
  superseded?: boolean
  // The recall button needs the original view. A preset still needs local control.
  recall?: 'button' | 'preset'
  // Made at the gesture. An old or foreign choice is never sent.
  stamp: GrantStamp
}

// Expiring a pending display cannot cancel a command already sent.
// See [limits](../../../docs/limits.md#freshness-and-gestures).
// Cloud reads can trail an acknowledged write by seconds. Confirm with at
// most this many reads, waiting before each one. Never resend.
export const confirmations = [1500, 3000]
// An accepted choice is shown for at most this long without a report.
export const confirmWithin = 12_000
// A choice that waits longer than this for its turn is not sent.
export const sendWithin = 15_000
const droppedLater = 'Later changes were not sent.'
const slow = 3000
// One read serves all the changes a bulb reports within this time.
const gather = 250
// A slow optional cloud request holds this device's slot. Leave time for
// the first gesture when the bulb itself is already answering locally.
const settingDelay = 1200

// A light shows one of these at a time, so the last choice replaces the others.
const modes = new Set<Field['hint']>(['Rgb', 'Temperature', 'Mode'])

// An adjustment chosen on top of a pending setting can only be sent
// once the same service actually reports that setting.
function dependsOn(target: Field['hint'], peer: Field['hint']) {
  switch (target) {
    case 'TargetHumidity':
    case 'Speed':
      return peer === 'Power' || peer === 'Mode'
    case 'Mode':
      return peer === 'Power'
    case 'DisplayBrightness':
      return peer === 'Display'
    case 'IndicatorBrightness':
      return peer === 'Indicator'
    default:
      return false
  }
}

// One key per setting, whichever route reported it.
function rows(device: Device, snapshot: Snapshot) {
  return [
    ...(snapshot.lights ?? []).map((row): [string, Row] => [row.field, row]),
    ...snapshot.services.flatMap((s) =>
      s.properties.map((row): [string, Row] => [rowKey(device, snapshot, s.siid, row), row])
    ),
  ]
}

// A replacement grant can only carry a gesture made in the same context.
// Match setting identities across services, including read-only dependencies.
// Changes to sensor readings or the order of the report don't affect a choice.
function sameSettings(
  before: Snapshot,
  after: Snapshot,
  field: Field,
  choices: ReadonlyMap<string, Choice>
) {
  const controls = (data: Snapshot) =>
    data.services.flatMap(({ siid, label, properties }) =>
      properties
        // A timer may tick or gain a grant when power comes on. Keep real
        // dependencies (including a read-only mode) in the comparison.
        .filter((row) => settings.includes(row.hint) || (row.control && !row.control.setting))
        .map((row) => [siid + '-' + row.piid, { siid, label, row }] as const)
    )
  const route = (data: Snapshot) => (data.local && data.local !== 'Active' ? 'Standby' : data.local)
  const old = controls(before)
  const fresh = controls(after)
  const current = new Map(fresh)
  if (
    before.truncated !== after.truncated ||
    !old.length ||
    old.length !== current.size ||
    fresh.length !== current.size ||
    new Set(old.map(([key]) => key)).size !== old.length
  )
    return false
  const sameRoute = route(before) === route(after)
  const peers = fresh.filter(([, item]) => item.siid === field.service)
  const only = (hint: Reading['hint']) => {
    const matching = peers.filter(([, item]) => item.row.hint === hint)
    return matching.length === 1 ? matching[0][1].row : undefined
  }
  const sameContext =
    sameRoute &&
    !after.truncated &&
    !before.verifySpec &&
    !after.verifySpec &&
    only(field.hint) === field.reported
  const power = only('Power')?.state
  const on = power?.kind === 'Value' && power.value === true
  // Off only needs the same unambiguous power switch and a fresh grant.
  if (
    field.hint === 'Power' &&
    choices.get(field.key)?.value === false &&
    only('Power') === field.reported &&
    on &&
    !after.verifySpec
  ) {
    const prior = old.find(([key]) => key === field.key)?.[1]
    const next = current.get(field.key)
    return (
      prior?.label === next?.label &&
      prior?.row.hint === 'Power' &&
      prior.row.label === next?.row.label &&
      prior.row.state.kind === 'Value' &&
      prior.row.state.value === true &&
      prior.row.control?.domain.kind === 'Toggle' &&
      next.row.control?.domain.kind === 'Toggle'
    )
  }
  const mode = only('Mode')
  let switchedToWhite = false
  let warmthConfirmed = false

  for (const [key, { siid, label, row }] of old) {
    const next = current.get(key)
    if (
      !next ||
      label !== next.label ||
      row.hint !== next.row.hint ||
      row.label !== next.row.label ||
      row.unit !== next.row.unit ||
      row.format !== next.row.format
    )
      return false
    const state = next.row.state
    if (row.state.kind !== 'Value' || state.kind !== 'Value') {
      // An unreadable channel can only be ignored if it was already
      // unavailable, has no grant and isn't a prerequisite of this setting.
      if (
        sameContext &&
        after.local !== 'Active' &&
        siid !== field.service &&
        (row.state.kind === 'Unavailable' || row.state.kind === 'Unsupported') &&
        row.state.kind === state.kind &&
        !row.control &&
        !next.row.control &&
        !choices.has(key) &&
        !choices.get(field.key)?.requires.some((peer) => peer.key === key)
      )
        continue
      return false
    }
    if (key === field.key) {
      if (JSON.stringify(row.control?.domain) !== JSON.stringify(next.row.control?.domain))
        return false
      // A fan's absolute speed may change during a drag on this route.
      if (field.hint === 'Speed' && sameRoute && !choices.get(key)?.retried) continue
    }
    // Accept the device's readback of our previous choice, e.g. a mode change.
    if (row.state.value === state.value) continue
    if (choices.get(key)?.sent === state.value) {
      if (next.row === only('Temperature')) warmthConfirmed = true
      continue
    }
    // The only indirect change we accept is leaving color or night mode
    // alongside the exact warmth we sent to this same, powered light.
    if (
      sameContext &&
      on &&
      (field.hint === 'Temperature' || field.hint === 'Brightness') &&
      next.row === mode &&
      typeof row.state.value === 'number' &&
      typeof state.value === 'number' &&
      !choices.has(key) &&
      (row.state.choice === 'Color' || row.state.choice === 'Night') &&
      (state.choice === 'Day' || state.choice === 'White')
    )
      switchedToWhite = true
    else return false
  }
  return !switchedToWhite || warmthConfirmed
}

// Classic bulbs switch from named local fields to a mix of MIoT and named
// cloud fields. Only carry an adjustment if that same setting is unchanged.
function sameLightSetting(before: Snapshot, field: Field, power?: Field) {
  if (field.key === 'Power') return true
  const on = power?.reported.state
  const old = before.lights?.find((row) => row.field === field.key)?.state
  const now = field.reported.state
  return (
    on?.kind === 'Value' &&
    on.value === true &&
    power?.reported.control?.domain.kind === 'Toggle' &&
    (!field.published || !power.published || field.service === power.service) &&
    old?.kind === 'Value' &&
    now.kind === 'Value' &&
    old.value === now.value
  )
}

// Paint the chosen values over the report. Grants still follow the report.
function showing(device: Device, data: Snapshot, choices: ReadonlyMap<string, Choice>) {
  const reported = new Map(choices.size ? rows(device, data) : [])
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

// The light stores this value but shows another mode.
const unshown = (field: Field) => field.idle || remembered(field)

const skipped: Record<LocalSkip, string> = {
  NoSpec: 'No matching local specification.',
  SpecUnavailable: 'Couldn’t load the specification. Retry status.',
  Unverified: 'Couldn’t verify the specification. Retry status.',
  CloudActions: 'Auto keeps actions on Xiaomi Cloud.',
  CloudLight: 'Auto keeps Yeelight controls on Xiaomi Cloud.',
  NoProperties: 'No supported local readings.',
  TooManyProperties: 'Auto keeps reports over 18 fields on Xiaomi Cloud.',
  Text: 'Local reads don’t support text fields.',
}

function hasValue(data: Snapshot) {
  return (
    data.services.some((s) => s.properties.some((p) => p.state.kind === 'Value')) ||
    !!data.lights?.some((p) => p.state.kind === 'Value')
  )
}

function offlineRow(data: Snapshot) {
  return data.services.some((s) => s.properties.some((p) => p.state.kind === 'Offline'))
}

export type DeviceNotice = {
  message: WritableSignal<string>
  target?: { key: string; base: string; text: string }
}

export type OfflineCheck = { reason?: 'Standby' | 'Cooldown'; retries: number; retryAt?: number }
const localRetryDelay = 90_000

export class DeviceControls {
  readonly detailsKey = Symbol()
  readonly message = this.notice.message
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
  private checking = computed(() => [...this.choices().values()].some((c) => c.checking))
  spinning = signal(false)
  busy = computed(() => this.working() || this.manual() || this.pending())
  commandUnconfirmed = this.mi.auth.commandWarning(this.device)
  refreshBusy = computed(() => this.working() || this.pending())
  // Property controls accept the next choice while an earlier one settles. A
  // replacement card shows the last view without grants until its own read.
  locked = computed(
    () =>
      this.group ||
      !this.canRead ||
      this.manual() ||
      this.refreshingDevice() ||
      this.exclusive() ||
      (this.sending() && !this.pending()) ||
      this.checking() ||
      this.readings()?.kind !== 'Available'
  )
  // An ordinary read can be superseded. Keep actual changes exclusive.
  private sending = signal(false)
  private lastLocal = signal(false)
  rawRoute = computed<RawRoute | null>(() => {
    const local = this.readings() === undefined ? this.lastLocal() : this.local() === 'Active'
    if (platform.supportsLocalLights && answersAtHome(this.device) && local)
      return this.lanOnly ? 'LanOnly' : 'AutoLan'
    return this.lanOnly ? null : 'Cloud'
  })
  rawBlocked = computed(
    () => !this.rawRoute() || this.refreshingDevice() || this.sending() || this.pending()
  )

  startCommand(route: RawRoute) {
    this.invalidate('')
    // Status grants expire on send. The route is only a hint for the next
    // command, which must authenticate the endpoint again.
    this.lastLocal.set(route !== 'Cloud')
  }

  localUnavailable() {
    this.lastLocal.set(false)
  }

  stale = signal(false)
  view = computed(() => {
    const read = this.readings()
    if (read && !this.pending()) return this.reported()
    const data = read === undefined && this.canRead ? this.recall() : read
    return data?.kind === 'Available'
      ? present(this.device, data, showing(this.device, data, this.choices()))
      : null
  })
  // Device info, diagnostics and renewal use only what the device reported.
  reported = computed(() => {
    const data = this.readings()
    return data?.kind === 'Available' ? present(this.device, data) : null
  })
  missedOffline = computed(() => (this.device.isOnline ? undefined : this.offlineCheck()?.reason))
  local = computed(() => this.readings()?.local ?? this.missedOffline())
  localIssue = computed(() => {
    const local = this.local()
    if (this.missedOffline())
      return local === 'Standby' ? 'Local read failed.' : 'Local read paused.'
    if (local === 'Standby') return 'Local read failed. Check the home network.'
    if (local === 'Cooldown') return 'Local read paused after a failure. Retry shortly.'
    if (
      local &&
      typeof local === 'object' &&
      typeof local.Skipped === 'string' &&
      Object.hasOwn(skipped, local.Skipped)
    ) {
      const reason =
        local.Skipped === 'Text' && !this.lanOnly
          ? 'Auto keeps text fields on Xiaomi Cloud.'
          : skipped[local.Skipped]
      return (
        'Local read skipped. ' +
        (this.device.isOnline
          ? reason
          : reason.replace(' Retry status.', ' Refresh the device list.'))
      )
    }
    return ''
  })
  // A single offline row still rules out a separate Yeelight setup request.
  cloudOffline = computed(() => {
    const data = this.readings()
    return data?.kind === 'Offline' || (data?.kind === 'Available' && offlineRow(data))
  })
  incomplete = computed(() => {
    const data = this.readings()
    if (data?.kind !== 'Available') return ''
    if (data.batchFailed)
      return data.local === 'Active'
        ? 'Local read incomplete. Values are read-only.'
        : 'Read interrupted. Values are read-only.'
    return this.cloudOffline() ? 'Some fields offline. Values are read-only.' : ''
  })
  private success = signal<{ time: string; stamp: GrantStamp } | null>(null)
  lastRead = computed(() => {
    const last = this.success()
    return last?.stamp.current() ? last.time : null
  })
  answered = computed(() => {
    const data = this.readings()
    return data?.kind === 'Available' && hasValue(data)
  })
  status = computed(() => {
    if (this.commandPending()) return 'Sending command…'
    if (this.commandUnconfirmed()) return 'Command unconfirmed'
    if (this.reviewing()) return 'Status paused'
    if (this.missedOffline()) return 'Offline'
    if (!this.canRead) return this.lanOnly ? 'Unavailable with LAN only' : 'Offline in list'
    const data = this.readings()
    if (data === undefined) return 'Checking…'
    if (!data) return 'Couldn’t get device status.'
    switch (data.kind) {
      case 'Available':
        if (!this.answered()) {
          if (
            !data.services.some((s) => s.properties.length) &&
            !data.lights?.length &&
            this.reported()?.actions.length
          )
            return 'Cloud actions only'
          return 'No values reported'
        }
        return data.local === 'Active' ? 'Local' : 'Xiaomi Cloud'
      case 'Offline':
        return this.device.isOnline ? 'Offline' : 'Offline in list'
      case 'LanOnly':
        return 'Unavailable with LAN only'
      case 'ReadFailed':
        return 'Couldn’t get device status.'
      case 'NoSpec':
        return 'No matching specification'
      case 'Unsupported':
        return 'No supported readings or actions'
      case 'SpecUnavailable':
        return 'Couldn’t load the specification'
      case 'Stale':
        return 'Refresh needed'
      case 'Renewed':
        return 'Session renewed. Refresh to continue.'
      case 'Busy':
        return 'Device busy. Try again shortly.'
      default:
        return 'Status unavailable'
    }
  })
  // Nothing to control now, and a read already found that or is pointless.
  offline = computed(() => {
    const data = this.readings()
    return (
      !this.canRead ||
      !!this.missedOffline() ||
      data?.kind === 'Offline' ||
      (this.lanOnly && data !== undefined && data?.kind !== 'Available')
    )
  })
  get group() {
    return isGroup(this.device)
  }
  get lanOnly() {
    return this.mi.auth.lanOnly()
  }
  // Permission to try a read says nothing about whether the device answered.
  get canRead() {
    return answersAtHome(this.device) || (!this.lanOnly && this.device.isOnline)
  }
  // The setting on the light itself is read and changed through the cloud.
  get hasLan() {
    return !this.lanOnly && supportsLan(this.device)
  }
  private get canCheckLan() {
    return this.hasLan && this.device.isOnline && !this.offline() && !this.cloudOffline()
  }
  private get wantsLan() {
    return (
      this.canCheckLan &&
      (this.info || (this.yeelight.value() !== 'Never' && !this.queue.missedLan(this.device)))
    )
  }
  get showLanOnCard() {
    const lan = this.lan()
    const choice = this.yeelight.value()
    return (
      this.canCheckLan &&
      choice !== 'Never' &&
      lan?.kind === 'Available' &&
      (lan.enabled === false || (lan.enabled === true && choice === 'Always')) &&
      !!lan.ticket
    )
  }
  get hasRaw() {
    return !this.group && this.device.isOnline && !!this.rawRoute()
  }
  onCard = computed(() => {
    const view = this.view()
    return view ? resolveLayout(this.order() ?? view.defaults, view.shortcuts) : []
  })
  facts = computed(() => {
    const pinned = this.onCard()
    return (
      this.view()?.facts.filter((fact) => !pinned.some(({ field }) => field.key === fact.key)) ?? []
    )
  })
  missingRows = computed(() => {
    const view = this.reported()?.snapshot
    return (
      view &&
      view.local !== 'Active' &&
      !this.incomplete() &&
      view.services.some((s) => s.properties.some((p) => p.state.kind === 'Unavailable'))
    )
  })
  retry = computed(() => {
    if (this.missedOffline()) return false
    const data = this.readings()
    const lan = this.lan()
    return (
      this.stale() ||
      data === null ||
      this.missingRows() ||
      (data?.kind === 'Available' && (data.verifySpec || !!this.incomplete())) ||
      (data?.kind === 'Offline' && this.device.isOnline) ||
      ['Busy', 'Renewed', 'SpecUnavailable', 'Stale', 'ReadFailed'].includes(data?.kind ?? '') ||
      data?.kind === 'LanOnly' ||
      (data?.kind !== 'Available' && lan && lan.kind !== 'Available')
    )
  })
  private shown = false
  // An explicit read of an offscreen card. Nothing else may run there.
  private once = false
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
  // The bulb reported a change that no read has shown yet.
  private changed = false
  private localVerified = false
  private retryLocal = false
  private gathering?: ReturnType<typeof setTimeout>
  private info = false
  // A finished read waits here for the end of a gesture.
  private held?: () => void
  // Keep a refused follow-up visible while an earlier choice settles.
  private droppedNotice = ''
  private waits: number[] = []
  private recheck?: ReturnType<typeof setTimeout>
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
    readonly commandPending: () => boolean,
    readonly reviewing: () => boolean,
    private notice: DeviceNotice,
    private offlineCheck: WritableSignal<OfflineCheck | undefined>,
    private yeelight: YeelightCards,
    private current: () => boolean
  ) {}

  // The account, server, client revision and allowed route of a placeholder.
  private scope() {
    const session = this.mi.auth.session()
    return JSON.stringify([this.mi.sessionId, session?.revision, session?.country, this.lanOnly])
  }

  private recall() {
    return this.queue.recall(this.device, this.scope())
  }

  dispose() {
    clearTimeout(this.gathering)
    this.giveUp(true)
    this.hidden()
    this.retire()
    this.lanStamp = undefined
  }

  private retire() {
    this.stamp = undefined
    this.grants.clear()
  }

  private stopTimer() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private stop() {
    clearTimeout(this.recheck)
    this.generation++
    if (this.pending()) this.choices.set(new Map())
    this.dropEdit()
    this.cancel?.()
    this.cancelLan?.()
    this.stopTimer()
    clearTimeout(this.limit)
  }

  invalidate(notice = this.message()) {
    this.lastLocal.set(false)
    this.localVerified = false
    this.stop()
    this.stale.set(false)
    this.queue.forget(this.device.did)
    this.success.set(null)
    this.readings.set(undefined)
    this.lan.set(null)
    this.message.set(notice)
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
    this.giveUp(true)
    this.invalidate()
    this.reload()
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

  // A confirmation may retire the ticket or hold a report during the
  // burst. Keep the original deadline and field. Like a drag, release
  // only queues a choice, which still needs a current grant to dispatch.
  wheelGuard(field: Field) {
    const stamp = this.stamp ?? new GrantStamp(this.mi)
    return () =>
      this.inView() &&
      stamp.remaining() > 0 &&
      !!this.view()?.sections.some((section) =>
        section.fields.some((next) => next.reported === field.reported && !next.passive)
      )
  }

  endEdit(cancel: () => void) {
    if (this.edit !== cancel) return
    this.edit = undefined
    const held = this.held
    this.held = undefined
    if (held) this.stopTimer()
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

  visible(manual = false) {
    this.shown = true
    this.once = false
    if (manual) return this.refresh('manual')
    if (!this.pending() && (this.unread || this.remaining() <= 0)) this.refresh()
    else this.advance()
  }

  // Hide the card again as soon as this read settles, before it can renew.
  readOnce() {
    if (this.working()) return
    this.shown = this.once = true
    this.refresh('manual')
    if (!this.working()) this.hidden()
  }

  // Keep an uncertain outcome and name any dropped choices. The next
  // visible moment reads again, even if a confirmation already renewed grants.
  hidden() {
    if (this.pending() || this.operating() || this.held) this.unread = true
    if (this.checking() || (this.pending() && !this.sending())) this.giveUp(true)
    const unsent = [...this.choices().values()].filter((c) => c.value !== c.sent)
    if (unsent.length) this.message.set(this.unsent(unsent))
    if (this.pending() && this.operating())
      this.interrupted = { notice: this.message(), later: !!unsent.length, hidden: true }
    this.shown = this.once = false
    this.stop()
  }

  private reportChange(text: string, key?: string) {
    const notice = [text, this.droppedNotice].filter(Boolean).join(' ')
    this.notice.target = key ? { key, base: notice, text: notice } : undefined
    this.message.set(notice)
    return notice
  }

  private unsent(choices: Choice[]) {
    return choices.map((c) => c.label).join(', ') + ' · Last change not sent. Choose again.'
  }

  private retryDue() {
    const retryAt = this.offlineCheck()?.retryAt
    return retryAt !== undefined && Date.now() >= retryAt
  }

  // Only poll MIoT devices after they prove local support. Otherwise each
  // timer tick could also cause a cloud read for an unsupported device.
  // After a failure, allow a slower retry while the card stays visible.
  bulbChanged() {
    if (!this.device.isOnline && this.local() !== 'Active') {
      if (!this.retryDue()) return
    } else if (this.local() === 'Active' ? this.incomplete() : !localBulb(this.device)) {
      const localRetry =
        this.lanOnly &&
        (this.local() === 'Standby' ||
          this.local() === 'Cooldown' ||
          (this.local() === 'Active' && this.answered()))
      if ((!localRetry && !this.localVerified) || (this.stamp?.age() ?? 0) < localRetryDelay) return
    }
    this.changed = true
    this.gathering ??= setTimeout(() => {
      this.gathering = undefined
      if (!this.pending()) this.schedule()
    }, gather)
  }

  private supplemental = false

  // Share exclusion with refresh and gestures, without publishing a new card view.
  readOmitted(page: number, done: (rows: ReadingService[] | null) => void) {
    if (
      !this.info ||
      !this.inView() ||
      this.busy() ||
      this.stale() ||
      !this.lanOnly ||
      this.local() !== 'Active'
    )
      return false
    const generation = this.generation
    let rows: ReadingService[] | null = null
    return this.queue.run(
      this.device.did,
      async () => {
        this.supplemental = true
        rows = await this.mi.readOmitted(this.device, page).catch(() => null)
      },
      () => {
        this.supplemental = false
        if (this.pending()) this.advance()
        // Release the device before the panel can request the next batch.
        done(generation === this.generation && this.inView() ? rows : null)
      }
    )
  }

  showInfo(open: boolean) {
    this.info = open
    if (open && this.queue.missedLan(this.device)) this.lanWanted = true
    this.updateLanVisibility()
  }

  updateLanVisibility() {
    if (!this.hasLan) return
    if (!this.wantsLan) {
      this.cancelLan?.()
      this.forgetLan()
    }
    if (!this.pending()) this.schedule()
  }

  // Only successful, actionable views need a replacement before the grants expire.
  // While a gesture is in progress, leave its exact snapshot intact until expiry.
  private schedule() {
    if (this.commandUnconfirmed() || !this.inView() || this.busy() || this.held) return
    this.stopTimer()
    if (this.unread) return this.refresh()
    if (this.changed && !this.gathering && !this.edit) return this.refresh('renew')
    const view = this.reported()
    // Either channel can stay usable while the other is read-only or unavailable.
    // Count real grants only, never a sleeping or decorative row.
    const hasControls =
      view?.sections.some((section) => section.fields.some(granted)) || view?.actions.length
    const remaining = this.remaining()
    if ((hasControls || this.answered()) && remaining <= 0) {
      this.dropEdit()
      this.stale.set(true)
      return
    }
    const waits = []
    const defer =
      this.lanWanted && this.wantsLan && !this.info && this.local() === 'Active' && this.stamp
        ? settingDelay - this.stamp.age()
        : 0
    if (defer > 0) waits.push(defer)
    else this.checkLan()
    if (hasControls) waits.push(this.edit ? remaining : remaining - renewBefore)
    else if (this.answered()) waits.push(remaining)
    if (this.needsLanRenewal() && !this.checkingLan() && !this.edit)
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
    if (manual) clearTimeout(this.recheck)
    // A lost IPC reply must not queue another request in front of a user retry.
    if (!manual && this.commandUnconfirmed()) return
    const background = mode === 'renew'
    const confirm = mode === 'confirm'
    if (!manual && !confirm && this.missedOffline() && !this.retryDue()) return
    if (confirm !== this.pending() || this.working() || this.manual()) return
    if (!this.canRead || !this.inView()) return
    this.commandUnconfirmed.set(false)
    this.cancel?.()
    this.cancelLan?.()
    if (!confirm) this.dropEdit()
    this.stopTimer()
    const previous = this.readings()
    const force =
      this.retryLocal ||
      (manual &&
        (!!this.missedOffline() ||
          previous?.kind === 'NoSpec' ||
          previous?.kind === 'Stale' ||
          previous?.kind === 'SpecUnavailable' ||
          previous?.kind === 'LanOnly' ||
          (previous?.kind === 'ReadFailed' &&
            (previous.local === 'Standby' || previous.local === 'Cooldown')) ||
          (previous?.kind === 'Available' && previous.verifySpec)))
    const notice = manual && this.message()
    // Only an explicit refresh retries a missed setting check on the card.
    if (manual) this.queue.clearLanMiss(this.device)
    const lan = this.lan()?.kind
    if (manual || (mode === 'auto' && lan !== 'Available' && lan !== 'Unavailable'))
      this.lanWanted = true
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
        this.changed = false
        // Spend a retry only on dispatch. Allow one later check for restored power.
        const missed = this.device.isOnline ? undefined : this.offlineCheck()
        if (missed?.reason && missed.retries) {
          const retries = missed.retries - 1
          this.offlineCheck.set({
            reason: missed.reason,
            retries,
            retryAt: retries ? Date.now() + 5 * 60_000 : undefined,
          })
        }
        if (missed?.reason || (this.local() === 'Active' && this.incomplete()))
          this.localVerified = false
        // Only a read started after invalidation can satisfy the reload.
        this.unread = false
        this.retire()
        try {
          this.retryLocal = false
          await this.read(force, generation, notice)
        } finally {
          settle()
          this.operating.set(false)
        }
      },
      {
        priority: confirm || manual ? 'interactive' : background ? 'background' : 'visible',
        dropped: settle,
        after: () => (this.once ? this.hidden() : this.advance()),
      }
    )
    if (cancel) {
      this.cancel = () => {
        cancel()
        settle()
      }
    }
  }

  // A bounded plan can omit unrelated fields. Check the affected setting itself.
  private coversNotice(result: Snapshot, notice: string) {
    const target = this.notice.target
    if (target?.text !== notice) return !result.truncated
    return rows(this.device, result).some(
      ([key, row]) => key === target.key && row.state.kind === 'Value'
    )
  }

  // Reacquire after one renewal. Never mix grants from both sides of it.
  private async read(force: boolean, generation: number, notice: string | false) {
    const live = () => this.inView() && generation === this.generation
    for (let attempt = 0; attempt < 2; attempt++) {
      const stamp = new GrantStamp(this.mi)
      const result = await this.mi
        .getReadings(this.device, attempt === 0 && force)
        .catch(() => null)
      if (!live()) return
      if (result?.kind === 'Renewed' || !stamp.current()) continue
      this.install(result, stamp, live)
      // Only a complete first-attempt manual read retires the original notice.
      if (
        notice &&
        !attempt &&
        this.stamp === stamp &&
        this.message() === notice &&
        result?.kind === 'Available' &&
        !result.verifySpec &&
        (this.answered() || this.reported()?.actions.length) &&
        !this.incomplete() &&
        this.coversNotice(result, notice)
      )
        this.message.set('')
      return
    }
    this.expired()
  }

  private install(result: Readings | null, stamp: GrantStamp, live: () => boolean) {
    const received = new Date()
    const publish = () => {
      if (live() && !this.unread && stamp.current()) this.publish(result, stamp, received)
    }
    if (!this.edit) return publish()
    // Never replace a field under the pointer or an open picker.
    this.held = publish
    this.stopTimer()
    this.timer = setTimeout(() => this.cancelEdit(), stamp.remaining())
  }

  private publish(result: Readings | null, stamp: GrantStamp, received: Date) {
    const offline =
      result?.kind === 'Offline' || (result?.kind === 'Available' && offlineRow(result))
    const answered = result?.kind === 'Available' && hasValue(result)
    if (answered) this.success.set({ time: received.toLocaleString(), stamp })
    // Never keep controls from an incomplete view, even if a malformed reply includes them.
    let data = result
    if (result?.kind === 'Available' && (offline || result.batchFailed)) {
      data =
        offline && !answered
          ? {
              kind: 'Offline',
              local: result.local === 'Active' ? undefined : result.local,
              omitted: result.omitted,
              unavailableActions: result.unavailableActions,
            }
          : {
              ...result,
              services: result.services.map((s) => ({
                ...s,
                actions: [],
                properties: s.properties.map((p) => ({ ...p, control: undefined })),
              })),
              lights: result.lights?.map((p) => ({ ...p, control: undefined })),
            }
    }
    this.stamp = stamp
    this.revision = stamp.revision
    this.grants.clear()
    if (data?.kind === 'Available')
      for (const [key, row] of rows(this.device, data)) {
        const { control, state } = row
        const stored = 'field' in row && row.inactive
        if (control?.ticket && state.kind === 'Value')
          this.grants.set(key, { ticket: control.ticket, value: state.value, stored })
      }
    if (offline || this.lanStamp?.revision !== stamp.revision) this.forgetLan()
    const previous = this.readings()
    if (data?.kind === 'Available' && data.local === 'Active') {
      const complete = !data.batchFailed && !offline
      // An authenticated partial reply proves reachability, even though it
      // grants no controls. Repeated partial reads cannot renew their own retry.
      if (complete || (!previous && answered)) this.localVerified = true
      if (answersAtHome(this.device)) {
        const retries = answered ? 2 : this.offlineCheck()?.retries
        this.offlineCheck.set(retries ? { retries } : undefined)
      }
    } else if (!this.device.isOnline && (data?.local === 'Standby' || data?.local === 'Cooldown')) {
      const check = this.offlineCheck()
      this.offlineCheck.set({
        reason: data.local,
        retries: check?.retries ?? 0,
        retryAt: check?.retries && !check.reason ? Date.now() + localRetryDelay : check?.retryAt,
      })
    }
    this.readings.set(data)
    this.queue.remember(this.device, this.scope(), data)
    this.reconcile(previous)
  }

  private needsLanRenewal() {
    if (!this.wantsLan) return false
    const lan = this.lan()
    if (lan?.kind === 'Available') return !!lan.ticket && (this.info || this.showLanOnCard)
    return lan?.kind === 'Busy' && !this.lanRechecked
  }

  private forgetLan() {
    this.lan.set(null)
    this.lanStamp = undefined
    this.lanWanted = true
  }

  // Two renewals: nothing from either side survives.
  private expired() {
    this.localVerified = false
    this.retire()
    this.unread = false
    this.queue.forget(this.device.did)
    this.success.set(null)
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
    if (
      !this.wantsLan ||
      this.checkingLan() ||
      this.edit ||
      this.readings() === undefined ||
      !(this.lanWanted || (this.needsLanRenewal() && due))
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
        if (
          !live() ||
          !this.wantsLan ||
          this.busy() ||
          this.edit ||
          (!this.lanWanted && !this.needsLanRenewal())
        )
          return settle()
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
          else {
            this.retire()
            this.queue.forget(this.device.did)
            this.success.set(null)
            this.readings.set(undefined)
            this.unread = true
          }
          return
        }
        // Device info may have closed during a retry. A current answer
        // clears the miss before we decide whether the card wants the switch.
        if (result.kind === 'Available') this.queue.clearLanMiss(this.device)
        if (!this.wantsLan) return
        this.renewals = 0
        this.lanWanted = false
        this.lanRechecked = lan?.kind === 'Busy'
        this.lanStamp = stamp
        if (result.kind === 'Unavailable') this.queue.rememberLan(this.device, result)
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
  private reconcile(previous: Readings | null | undefined) {
    const view = this.reported()
    if (!view) {
      // A lost read is not evidence about delivery. Spend only an existing
      // confirmation slot, and only when there is nothing left to send.
      if (
        this.readings() === null &&
        this.waits.length &&
        [...this.choices().values()].every((c) => c.sent === c.value)
      )
        return
      return this.giveUp()
    }
    const fields = new Map(view.sections.flatMap((s) => s.fields).map((f) => [f.key, f]))
    const stillApplies = (field: Field) => {
      if (
        previous?.kind !== 'Available' ||
        field.reported.control?.setting ||
        this.choices().get(field.key)?.setting
      )
        return false
      // Classic bulbs use shared names across their two protocols.
      if ('field' in field.reported || field.published)
        return (
          !localBulb(this.device) ||
          previous.local !== 'Active' ||
          view.snapshot.local === 'Active' ||
          sameLightSetting(previous, field, fields.get('Power'))
        )
      return sameSettings(previous, view.snapshot, field, this.choices())
    }
    const next = new Map(this.choices())
    const dropped: Choice[] = []
    for (const [key, choice] of next) {
      const field = fields.get(key)
      const state = field?.reported.state
      // A quick return needs a fresh local report showing the intervening
      // choice, with the requested value now stored in the opposite mode.
      const prior = choice.recall === 'preset' ? choice.requires[0] : undefined
      const peer = prior && fields.get(prior.key)
      if (
        prior &&
        previous?.kind === 'Available' &&
        previous.local === 'Active' &&
        view.snapshot.local === 'Active' &&
        next.get(prior.key)?.sent === prior.value &&
        peer?.reported.state.kind === 'Value' &&
        peer.reported.state.value !== prior.value &&
        this.waits.length
      )
        continue
      const confirmed =
        !prior ||
        (previous?.kind === 'Available' &&
          previous.local === 'Active' &&
          peer &&
          !unshown(peer) &&
          peer.reported.state.kind === 'Value' &&
          peer.reported.state.value === prior.value &&
          field &&
          remembered(field) &&
          sameLightSetting(previous, field, fields.get('Power')))
      const lostRecall =
        choice.recall === 'button' ||
        (choice.recall === 'preset' && (view.snapshot.local !== 'Active' || !confirmed))
      if (!field || state?.kind !== 'Value' || (lostRecall && choice.sent === undefined)) {
        next.delete(key)
        dropped.push(choice)
        continue
      }
      // A stored color can match while the light still reports white light.
      const stored = unshown(field)
      const shown = state.value === choice.sent && !stored
      const sent = shown ? undefined : choice.sent
      if (sent === undefined && state.value === choice.value && !stored) {
        next.delete(key)
        // A lagging cloud report can echo an unsent return to the old
        // value just after a local write. It cannot confirm that choice.
        if (
          choice.sent === undefined &&
          previous?.local === 'Active' &&
          view.snapshot.local !== 'Active'
        )
          dropped.push(choice)
        if (choice.checking) this.reportChange(choice.checking.later ? droppedLater : '')
      } else if (
        sent !== choice.value &&
        (field.passive || !this.grants.has(key) || !stillApplies(field))
      ) {
        // The new report no longer permits the queued change. Do not loop
        // looking for a grant or apply an adjustment to a light now off.
        next.delete(key)
        dropped.push({ ...choice, sent: undefined })
      } else if (sent !== choice.sent) next.set(key, { ...choice, sent })
    }
    this.choices.set(next)
    if (!Array.from(next.values()).some((choice) => choice.sent !== undefined))
      clearTimeout(this.limit)
    if (dropped.length) {
      this.droppedNotice = this.outcome(dropped)
      this.message.set(this.droppedNotice)
    }
  }

  private outcome(choices: Choice[], timeout = false) {
    const fields = this.reported()?.sections.flatMap((s) => s.fields)
    const unsent = choices.filter((c) => c.sent === undefined)
    const sent = choices.flatMap((choice) => {
      if (choice.sent === undefined) return []
      const field = fields?.find((f) => f.key === choice.key)
      const state = field?.reported.state
      // A lagging report may still show the value we wanted to return to.
      // It cannot confirm the intervening write or the unsent return.
      const known =
        !timeout &&
        field &&
        state?.kind === 'Value' &&
        !(state.value === choice.value && choice.sent !== choice.value)
      const text = !known
        ? 'Change unconfirmed. Check the device.'
        : field.idle
          ? 'Device reported white light at the last check.'
          : 'Device reported a different value after the change.'
      return [
        choice.label +
          ' · ' +
          text +
          (choice.value === choice.sent ? '' : ' Last change not sent. Choose again.') +
          (choice.checking?.later ? ' ' + droppedLater : ''),
      ]
    })
    return [...sent, ...(unsent.length ? [this.unsent(unsent)] : [])].join(' ')
  }

  // A late result can refine only the notice left by this interrupted operation.
  private interrupted?: { notice: string; later: boolean; hidden?: boolean }

  // Stop showing choices that the device did not confirm in time.
  private giveUp(timeout = false) {
    clearTimeout(this.limit)
    if (!this.pending()) return
    const choices = [...this.choices().values()]
    this.choices.set(new Map())
    const notice = this.reportChange(
      this.outcome(choices, timeout),
      choices.length === 1 ? choices[0].key : undefined
    )
    if (timeout && this.operating())
      this.interrupted = { notice, later: choices.some((c) => c.value !== c.sent) }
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
      this.droppedNotice = this.unsent(late)
      this.message.set(this.droppedNotice)
      return this.advance()
    }
    // A fresh ticket can still describe the old mode. Only ready choices
    // need grants now. The others wait for the usual bounded readbacks.
    const ready = [...choices.values()].filter(
      (c) =>
        c.value !== c.sent &&
        c.requires.every(({ key, value }) => {
          const state = this.field(key)?.reported.state
          return !choices.has(key) && state?.kind === 'Value' && state.value === value
        })
    )
    const granted = this.remaining() > 0 ? this.grants : new Map<string, Grant>()
    for (const choice of ready) {
      const grant = granted.get(choice.key)
      if (grant && (grant.value !== choice.value || grant.stored))
        return this.dispatch(choice, grant)
    }
    if (ready.some((c) => !granted.has(c.key))) return this.refresh('confirm')
    // A panel opening or window focus can call advance again mid-wait.
    // Only the timer itself should consume this confirmation.
    if (this.timer !== undefined) return
    const wait = this.waits.shift()
    if (wait === undefined) {
      this.giveUp()
      return this.schedule()
    }
    if (!wait) return this.refresh('confirm')
    this.timer = setTimeout(() => this.refresh('confirm'), wait)
  }

  // Keep confirming a value that was already sent.
  private withdraw(choices: Map<string, Choice>, choice: Choice) {
    if (choice.sent === undefined) choices.delete(choice.key)
    else choices.set(choice.key, { ...choice, value: choice.sent })
  }

  // The only place that sends a property choice. The report that granted the
  // ticket decides the route, and the backend never sends it on the other one.
  // `wanted` turns false once a newer choice or a hidden card replaces this
  // one. Return null only if nothing was sent for that reason.
  private async transmit(
    key: string,
    ticket: string,
    value: Value,
    wanted: () => boolean
  ): Promise<WriteResult | null> {
    if (!wanted()) return null
    const field = this.field(key)
    if (!field) return { kind: 'Stale' }
    if ('field' in field.reported)
      return this.mi.setLight(this.device, field.reported.field, ticket, value)
    const [siid, piid] = (field.published ?? key).split('-').map(Number)
    return this.mi.setProperty(this.device, siid, piid, ticket, value)
  }

  private field(key: string) {
    return this.reported()
      ?.sections.flatMap((s) => s.fields)
      .find((f) => f.key === key)
  }

  private dispatch(choice: Choice, grant: Grant) {
    const { key, value, label } = choice
    clearTimeout(this.recheck)
    this.interrupted = undefined
    const generation = this.generation
    const live = () => generation === this.generation
    const started = this.queue.run(
      this.device.did,
      async () => {
        this.cancel?.()
        this.cancelLan?.()
        this.stopTimer()
        clearTimeout(this.limit)
        this.operating.set(true)
        this.sending.set(true)
        this.set({ ...choice, sent: value })
        // A change can alter the power or mode that other grants rely on. Only
        // another MIoT switch or brightness stays valid beside a MIoT change.
        const unused = new Map(this.grants)
        for (const id of unused.keys())
          if (id === key || !this.published(key) || !this.independent(id)) this.grants.delete(id)
        const progress = label + ' · Still sending…'
        const notice = setTimeout(() => {
          if (live() && !this.message()) this.message.set(progress)
        }, slow)
        const wanted = () => live() && this.choices().get(key)?.value === value
        const stamp = new GrantStamp(this.mi)
        const result = await this.transmit(key, grant.ticket, value, wanted).catch(
          (): WriteResult => ({ kind: 'Unknown' })
        )
        clearTimeout(notice)
        this.sending.set(false)
        this.operating.set(false)
        const interrupted = this.interrupted
        this.interrupted = undefined
        if (
          interrupted?.notice === this.message() &&
          (result?.kind === 'Unsent' || (interrupted.hidden && result && writeMessage(result)))
        ) {
          this.retire()
          const text =
            interrupted.hidden && result.kind === 'Unsent'
              ? this.unsent([choice])
              : label + ' · ' + writeMessage(result)
          this.reportChange(text + (interrupted.later ? ' ' + droppedLater : ''), key)
          return
        }
        if (!this.current()) return
        if (!live()) {
          if (this.message() === progress) this.message.set('')
          if (!interrupted && result?.kind === 'Unsent') this.reportChange(this.unsent([choice]))
          this.retire()
          this.unread = true
          return
        }
        // A sibling may have renewed before the next render. Never let a
        // late success or local fallback move a choice to the new client.
        if (!stamp.current() && result?.kind === 'Unsent')
          return this.settle(choice, value, result, stamp)
        if (
          !stamp.current() &&
          result?.kind === 'Acknowledged' &&
          result.check.kind !== 'Renewed'
        ) {
          this.giveUp(true)
          this.retire()
          this.unread = true
          return
        }
        if (this.message() === progress) this.message.set('')
        if (this.lanOnly && (result?.kind === 'Unsent' || result?.kind === 'Stale')) {
          // Check the local route once despite the cooldown. Never replay a
          // failed local write back to the very same device.
          this.retryLocal = true
          if (result.kind === 'Unsent' && this.choices().size === 1 && wanted()) {
            this.choices.set(new Map())
            this.reportChange(this.unsent([choice]), key)
            this.unread = true
            return this.retire()
          }
        }
        if (result?.kind === 'Unsent' && choice.setting && this.choices().size > 1) {
          const next = new Map(this.choices())
          next.delete(key)
          this.choices.set(next)
          this.droppedNotice = this.unsent([choice])
          this.message.set(this.droppedNotice)
          return this.retire()
        }
        if (result?.kind === 'Unsent' && !choice.setting && (!this.lanOnly || !wanted())) {
          const now = this.choices().get(key)
          if (now?.superseded) {
            const next = new Map(this.choices())
            next.delete(key)
            this.choices.set(next)
            return this.retire()
          }
          // Nothing left this computer. Retry only the current choice, once.
          // A cloud reading cannot confirm which stored value is inactive.
          const stored = grant.stored && grant.value === value
          if (!wanted() || !(choice.retried || choice.recall || stored)) {
            if (now) this.set({ ...now, sent: choice.sent, retried: now.value === value })
            return this.retire()
          }
        }
        if (!result && !wanted()) {
          const now = this.choices().get(key)
          if (now) this.set({ ...now, sent: choice.sent })
          this.grants = unused
          return
        }
        this.settle(choice, value, result ?? { kind: 'Unknown' }, stamp)
      },
      () => (this.unread ? this.resume() : this.advance())
    )
    // This card's own LAN check can hold the device. The choice goes next.
    if (started || this.checkingLan() || this.supplemental) return
    this.choices.set(new Map())
    this.reportChange(label + ' · ' + writeMessage({ kind: 'Busy' }))
  }

  private resume() {
    if (!this.inView()) return
    if (this.pending()) this.advance()
    else this.refresh()
  }

  private set(choice: Choice) {
    this.choices.update((all) => new Map(all).set(choice.key, choice))
  }

  // A MIoT property, not a setting of the light itself.
  private published(key: string) {
    const row = this.field(key)?.reported
    return !!row && !('field' in row)
  }

  private independent(key: string) {
    const hint = this.field(key)?.hint
    return this.published(key) && (hint === 'Power' || hint === 'Brightness')
  }

  private settle({ key, label }: Choice, value: Value, result: WriteResult, stamp: GrantStamp) {
    const later = [...this.choices().values()].some((c) => c.value !== c.sent)
    if (result.kind !== 'Acknowledged' || result.check.kind === 'Renewed') {
      if (result.kind === 'Unknown' && this.local() === 'Active') {
        // The immediate read can race delivery. Verify once more without
        // replaying the write or treating a matching value as proof.
        this.recheck = setTimeout(() => {
          if (!this.busy() && !this.edit && this.local() === 'Active' && this.inView())
            this.refresh('renew')
        }, confirmations[0])
      }
      this.choices.set(new Map())
      this.retire()
      this.unread = true
      this.reportChange(
        label +
          ' · ' +
          (this.lanOnly && result.kind === 'Stale'
            ? 'Couldn’t verify settings. Nothing sent.'
            : writeMessage(result)) +
          (later ? ' ' + droppedLater : ''),
        key
      )
      return
    }
    const uncertain = result.pending || result.check.kind === 'Unavailable'
    if (uncertain) {
      // Keep sent values for comparison, never the choices made on top
      // of them. Neither a returned ticket nor a view proves completion.
      this.dropEdit()
      this.retire()
      const sent = new Map(this.choices())
      for (const choice of sent.values()) this.withdraw(sent, choice)
      sent.set(key, { ...sent.get(key)!, checking: { later } })
      this.choices.set(sent)
      this.reportChange(
        label + ' · ' + writeMessage(result) + (later ? ' ' + droppedLater : ''),
        key
      )
    } else if (result.view && result.check.kind === 'Matched' && stamp.current()) {
      // The bulb answered with its whole state. Nothing is left to confirm.
      const generation = this.generation
      this.grants.clear()
      this.waits = []
      return this.install(result.view, stamp, () => this.inView() && generation === this.generation)
    }
    const { check } = result
    const matched = !uncertain && check.kind === 'Matched'
    const ticket = matched && check.ticket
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
    if (this.group || !this.inView() || this.busy() || !this.canRead) return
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
        this.stopTimer()
        this.operating.set(true)
        this.exclusive.set(true)
        this.sending.set(true)
        this.changingLan.set(lan)
        const target = this.notice.target
        const previous = target?.text === this.message() ? target : undefined
        this.message.set(label + ' · Sending…')
        const stamp = new GrantStamp(this.mi)
        const result = await operation().catch((): WriteResult => ({ kind: 'Unknown' }))
        this.sending.set(false)
        this.changingLan.set(false)
        this.exclusive.set(false)
        this.operating.set(false)
        // The outcome belongs to this sign-in and device, even if the
        // inventory changed during the request. Grants belong to this row.
        const text = writeMessage(result)
        this.message.set([previous?.base, text && label + ' · ' + text].filter(Boolean).join(' '))
        if (previous) previous.text = this.message()
        if (!this.current()) return
        // LAN consumes only its own grant and alone receives a rotated view on
        // the original deadline. Property grants stay valid beside it.
        if (lan && stamp.current() && result.kind === 'Acknowledged' && 'check' in result) {
          const { check } = result
          if (
            !result.pending &&
            check.kind === 'Matched' &&
            check.ticket &&
            check.state.kind === 'Value' &&
            typeof check.state.value === 'boolean'
          ) {
            if (!this.wantsLan || !this.lanStamp) return this.forgetLan()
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
      !this.wantsLan ||
      (!this.info && !this.showLanOnCard) ||
      this.checkingLan() ||
      typeof lan.enabled !== 'boolean'
    )
      return
    this.send(
      'Yeelight LAN control',
      () => this.mi.setLight(this.device, 'Lan', lan.ticket, !lan.enabled),
      true
    )
  }

  // Look at the queue even before the next paint. Only the main light's
  // paired settings can make an otherwise identical value a mode change.
  pendingMode(field: Field) {
    const key =
      field.key === 'Temperature' ? 'Rgb' : field.key === 'Rgb' ? 'Temperature' : undefined
    const other = key && this.choices().get(key)
    if (!other || (other.superseded && !this.choices().has(field.key))) return
    const section = this.reported()?.sections.find((s) =>
      s.fields.some((f) => f.reported === field.reported)
    )
    return section?.fields.some((f) => f.key === key) ? other : undefined
  }

  settingBlocked(field: Field) {
    return (
      !!field.reported.control?.setting &&
      (this.busy() || this.stale() || !this.grants.has(field.key))
    )
  }

  // Show the choice at once and send it when this device is free. A newer
  // value for the same field replaces one that was not sent.
  write(field: Field, value: Value, intent: 'set' | 'recall' = 'set') {
    const snapshot = this.readings()
    const recall = intent === 'recall'
    const { key, hint } = field
    const { state, control } = field.row
    if (
      control?.setting &&
      control.domain.kind === 'Range' &&
      rangeValue(control.domain, String(value)) !== value
    )
      return
    const current = this.choices().get(key)
    const otherMode = this.pendingMode(field)
    if (
      this.locked() ||
      this.settingBlocked(field) ||
      (recall &&
        (this.busy() || this.stale() || this.local() !== 'Active' || !remembered(field))) ||
      !this.inView() ||
      snapshot?.kind !== 'Available' ||
      this.field(key)?.reported !== field.reported ||
      field.passive ||
      (field.scene && state.kind === 'Value' && value === state.value) ||
      !granted(field) ||
      state.kind !== 'Value' ||
      (current
        ? current.value === value && !(otherMode && current.superseded)
        : state.value === value && !remembered(field) && !otherMode)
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
        (hint === 'Power' && value === false) ||
        (modes.has(hint) && modes.has(other.hint)) ||
        choice?.requires.some((peer) => peer.key === key && peer.value !== value)
      if (choice && replaced) this.withdraw(next, { ...choice, superseded: true })
    }
    const sent = next.get(key)?.sent
    // The latest choice goes last, which also decides what the light shows.
    next.delete(key)
    const { reported } = field
    const sameValue = reported.state.kind === 'Value' && reported.state.value === value
    const returning =
      sameValue && sent === undefined && otherMode?.sent !== undefined
        ? { key: otherMode.key, value: otherMode.sent }
        : undefined
    if (returning || sent !== undefined || !sameValue || unshown(field))
      next.set(key, {
        key,
        label: shortcutLabel(field),
        setting: !!reported.control?.setting,
        requires: returning
          ? [returning]
          : (section?.fields ?? []).flatMap((peer) => {
              const state = peer.row.state
              return dependsOn(hint, peer.hint) && state.kind === 'Value'
                ? [{ key: peer.key, value: state.value }]
                : []
            }),
        recall: recall
          ? 'button'
          : returning || (remembered(field) && sameValue)
            ? 'preset'
            : undefined,
        value,
        sent,
        stamp: new GrantStamp(this.mi),
      })
    this.droppedNotice = ''
    this.message.set('')
    this.choices.set(next)
    // Release any action confirmation displaced by this write. Publish a
    // held report only after the choice exists so it can be reconciled.
    this.cancelEdit()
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
