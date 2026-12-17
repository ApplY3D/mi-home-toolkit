import { Component, DestroyRef, inject, input, linkedSignal, resource } from '@angular/core'
import { MiService } from '../mi.service'
import type {
  ActionRequest,
  ActionResult,
  Device,
  Reading,
  ReadingService,
  WriteResult,
} from '../types'
import { DeviceActionsComponent } from './device-actions.component'
import { PropertyControlComponent } from './property-control.component'

const units = new Map([
  ['percentage', '%'],
  ['%', '%'],
  ['celsius', ' °C'],
  ['fahrenheit', ' °F'],
  ['kelvin', ' K'],
  ['watt', ' W'],
  ['volt', ' V'],
  ['ampere', ' A'],
  ['lux', ' lx'],
  ['second', ' s'],
  ['minute', ' min'],
  ['minutes', ' min'],
  ['hour', ' h'],
])

const outcomes = {
  Busy: 'Device busy. Change was not sent.',
  Stale: 'Reading expired or changed. Change was not sent.',
  Invalid: 'Invalid value. Change was not sent.',
  Rejected: 'Cloud rejected the change.',
  Renewed: 'Session renewed. Outcome unknown. No retry.',
  Unknown: 'Outcome unknown. No retry.',
}

@Component({
  selector: 'app-device-readings',
  imports: [PropertyControlComponent, DeviceActionsComponent],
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
              <p role="status">A device request is in progress. Refresh in a moment.</p>
            }
            @case ('NoSpec') {
              <p role="status">No matching specification. Refresh to check for new releases.</p>
            }
            @case ('Unsupported') {
              <p role="status">No supported readable properties or actions for this device.</p>
            }
            @case ('Stale') {
              <p role="status">
                The device or its specification may be outdated. Refresh to check again.
              </p>
            }
            @case ('SpecUnavailable') {
              <p role="status">Specification unavailable. Refresh to retry.</p>
            }
            @case ('Renewed') {
              <p role="status">Session renewed. Refresh to request new readings.</p>
            }
            @case ('Available') {
              @if (hasReadings(result.services)) {
                <p class="text-xs">Cloud snapshot · Values may be cached</p>
              }
              @if (result.verifySpec) {
                <p role="status">Refresh readings to check the specification for controls.</p>
              }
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
                    @if (state.kind === 'Value' && property.control; as control) {
                      <dd class="col-span-2 mb-2">
                        <app-property-control
                          [label]="service.label + ' · ' + property.label"
                          [control]="control"
                          [reported]="state.value"
                          [unit]="suffix(property.unit)"
                          [blocked]="blocked()"
                          (apply)="write(service.siid, property, $event)"
                        />
                        @if (operation(); as op) {
                          @if (op.siid === service.siid && op.piid === property.piid) {
                            <p class="mt-1" role="status">
                              Requested {{ op.requested }}. {{ op.message }}
                              @if (op.refresh) {
                                Refresh readings before another change.
                              }
                            </p>
                          }
                        }
                      </dd>
                    }
                  }
                </dl>
                @if (service.actions?.length) {
                  <app-device-actions
                    [device]="device()"
                    [service]="service"
                    [blocked]="blocked()"
                    [sending]="
                      operation()?.busy && operation()?.siid === service.siid
                        ? operation()?.aiid
                        : undefined
                    "
                    (run)="invoke(service, $event, refreshButton)"
                  />
                }
              }
              @if (result.truncated) {
                <p role="status">
                  This device has more properties than can be read in one refresh.
                </p>
              }
            }
          }
        }
        @if (operation(); as op) {
          @if (op.aiid !== undefined) {
            <p role="status">
              {{ op.requested }}. {{ op.message }}
              @if (op.refresh) {
                Refresh before using controls again.
              }
            </p>
          }
        }
        <button
          #refreshButton
          type="button"
          class="btn btn-sm btn-outline mt-2 aria-disabled:opacity-60"
          [attr.aria-disabled]="readings.isLoading() || !!operation()?.busy"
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
  private destroyRef = inject(DestroyRef)
  operation = linkedSignal({
    source: this.device,
    computation: (): {
      siid: number
      piid?: number
      aiid?: number
      requested: string
      message: string
      busy: boolean
      refresh: boolean
    } | null => null,
  })

  hasReadings(services: ReadingService[]) {
    return services.some((service) => service.properties.length > 0)
  }

  blocked() {
    const op = this.operation()
    return this.readings.isLoading() || !!(op?.busy || op?.refresh)
  }

  readings = resource({
    params: () => (this.device().isOnline ? this.device() : undefined),
    loader: ({ params }) => {
      const refreshSpec = this.refreshSpecFor === params
      this.refreshSpecFor = undefined
      return this.mi.getReadings(params, refreshSpec)
    },
  })

  async invoke(service: ReadingService, request: ActionRequest, refreshButton: HTMLButtonElement) {
    if (this.destroyRef.destroyed || this.blocked()) return
    const snapshot = this.readings.value()
    const device = this.device()
    const { action, inputs } = request
    if (
      snapshot?.kind !== 'Available' ||
      !device.isOnline ||
      !snapshot.services.includes(service) ||
      !service.actions?.includes(action)
    )
      return

    const summary = inputs.map(({ value }, index) => {
      const { label, unit } = action.inputs[index]
      return label + ' ' + value + this.suffix(unit)
    })
    const requested = [service.label, action.label, ...summary].join(' · ')
    const op = {
      siid: service.siid,
      aiid: action.aiid,
      requested,
      busy: true,
      message: 'Sending…',
      refresh: false,
    }
    this.operation.set(op)
    const result = await this.mi
      .invokeAction(device, service.siid, request)
      .catch((): ActionResult => ({ kind: 'Unknown' }))
    if (
      this.destroyRef.destroyed ||
      this.device() !== device ||
      this.operation() !== op ||
      this.readings.value() !== snapshot
    )
      return

    const messages = {
      Busy: 'Device busy. Action was not sent.',
      Stale: 'This action expired or changed and was not sent.',
      Invalid: 'Invalid inputs. Action was not sent.',
      Rejected: 'Cloud rejected the action.',
      Renewed: outcomes.Renewed,
      Unknown: outcomes.Unknown,
      Pending: 'Cloud accepted the request as pending. Completion unverified.',
      Acknowledged: 'Cloud acknowledged the request. Completion unverified.',
    }
    const reload = result.kind === 'Acknowledged' || result.kind === 'Pending'
    this.operation.set({ ...op, busy: false, refresh: !reload, message: messages[result.kind] })
    // A relative change, track skip or gradual transition has no immediate
    // verifiable target. Replace the consumed view with one ordinary snapshot.
    if (reload) {
      const focused = document.activeElement
      if (focused !== refreshButton && refreshButton.parentElement?.contains(focused)) {
        refreshButton.focus()
      }
      this.readings.reload()
    }
  }

  async write(siid: number, property: Reading, value: boolean | number) {
    const { control, state, piid } = property
    if (this.blocked() || !control || state.kind !== 'Value' || value === state.value) return
    const snapshot = this.readings.value()
    const device = this.device()
    if (
      snapshot?.kind !== 'Available' ||
      !device.isOnline ||
      !snapshot.services.some((s) => s.siid === siid && s.properties.includes(property))
    )
      return
    const choice =
      control.domain.kind === 'Choice'
        ? control.domain.options.find((option) => option.value === value)?.label
        : null
    const requested = this.format(value, choice ?? null, property.unit)
    const request = { siid, piid, requested, busy: true, message: 'Sending…', refresh: false }
    this.operation.set(request)
    const result = await this.mi
      .setProperty(device, siid, piid, control.ticket, value)
      .catch((): WriteResult => ({ kind: 'Unknown' }))
    if (
      this.destroyRef.destroyed ||
      this.device() !== device ||
      this.operation() !== request ||
      this.readings.value() !== snapshot
    )
      return

    let refresh = true
    let message: string
    if (result.kind !== 'Acknowledged') {
      message = outcomes[result.kind]
    } else {
      const { check, pending } = result
      message = pending
        ? 'Cloud accepted the request as pending. '
        : 'Cloud acknowledged the request. '
      if (check.kind === 'Matched' || check.kind === 'Different') {
        const ticket = !pending && check.kind === 'Matched' ? check.ticket : undefined
        refresh = !ticket
        message +=
          check.kind === 'Matched'
            ? 'Cloud value matches.'
            : 'Cloud still reports a different value.'
        const next = {
          ...property,
          state: check.state,
          control: ticket ? { ...control, ticket } : control,
        }
        const services = snapshot.services.map((service) => {
          if (service.siid !== siid) return service
          return {
            ...service,
            properties: service.properties.map((p) => (p === property ? next : p)),
          }
        })
        this.readings.set({ ...snapshot, services })
      } else {
        message +=
          check.kind === 'Renewed'
            ? 'Session renewed during verification. Value unknown.'
            : 'Unable to verify the new value.'
      }
    }
    this.operation.set({ ...request, busy: false, refresh, message })
  }

  refresh() {
    if (this.readings.isLoading() || this.operation()?.busy) return
    this.operation.set(null)
    const snapshot = this.readings.hasValue() ? this.readings.value() : undefined
    if (
      snapshot?.kind === 'Stale' ||
      snapshot?.kind === 'SpecUnavailable' ||
      snapshot?.kind === 'NoSpec' ||
      (snapshot?.kind === 'Available' && snapshot.verifySpec)
    ) {
      this.refreshSpecFor = this.device()
    }
    this.readings.reload()
  }

  format(value: boolean | number | string, choice: string | null, unit: string | null) {
    const raw = value === '' ? '“”' : value
    let label = String(raw)
    if (choice?.trim()) label = `${choice} (${raw})`
    else if (typeof raw === 'boolean') label = raw ? 'On' : 'Off'
    return label + this.suffix(unit)
  }

  suffix(unit: string | null) {
    return !unit || unit === 'none' ? '' : (units.get(unit) ?? ` ${unit}`)
  }
}
