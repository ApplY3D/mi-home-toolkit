import {
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
} from '@angular/core'
import { ChevronComponent, IconComponent } from '../icon/icon.component'
import { MiService } from '../mi.service'
import { platform } from '../platform/platform'
import { specUrl } from '../platform/spec-url'
import type { Readings } from '../types'
import type { DeviceControls } from './device-controls'
import { format } from './device-view'
import { LanControlComponent } from './lan-control.component'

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

// Only copy model codes and numeric firmware versions, even when Device info
// can display more. Never include report payloads, device names or identifiers.
const modelCode = /^(?=.*[a-z])[a-z0-9]{1,20}(?:\.[a-z0-9][a-z0-9_-]{0,19}){2}$/i
const firmwareVersion = /^v?\d{1,3}\.\d{1,3}\.\d{1,4}(?:_\d{1,6})?$/
const results = new Set<Readings['kind']>([
  'Available',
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
    const { pid, rssi } = this.device()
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
      services: view?.snapshot.services.filter((service) => service.properties.length) ?? [],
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
  summary = computed(() => {
    const card = this.card()
    const { model } = card.device
    const version = this.firmware()
    const report = card.readings()
    const available = report?.kind === 'Available' ? report : null
    const control = !platform.supportsLocalLights
      ? 'Browser (cloud only)'
      : card.lanOnly
        ? 'LAN only'
        : 'Auto'
    let route = 'Unknown'
    if (available) {
      if (available.local === 'Active' && platform.supportsLocalLights) route = 'Local (miIO)'
      else if (!card.lanOnly && available.local === 'Standby')
        route = 'Xiaomi Cloud (local unavailable)'
      else if (!card.lanOnly && available.local === undefined) route = 'Xiaomi Cloud'
    }
    const lines = [
      `Model: ${typeof model === 'string' && modelCode.test(model) ? model : 'Unknown'}`,
    ]
    if (version && firmwareVersion.test(version)) lines.push(`Firmware: ${version}`)
    lines.push(
      `Control: ${control}`,
      `Last route: ${route}`,
      `Result: ${report && results.has(report.kind) ? report.kind : 'Unknown'}`
    )
    if (card.stale()) lines.push('Settings: Stale')
    if (available?.verifySpec === true) lines.push('Spec: Unverified')
    if (available?.truncated === true) lines.push('Truncated: Yes')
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

  references(ids: number[] | null) {
    return ids === null ? 'Unspecified' : ids.join(', ') || 'None'
  }
}
