import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  viewChildren,
} from '@angular/core'
import { RouterLink } from '@angular/router'
import { DeviceComponent } from '../card/device.component'
import { MiService } from '../mi.service'
import { IconComponent } from '../icon/icon.component'
import { AuthService } from '../auth.service'
import { SetCountryDialogComponent } from '../dialogs/set-country-dialog/set-country-dialog.component'
import { injectQuery } from '@tanstack/angular-query-experimental'
import { ExecuteCommandDialogComponent } from '../dialogs/execute-command-dialog/execute-command-dialog.component'
import { Device } from '../types'

@Component({
  selector: 'app-device-list',
  providers: [MiService],
  template: `
    <div class="flex items-center justify-between p-4">
      <button type="button" class="btn" (click)="changeCountryDialogVisible.set(true)">
        Server location · {{ country() }}
      </button>
      <div class="flex gap-2">
        <a routerLink="/login" class="btn btn-ghost">
          @if (authService.currentAccount(); as account) {
            <span>••••{{ account.suffix }}</span>
          }
          Switch account
        </a>
        <button type="button" class="btn" (click)="authService.logout()">Sign out</button>
      </div>
    </div>
    @if (authService.notice(); as notice) {
      <div role="alert" class="alert alert-warning mx-4">
        {{ notice }}
        <button
          type="button"
          class="btn btn-sm btn-ghost"
          (click)="authService.notice.set('')"
        >
          Dismiss
        </button>
      </div>
    }
    @if (devicesQuery.isError()) {
      <div role="alert" class="alert alert-error mx-4">
        Unable to load devices. Check your connection and refresh.
      </div>
    }
    <div class="tooltip fixed right-4 bottom-4 z-1" data-tip="Refresh">
      <button
        class="btn btn-circle btn-outline"
        (click)="devicesQuery.refetch()"
        [disabled]="devicesQuery.isFetching()"
      >
        @if (devicesQuery.isFetching()) {
          <span class="loading loading-spinner loading-md"> </span>
        } @else {
          <app-icon class="w-6 h-6" icon="refresh" />
        }
      </button>
    </div>

    <div
      class="p-4 {{
        devicesQuery.isFetching() && 'pointer-events-none opacity-60'
      }}"
    >
      @for (device of devicesQuery.data(); track device.did) {
        <app-device
          class="mb-2"
          [device]="device"
          (executeCommand)="executeCommandForDevice.set(device)"
        ></app-device>
      } @empty {
        <div class="text-center text-gray-500">
          @if (devicesQuery.isFetching()) {
            Loading...
          } @else if (devicesQuery.isSuccess()) {
            No devices found for {{ country() }}.
          }
        </div>
      }
    </div>

    <app-set-country-dialog
      [(visible)]="changeCountryDialogVisible"
    />

    <app-execute-command-dialog
      [(device)]="executeCommandForDevice"
      (success)="invalidateDevice()"
    />
  `,
  styles: [``],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    RouterLink,
    DeviceComponent,
    IconComponent,
    SetCountryDialogComponent,
    ExecuteCommandDialogComponent,
  ],
})
class DeviceListComponent {
  executeCommandForDevice = signal<Device | null>(null)
  changeCountryDialogVisible = signal(false)

  miService = inject(MiService)
  authService = inject(AuthService)

  deviceComponents = viewChildren(DeviceComponent)

  devicesQuery = injectQuery(() => ({
    queryKey: ['devices', this.miService.sessionId],
    retry: false,
    networkMode: 'always',
    queryFn: () => this.miService.getDevices(),
    staleTime: 1000 * 60 * 10,
    structuralSharing: false,
  }))

  country = computed(() => {
    const country = this.authService.session()?.country
    return this.authService.countries().find(([id]) => id === country)?.[1]
  })

  invalidateDevice() {
    const did = this.executeCommandForDevice()?.did
    if (!did) return
    const index = this.devicesQuery.data()?.findIndex((d) => d.did === did)
    if (typeof index === 'number' && index >= 0) {
      this.deviceComponents().at(index)?.refreshDevice()
    }
  }
}

// Changing the session also tears down card state and any open RPC dialog.
@Component({
  imports: [DeviceListComponent],
  template: `
    @for (session of [auth.session()]; track session?.id) {
      @if (session) {
        <app-device-list />
      }
    }
  `,
})
export class DevicesPageComponent {
  auth = inject(AuthService)
}
