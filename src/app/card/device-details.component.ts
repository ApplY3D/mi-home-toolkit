import {
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
  untracked,
} from '@angular/core'
import { ChevronComponent, IconComponent } from '../icon/icon.component'
import { MiService } from '../mi.service'
import { platform } from '../platform/platform'
import { specUrl } from '../platform/spec-url'
import type { Readings, ReadingService } from '../types'
import type { DeviceControls } from './device-controls'
import { answersAtHome, format } from './device-view'
import { LanControlComponent } from './lan-control.component'

// Never mutate the card snapshot or transfer controls from display-only rows.
function mergeReadings(initial: ReadingService[], extra: ReadingService[]) {
  let added = 0
  const services: ReadingService[] = []
  for (const batch of [initial, extra]) {
    for (const { siid, label, properties } of batch) {
      if (!properties.length) continue
      let service = services.find((s) => s.siid === siid)
      if (!service) {
        service = { siid, label, properties: [] }
        services.push(service)
      }
      for (const row of properties) {
        if (service.properties.some((p) => p.piid === row.piid)) continue
        if (batch === initial) service.properties.push(row)
        else {
          service.properties.push({ ...row, control: undefined })
          added++
        }
      }
    }
  }
  return { services, added }
}

const flags = ['read', 'write', 'notify']
export function accessKey(access: string[] | undefined) {
  if (!Array.isArray(access) || access.some((flag) => !flags.includes(flag)))
    return { letters: '???', name: 'Unknown access' }
  const present = flags.filter((flag) => access.includes(flag))
  return {
    letters: flags.map((flag) => (access.includes(flag) ? flag[0].toUpperCase() : '·')).join(''),
    name: present.join(', ') || 'No access listed',
  }
}

// Diagnostics contain only fixed labels and counts, never inventory or report strings.
function count(value?: number) {
  return value && Number.isSafeInteger(value) && value > 0 ? value : 0
}

const results = new Set<Readings['kind']>([
  'Available',
  'ReadFailed',
  'Busy',
  'NoSpec',
  'Unsupported',
  'Offline',
  'Stale',
  'SpecUnavailable',
  'Renewed',
  'LanOnly',
])

