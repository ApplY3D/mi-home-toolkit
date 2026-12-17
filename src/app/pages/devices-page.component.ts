import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  viewChildren,
} from '@angular/core'
import { RouterLink } from '@angular/router'
import { ReadQueue } from '../card/read-queue'
import { DeviceComponent } from '../card/device.component'
import { MiService } from '../mi.service'
import { ChevronComponent, IconComponent } from '../icon/icon.component'
import { AuthService } from '../auth.service'
import { SetCountryDialogComponent } from '../dialogs/set-country-dialog/set-country-dialog.component'
import { injectQuery } from '@tanstack/angular-query-experimental'
import { ExecuteCommandDialogComponent } from '../dialogs/execute-command-dialog/execute-command-dialog.component'
import { Device } from '../types'

@Component({
  selector: 'app-device-list',
  providers: [MiService, ReadQueue],
  template: `
    <header class="border-b border-base-content/10 bg-base-100">
      <div class="mx-auto flex max-w-7xl flex-wrap items-center gap-1 px-3 py-2 sm:px-5">
        <button
          type="button"
          class="btn btn-sm btn-ghost h-auto min-h-9 max-w-full px-2 whitespace-normal wrap-anywhere"
          aria-haspopup="dialog"
          (click)="changeCountryDialogVisible.set(true)"
        >
          <svg
            aria-hidden="true"
            class="size-4 shrink-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
          >
            <circle cx="12" cy="12" r="9" />
            <ellipse cx="12" cy="12" rx="4" ry="9" />
            <path d="M3 12h18" />
          </svg>
          Server · {{ country() }}
          <app-chevron />
        </button>
        <nav aria-label="Account" class="flex max-w-full flex-wrap items-center gap-1 sm:ml-auto">
          <a
            routerLink="/login"
            class="btn btn-sm btn-ghost h-auto min-h-9 max-w-full flex-wrap px-2 whitespace-normal"
          >
            @if (authService.currentAccount(); as account) {
              <span class="font-normal tabular-nums">••••{{ account.suffix }}</span>
            }
            Switch account
          </a>
          <button type="button" class="btn btn-sm h-9" (click)="authService.logout()">
            Sign out
          </button>
        </nav>
      </div>
    </header>

    <main class="mx-auto max-w-7xl space-y-3 p-3 sm:p-5">
      <div class="flex flex-wrap items-center gap-2">
        <div class="flex grow flex-wrap items-baseline gap-x-2">
          <h1 class="text-xl font-semibold">Devices</h1>
          @if (deviceComponents().length) {
            <span role="status" class="text-sm tabular-nums text-base-content/75">
              {{ onlineCount() }} of {{ deviceComponents().length }} online
            </span>
          }
        </div>
        <button
          type="button"
          class="btn btn-sm h-9 bg-base-100 aria-disabled:text-base-content/60"
          aria-label="Refresh devices"
          [attr.aria-disabled]="devicesQuery.isFetching()"
          [attr.aria-busy]="devicesQuery.isFetching()"
          (click)="!devicesQuery.isFetching() && devicesQuery.refetch()"
        >
          @if (devicesQuery.isFetching()) {
            <span class="loading loading-spinner size-5"></span>
          } @else {
            <app-icon class="size-5" icon="refresh" />
          }
          Refresh
        </button>
      </div>
      @if (authService.notice(); as notice) {
        <div role="alert" class="alert alert-warning wrap-anywhere">
          {{ notice }}
          <button type="button" class="btn btn-sm" (click)="authService.notice.set('')">
            Dismiss
          </button>
        </div>
      }
      @if (devicesQuery.isError()) {
        <div role="alert" class="alert alert-error">
          Unable to load devices. Check your connection and refresh.
        </div>
      }
      <div class="device-grid" [attr.aria-busy]="devicesQuery.isFetching()">
        @for (device of devicesQuery.data(); track device.did) {
          <app-device
            class="min-w-0"
            [inert]="devicesQuery.isFetching()"
            [device]="device"
            [manual]="commands.pendingDevices().includes(device.did)"
            (executeCommand)="executeCommandForDevice.set($event)"
          />
        } @empty {
          <div role="status" class="col-span-full py-12 text-center">
            @if (devicesQuery.isFetching()) {
              Loading devices…
            } @else if (devicesQuery.isSuccess()) {
              No devices found for {{ country() }}.
            }
          </div>
        }
      </div>
    </main>

    <app-set-country-dialog [(visible)]="changeCountryDialogVisible" />

    <app-execute-command-dialog
      #commands
      [services]="commandCard()?.controls()?.view()?.snapshot?.services"
      [blocked]="
        devicesQuery.isFetching() || !commandCard() || !!commandCard()?.controls()?.working()
      "
      [(device)]="executeCommandForDevice"
      (started)="commandCard()?.controls()?.invalidate()"
      (completed)="commandCard()?.refreshDevice(true)"
    />
  `,
  host: { class: 'block min-h-dvh bg-base-200' },
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    RouterLink,
    DeviceComponent,
    IconComponent,
    ChevronComponent,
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

  onlineCount = computed(
    () => this.deviceComponents().filter((card) => card.currentDevice()?.isOnline).length
  )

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
    return this.authService.countryName(country ?? '')
  })

  // Only the card that opened this draft may receive its refresh.
  commandCard = computed(() => {
    const device = this.executeCommandForDevice()
    return device && this.deviceComponents().find((card) => card.currentDevice() === device)
  })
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
