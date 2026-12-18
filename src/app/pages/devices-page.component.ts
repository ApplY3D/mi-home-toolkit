import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  signal,
  untracked,
  viewChild,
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
import { LanSetupDialogComponent } from '../dialogs/lan-setup/lan-setup-dialog.component'
import { supportsLan } from '../card/device-view'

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
        <div class="flex flex-wrap gap-2">
          @if (hasLan()) {
            <button
              #lanButton
              type="button"
              class="btn btn-sm h-9 bg-base-100"
              aria-haspopup="dialog"
              [disabled]="lanBlocked() || !!commands.pendingDevices().length"
              (click)="!lanBlocked() && lanRequested.set(true)"
            >
              <svg
                aria-hidden="true"
                class="size-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
              >
                <path d="M3 10.5 12 4l9 6.5M8 15.5a5.5 5.5 0 0 1 8 0M10.4 18.3a2 2 0 0 1 3.2 0" />
              </svg>
              LAN control
            </button>
          }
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
            [inert]="devicesQuery.isFetching() || lanOpen()"
            [device]="device"
            [manual]="lanOpen() || commands.pendingDevices().includes(device.did)"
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

    @if (lanOpen()) {
      <app-lan-setup [inventory]="lanDevices" (closed)="closeLan($event)" />
    }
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
    LanSetupDialogComponent,
    ExecuteCommandDialogComponent,
  ],
})
class DeviceListComponent {
  executeCommandForDevice = signal<Device | null>(null)
  changeCountryDialogVisible = signal(false)

  miService = inject(MiService)
  authService = inject(AuthService)

  deviceComponents = viewChildren(DeviceComponent)

  lanRequested = signal(this.authService.takeLanSetup(this.miService.sessionId))
  private lanButton = viewChild<ElementRef<HTMLButtonElement>>('lanButton')
  hasLan = computed(() =>
    this.deviceComponents().some((card) => {
      const device = card.currentDevice()
      return device && supportsLan(device)
    })
  )
  lanDevices = computed(() => {
    if (!this.lanRequested()) return []
    return this.deviceComponents().flatMap((card) => {
      const device = card.currentDevice()
      if (!device) return []
      // Respect known offline status on entry. A later session renewal
      // discards card readings, but doesn't replace the inventory.
      const offline = untracked(() => card.controls()?.readings()?.kind === 'Offline')
      return offline ? { ...device, isOnline: false } : device
    })
  })

  closeLan(changeServer: boolean) {
    if (!this.lanRequested()) return
    // A LAN read replaces that light's grant. Resume visible cards with
    // fresh views and leave offscreen cards to their normal visibility hook.
    for (const card of this.deviceComponents()) {
      const controls = card.controls()
      if (controls && supportsLan(controls.device) && controls.device.isOnline)
        controls.invalidate()
    }
    this.lanRequested.set(false)
    if (changeServer) this.changeCountryDialogVisible.set(true)
    else this.lanButton()?.nativeElement.focus()
  }

  onlineCount = computed(
    () => this.deviceComponents().filter((card) => card.currentDevice()?.isOnline).length
  )

  devicesQuery = injectQuery(() => ({
    queryKey: ['devices', this.miService.sessionId],
    retry: false,
    refetchOnWindowFocus: !this.lanRequested(),
    refetchOnReconnect: !this.lanRequested(),
    networkMode: 'always',
    queryFn: () => this.miService.getDevices(),
    staleTime: 1000 * 60 * 10,
    structuralSharing: false,
  }))

  // Only inventory refreshes replace the devices held by setup. Status
  // reads share its queue and can finish without changing the selection.
  private refreshingDevice = computed(() =>
    this.deviceComponents().some((card) => card.controls()?.refreshingDevice())
  )

  lanBlocked = computed(
    () =>
      !this.devicesQuery.isSuccess() ||
      this.devicesQuery.isFetching() ||
      this.changeCountryDialogVisible() ||
      !!this.executeCommandForDevice() ||
      this.refreshingDevice() ||
      this.deviceComponents().some((card) => card.panel())
  )

  lanOpen = computed(
    () =>
      this.lanRequested() &&
      this.devicesQuery.isSuccess() &&
      !this.changeCountryDialogVisible() &&
      !this.refreshingDevice()
  )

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
