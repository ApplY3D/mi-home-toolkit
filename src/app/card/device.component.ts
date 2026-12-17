import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core'
import { Device } from '../types'
import { DeviceReadingsComponent } from './device-readings.component'
import { DeviceDetailsComponent } from './device-details.component'
import { CommonModule } from '@angular/common'
import { deviceToImageMap } from '../constants'
import { IconComponent } from '../icon/icon.component'
import { MiService } from '../mi.service'
import { FormsModule } from '@angular/forms'
import { injectQuery } from '@tanstack/angular-query-experimental'

@Component({
  selector: 'app-device',
  template: `
    @if (unavailable()) {
      <p role="alert" class="text-error">Device unavailable. Refresh the device list.</p>
    } @else if (deviceComputed(); as device) {
      <div
        class="card min-[550px]:card-side bg-base-100 shadow-xl"
        [class.pointer-events-none]="deviceQuery.isFetching()"
        [class.opacity-60]="deviceQuery.isFetching()"
      >
        <figure class="shrink-0" [ngClass]="{ 'opacity-40': !device.isOnline }">
          <img
            class="!object-contain"
            style="width: 168px;"
            [src]="deviceImage()"
          />
          <div class="absolute left-4 top-4 w-6! h-6!">
            @if (device.isOnline) {
              <app-icon icon="wifi" class="w-6 h-6" />
            } @else {
              <app-icon icon="wifi_off" class="w-6 h-6" />
            }
          </div>
        </figure>
        <div class="card-body min-w-0">
          <h2 class="card-title flex-wrap">
            <span class="wrap-anywhere">{{ device.name }}</span>
            <span class="badge badge-sm" [class.badge-success]="device.isOnline">
              {{ device.isOnline ? 'Online' : 'Offline' }}
            </span>

            <div class="tooltip self-start" data-tip="Refresh">
              <button
                aria-label="Refresh device"
                (click)="refreshDevice()"
                class="btn btn-sm btn-circle btn-outline"
              >
                <app-icon class="w-5 h-5" icon="refresh" />
              </button>
            </div>

            <div class="tooltip self-start" data-tip="Execute command">
              @if (device.isOnline) {
                <button
                  aria-label="Execute command"
                  (click)="executeCommand.emit()"
                  class="btn btn-sm btn-circle btn-outline"
                >
                  <app-icon class="w-5 h-5" icon="terminal" />
                </button>
              }
            </div>
          </h2>
          @if ((source() === 'query' && deviceQuery.isError()) || lanModeError()) {
            <p role="alert" class="text-error">Device request failed. Refresh to check its status.</p>
          }
          @if (lanModeAvailable()) {
            <label
              class="label cursor-pointer justify-start text-inherit"
              (click)="lanModeChange()"
            >
              LAN Control

              @if (lanModeLoading()) {
                <span class="loading loading-spinner loading-md"></span>
              } @else {
                <input
                  [ngModel]="lanMode()"
                  type="checkbox"
                  checked="checked"
                  class="toggle"
                />
              }
            </label>
          }
          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="btn btn-sm btn-outline"
              [attr.aria-expanded]="panel() === 'readings'"
              (click)="panel.set(panel() === 'readings' ? null : 'readings')"
            >
              Readings &amp; actions
            </button>
            <button
              type="button"
              class="btn btn-sm btn-ghost"
              [attr.aria-expanded]="panel() === 'details'"
              (click)="panel.set(panel() === 'details' ? null : 'details')"
            >
              Details
            </button>
          </div>
          @if (panel() === 'readings') {
            <app-device-readings [device]="device" />
          } @else if (panel() === 'details') {
            <app-device-details [device]="device" />
          }
        </div>
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [CommonModule, IconComponent, FormsModule, DeviceDetailsComponent, DeviceReadingsComponent],
})
export class DeviceComponent {
  miService = inject(MiService)

  executeCommand = output()

  device = input.required<Device>()
  deviceQuery = injectQuery(() => {
    const device = this.device()
    return {
      queryFn: () => this.miService.getDevice(device.did),
      queryKey: ['device', this.miService.sessionId, device.did],
      retry: false,
      networkMode: 'always',
      initialData: device,
      enabled: false,
      structuralSharing: false,
    }
  })
  source = signal<'input' | 'query'>('input')
  inputSourceEffect = effect(() => {
    this.device()
    this.source.set('input')
  })
  unavailable = computed(
    () => this.source() === 'query' && this.deviceQuery.data() === null
  )
  deviceComputed = computed(() =>
    this.source() === 'input' ? this.device() : this.deviceQuery.data() ?? this.device()
  )
  // Destroy the disclosure (including its token and pending spec view)
  // whenever the list or a card refresh replaces the device.
  panel = linkedSignal({
    source: this.deviceComputed,
    computation: (): 'details' | 'readings' | null => null,
  })

  async refreshDevice() {
    const device = this.device()
    await this.deviceQuery.refetch()
    if (this.device() === device) this.source.set('query')
  }

  deviceImage = computed(() =>
    deviceToImageMap.get(this.deviceComputed().model)
  )

  lanMode = signal(false)
  lanModeAvailable = computed(
    () =>
      !this.unavailable() &&
      this.deviceComputed().isOnline &&
      this.deviceComputed().model.startsWith('yeelink.light')
  )
  lanModeError = signal(false)
  lanModeLoading = signal(false)
  lanModeEffect = effect(() => {
    const device = this.deviceComputed()
    const lanModeLoading = untracked(() => this.lanModeLoading())
    const lanModeAvailable = this.lanModeAvailable()
    if (lanModeAvailable && !lanModeLoading) {
      this.lanModeLoading.set(true)
      this.lanModeError.set(false)
      this.miService
        .getProp({ did: device.did, name: ['lan_ctrl'] })
        .then((res) => this.lanMode.set(Array.isArray(res) && res[0] === '1'))
        .catch(() => this.lanModeError.set(true))
        .finally(() => this.lanModeLoading.set(false))
    }
  })
  lanModeChange() {
    const lanModeLoading = this.lanModeLoading()
    if (lanModeLoading) return
    this.lanModeLoading.set(true)
    this.lanModeError.set(false)
    const device = this.deviceComputed()
    const lanMode = this.lanMode()
    this.miService
      .setProp({
        did: device.did,
        name: 'cfg_lan_ctrl',
        value: lanMode ? '0' : '1',
      })
      .then(() => this.lanMode.set(!lanMode))
      .catch(() => this.lanModeError.set(true))
      .finally(() => this.lanModeLoading.set(false))
  }
}