@Component({
  selector: 'app-device-details',
  host: { class: 'contents' },
  imports: [ChevronComponent, IconComponent, LanControlComponent],
  templateUrl: './device-details.component.html',
})
export class DeviceDetailsComponent {
  card = input.required<DeviceControls>()
  spinning = input(false)
  raw = output()
  device = computed(() => this.card().device)
  firmware = computed(() => {
    const version = this.device().extra?.['fw_version']
    return typeof version === 'string' && /^v?\d[\w.+-]{0,47}$/.test(version) ? version : null
  })
  signalStrength = computed(() => {
    if (!this.device().isOnline || this.card().cloudOffline()) return null
    const { pid, rssi } = this.device()
    if (rssi === undefined) return null
    return pid === '0' && Number.isInteger(rssi) && rssi >= -127 && rssi < 0 ? rssi : null
  })
  url = computed(() => specUrl(this.device().model))
  openSpec = platform.openSpec
  specLink = signal<'idle' | 'opening' | 'slow' | 'failed'>('idle')
  private slow?: ReturnType<typeof setTimeout>
  private destroy = inject(DestroyRef)
  report = computed(() => {
    const view = this.card().reported()
    return {
      ...mergeReadings(view?.snapshot.services ?? [], this.extra()),
      lights:
        view?.sections
          .map(({ id, name, fields }) => ({
            id,
            name,
            fields: fields.filter((field) => field.service === undefined),
          }))
          .filter((section) => section.fields.length) ?? [],
    }
  })
  format = format
  accessKey = accessKey
  copyStatus = signal('')
  statusRead = computed(() => {
    const card = this.card()
    if (card.local() === 'Active' && card.answered()) return 'Local (miIO)'
    // A missed local check already explains the cloud skip under Local access.
    if (
      !card.device.isOnline &&
      !card.lanOnly &&
      !card.missedOffline() &&
      (!card.canRead || card.readings()?.kind === 'Offline')
    )
      return 'Cloud check skipped (listed offline)'
    return card.status()
  })
  localNote = computed(() => {
    const card = this.card()
    if (!platform.supportsLocalLights || card.group) return ''
    if (card.local() === 'Active')
      return card.device.isOnline
        ? ''
        : 'The device answered directly on this network even though Xiaomi lists it as offline.'
    if (card.missedOffline()) {
      const reason =
        card.local() === 'Cooldown'
          ? 'The local check was paused after a failed attempt.'
          : 'The device did not answer at its last known address.'
      return (
        reason +
        (card.lanOnly
          ? ' LAN only skips cloud checks.'
          : ' Xiaomi lists it as offline, so the app skipped the cloud check.') +
        ' Use Refresh on this device’s card to try again. If you no longer own it, remove it in Mi Home.'
      )
    }
    if (card.local() === 'Standby' && card.answered())
      return 'Local read failed. Xiaomi Cloud supplied the readings.'
    if (card.localIssue()) return card.localIssue()
    if (!answersAtHome(card.device)) return 'Not eligible for local control.'
    if (card.readings()?.kind === 'LanOnly')
      return 'Local access unavailable. Refresh the device list.'
    return 'Eligible for a local check.'
  })
  private coverage = computed(() => {
    const data = this.card().readings()
    return data?.kind === 'Available' || data?.kind === 'Offline' ? data : null
  })
  omitted = computed(() => count(this.coverage()?.omitted))
  omittedText = computed(() => {
    const data = this.coverage()
    return data?.kind === 'Available' && data.local === 'Active'
      ? Math.min(this.omitted(), count(data.omittedText))
      : 0
  })
  overLimit = computed(() => this.omitted() - this.omittedText())
  private eligible = computed(
    () =>
      platform.supportsLocalLights &&
      this.card().lanOnly &&
      this.card().local() === 'Active' &&
      !this.card().reported()?.snapshot.verifySpec &&
      !this.card().cloudOffline() &&
      !this.card().stale() &&
      !!this.device().rowRef &&
      answersAtHome(this.device()) &&
      this.overLimit() > 0
  )
  // Keep supplemental values and their read time across polls of the same
  // plan. Only an expansion or manual refresh asks for another pass.
  private request = linkedSignal({
    source: () => [this.card(), this.mi.auth.session()],
    computation: (): HTMLDetailsElement | null => null,
  })
  private plan = computed(() =>
    JSON.stringify(
      this.card()
        .reported()
        ?.snapshot.services.map((s) => [s.siid, ...s.properties.map((p) => p.piid)])
    )
  )
  extraTime = signal('')
  private extra = linkedSignal({
    source: () => [
      this.card(),
      this.plan(),
      this.overLimit(),
      this.mi.auth.session(),
      this.eligible(),
    ],
    computation: (): ReadingService[] => [],
  })
  loading = signal(false)
  remaining = computed(() => Math.max(0, this.overLimit() - this.report().added))
  skipped = computed(() => (this.eligible() ? 0 : this.overLimit()))

  constructor() {
    afterRenderEffect(() => {
      const panel = this.request()
      if (!panel || this.loading() || this.card().busy() || this.card().checkingLan()) return
      untracked(() => {
        this.request.set(null)
        if (panel.open && this.eligible()) this.load(panel, 0)
      })
    })
  }

  toggleReport(panel: HTMLDetailsElement) {
    this.extraTime.set('')
    this.extra.set([])
    this.request.set(panel.open ? panel : null)
  }

  refreshReport(panel: HTMLDetailsElement) {
    if (this.card().busy()) return
    this.toggleReport(panel)
    this.card().refresh('manual')
  }

  private load(panel: HTMLDetailsElement, page: number, previousFailed = false) {
    const previous = this.extra()
    this.loading.set(true)
    const started = this.card().readOmitted(page, (rows) => {
      this.loading.set(false)
      if (this.destroy.destroyed || !panel.open || this.extra() !== previous) return
      if (rows?.length) {
        this.extra.set([...previous, ...rows])
        this.extraTime.set(new Date().toLocaleTimeString())
        if (rows.some((s) => s.properties.some((row) => row.state.kind === 'Offline'))) return
      } else if (previousFailed) return
      // Skip one bad batch, but stop probing a device that stopped answering.
      if ((page + 1) * 6 < this.overLimit()) this.load(panel, page + 1, !rows?.length)
    })
    if (!started) this.loading.set(false)
  }

