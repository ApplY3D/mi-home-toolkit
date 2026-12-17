import { Component, inject, input, resource } from '@angular/core'
import { MiService } from '../mi.service'
import type { Device } from '../types'

const units = new Map([
  ['percentage', '%'], ['%', '%'], ['celsius', ' °C'], ['fahrenheit', ' °F'],
  ['watt', ' W'], ['volt', ' V'], ['ampere', ' A'], ['lux', ' lx'],
  ['second', ' s'], ['minute', ' min'], ['hour', ' h'],
])

@Component({
  selector: 'app-device-readings',
  template: `
    <section aria-label="Device readings" class="text-sm wrap-anywhere">
      @if (!device().isOnline) {
        <p role="status">Device offline. Refresh the device when it reconnects.</p>
      } @else {
        @if (readings.isLoading()) {
          <p role="status">Loading readings…</p>
        } @else if (readings.error()) {
          <p role="alert">Readings unavailable. Check your connection or refresh the device.</p>
        } @else if (readings.value(); as result) {
          @switch (result.kind) {
            @case ('Offline') {
              <p role="status">Device offline. Refresh the device when it reconnects.</p>
            }
            @case ('Busy') {
              <p role="status">Other devices are loading. Refresh in a moment.</p>
            }
            @case ('NoSpec') {
              <p role="status">No matching specification. Refresh to check for new releases.</p>
            }
            @case ('Unsupported') {
              <p role="status">No supported readable properties for this device.</p>
            }
            @case ('Stale') {
              <p role="status">The device or its specification may be outdated. Refresh to check again.</p>
            }
            @case ('SpecUnavailable') {
              <p role="status">Specification unavailable. Refresh to retry.</p>
            }
            @case ('Renewed') {
              <p role="status">Session renewed. Refresh to request new readings.</p>
            }
            @case ('Available') {
              <p class="text-xs">Cloud snapshot · Refresh for new values</p>
              @for (service of result.services; track service.siid) {
                <h3 class="mt-2 font-semibold">{{ service.label }}</h3>
                <dl class="grid grid-cols-2 gap-x-3 gap-y-1">
                  @for (property of service.properties; track property.piid) {
                    <dt>{{ property.label }}</dt>
                    <dd class="text-end">
                      @let state = property.state;
                      @if (state.kind === 'Value') {
                        {{ format(state.value, state.choice, property.unit) }}
                      } @else {
                        <span class="italic">{{ state.kind }}</span>
                      }
                    </dd>
                  }
                </dl>
              }
              @if (result.truncated) {
                <p role="status">This device has more properties than can be read in one refresh.</p>
              }
            }
          }
        }
        <button
          type="button"
          class="btn btn-sm btn-outline mt-2 aria-disabled:opacity-60"
          [attr.aria-disabled]="readings.isLoading()"
          [attr.aria-busy]="readings.isLoading()"
          (click)="refresh()"
        >
          Refresh readings
        </button>
      }
    </section>
  `,
})
export class DeviceReadingsComponent {
  device = input.required<Device>()
  private mi = inject(MiService)
  private refreshSpecFor?: Device

  readings = resource({
    params: () => this.device().isOnline ? this.device() : undefined,
    loader: ({ params }) => {
      const refreshSpec = this.refreshSpecFor === params
      this.refreshSpecFor = undefined
      return this.mi.getReadings(params, refreshSpec)
    },
  })

  refresh() {
    if (this.readings.isLoading()) return
    const kind = this.readings.hasValue() ? this.readings.value().kind : undefined
    if (kind === 'Stale' || kind === 'SpecUnavailable' || kind === 'NoSpec') {
      this.refreshSpecFor = this.device()
    }
    this.readings.reload()
  }

  format(value: boolean | number | string, choice: string | null, unit: string | null) {
    const raw = value === '' ? '“”' : value
    let label = String(raw)
    if (choice?.trim()) label = `${choice} (${raw})`
    else if (typeof raw === 'boolean') label = raw ? 'On' : 'Off'
    if (!unit || unit === 'none') return label
    return `${label}${units.get(unit) ?? ` ${unit}`}`
  }
}