  unavailable = computed(() => count(this.coverage()?.unavailableActions))
  summary = computed(() => {
    const card = this.card()
    const report = card.readings()
    const available = report?.kind === 'Available' ? report : null
    const control = !platform.supportsLocalLights
      ? 'Browser (cloud only)'
      : card.lanOnly
        ? 'LAN only'
        : 'Auto'
    const lines = [`Control: ${control}`]
    if (card.answered()) {
      if (available?.local === 'Active' && platform.supportsLocalLights)
        lines.push('Last route: Local (miIO)')
      else if (!card.lanOnly) lines.push('Last route: Xiaomi Cloud')
    }
    const result =
      report === null
        ? 'ReadFailed'
        : !report
          ? this.statusRead()
          : results.has(report.kind)
            ? report.kind
            : 'Unknown'
    lines.push(`Result: ${result}`)
    if (card.localIssue()) lines.push(card.localIssue())
    if (available && !card.answered()) lines.push(card.status())
    if (available?.batchFailed)
      lines.push(available.local === 'Active' ? 'Local read incomplete' : 'Cloud batch failed')
    if (available && card.cloudOffline()) lines.push('Offline fields')
    if (card.stale()) lines.push('Settings: Stale')
    if (available?.verifySpec === true) lines.push('Spec: Unverified')
    const omitted = this.remaining() + this.omittedText()
    if (omitted) lines.push(`Omitted fields: ${omitted}`)
    else if (!this.omitted() && available?.truncated === true) lines.push('Truncated: Yes')
    if (this.omittedText()) lines.push(`Text fields omitted: ${this.omittedText()}`)
    if (this.unavailable()) lines.push(`Unavailable actions: ${this.unavailable()}`)
    return lines.join('\n')
  })
  summaryCopy = linkedSignal({
    source: () => [this.card(), this.summary()],
    computation: (): { message: string } | null => null,
  })
  inspect = signal(false)
  mi = inject(MiService)
  token = linkedSignal({
    source: () => [this.card(), this.mi.auth.session()],
    computation: (): { value?: string; failed?: boolean } | null => null,
  })

  async toggleToken() {
    if (this.token() && !this.token()?.failed) {
      this.token.set(null)
      return
    }
    const request = {}
    this.token.set(request)
    const device = this.device()
    // Browser devices already carry their token. Desktop requests just this row.
    let value = device.token
    if (!value) {
      try {
        value = (await this.mi.revealToken(device)) ?? ''
      } catch {
        value = ''
      }
    }
    if (!this.destroy.destroyed && this.token() === request) {
      this.token.set(value ? { value } : { failed: true })
    }
  }

  spec = resource({
    params: () => (this.inspect() ? this.device() : undefined),
    loader: ({ params, previous }) =>
      this.mi.getSpec(params, previous.status === 'resolved' || previous.status === 'error'),
  })

  async showSpec(event: MouseEvent) {
    const state = this.specLink()
    if (!this.openSpec || state === 'opening' || state === 'slow' || event.detail > 1) return
    this.specLink.set('opening')
    // Show progress only when the system is slow to hand the link over.
    this.slow = setTimeout(() => this.specLink.set('slow'), 600)
    let result: 'idle' | 'failed' = 'idle'
    try {
      await this.openSpec(this.device().model)
    } catch {
      result = 'failed'
    }
    clearTimeout(this.slow)
    // A closed panel ignores the late outcome.
    if (!this.destroy.destroyed) this.specLink.set(result)
  }

  ngOnInit() {
    this.card().showInfo(true)
  }

  ngOnDestroy() {
    this.token.set(null)
    this.card().showInfo(false)
    clearTimeout(this.slow)
  }

  async copyIp() {
    try {
      await navigator.clipboard.writeText(this.device().localip)
      this.copyStatus.set('Copied')
    } catch {
      this.copyStatus.set('Select the address to copy it.')
    }
  }

  async copySummary(preview: string) {
    if (preview !== this.summary()) return
    const request = { message: 'Copying…' }
    this.summaryCopy.set(request)
    let message = 'Summary copied'
    try {
      await navigator.clipboard.writeText(preview)
    } catch {
      message = 'Select the summary and copy it manually.'
    }
    if (!this.destroy.destroyed && this.summaryCopy() === request) this.summaryCopy.set({ message })
  }

  actionAvailable(siid: number, aiid: number) {
    const card = this.card()
    return (
      !card.stale() &&
      card
        .reported()
        ?.actions.some(
          (service) =>
            service.siid === siid && service.actions?.some((a) => a.aiid === aiid && !!a.ticket)
        )
    )
  }

  references(ids: number[] | null) {
    return ids === null ? 'Unspecified' : ids.join(', ') || 'None'
  }
}
