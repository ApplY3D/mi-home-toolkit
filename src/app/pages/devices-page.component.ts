import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  linkedSignal,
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
import { SettingsDialogComponent } from '../dialogs/settings-dialog/settings-dialog.component'
import { injectQuery } from '@tanstack/angular-query-experimental'
import { ExecuteCommandDialogComponent } from '../dialogs/execute-command-dialog/execute-command-dialog.component'
import { Device } from '../types'
import { LanSetupDialogComponent } from '../dialogs/lan-setup/lan-setup-dialog.component'
import { supportsLan } from '../card/device-view'
import { ReleaseChecks } from '../platform/release-checks'

@Component({
  selector: 'app-device-list',
  providers: [MiService, ReadQueue],
  template: `
    <header class="border-b border-base-content/10 bg-base-100">
      <div class="mx-auto flex max-w-7xl flex-wrap items-center gap-1 px-3 py-2 sm:px-5">
        <button
          type="button"
          class="btn btn-ghost"
          aria-haspopup="dialog"
          (click)="server.set('header')"
        >
          <app-icon icon="server" class="size-4 shrink-0" />
          Server · {{ country() }}
          <app-chevron />
        </button>
        @let settingsLabel = updates.available() ? 'Settings · Update available' : 'Settings';
        <button
          #settingsButton
          type="button"
          class="icon-button relative ml-auto sm:ml-0"
          [attr.aria-label]="settingsLabel"
          [title]="settingsLabel"
          aria-haspopup="dialog"
          (click)="settingsVisible.set(true)"
        >
          <app-icon icon="settings" class="size-[18px]" />
          @if (updates.available()) {
            <svg
              aria-hidden="true"
              class="absolute right-0 top-0 max-h-3.5 max-w-3.5 text-primary"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.75"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M8 2v8m-3-3 3 3 3-3M2 11v2h12v-2" />
            </svg>
          }
        </button>
        <nav aria-label="Account" class="flex max-w-full flex-wrap items-center gap-1 sm:ml-auto">
          <a routerLink="/login" class="btn btn-ghost flex-wrap">
            @if (authService.currentAccount(); as account) {
              <span class="font-normal tabular-nums">{{ account.mask }}</span>
            }
            Switch account
          </a>
          <button type="button" class="btn" (click)="authService.logout()">Sign out</button>
        </nav>
      </div>
    </header>

    <main class="mx-auto max-w-7xl space-y-3 p-3 sm:p-5">
      <div class="flex flex-wrap items-center gap-2">
        <div class="flex grow flex-wrap items-baseline gap-x-2">
          <h1 class="text-xl font-semibold">Devices</h1>
          @if (deviceComponents().length) {
            <span role="status" class="text-sm tabular-nums text-base-content/75">
              {{
                authService.lanOnly()
                  ? 'LAN only'
                  : onlineCount() + ' of ' + deviceComponents().length + ' online'
              }}
            </span>
          }
        </div>
        @if (devices().length) {
          <div class="relative order-last w-full sm:order-none sm:w-64">
            <input
              #search
              type="search"
              class="input pl-9 [&::-webkit-search-cancel-button]:hidden"
              [class.pr-11]="!!query()"
              placeholder="Name, model, IP, ID"
              aria-label="Search devices"
              autocomplete="off"
              spellcheck="false"
              [value]="query()"
              (input)="query.set(search.value)"
              (keydown.escape)="query.set('')"
            />
            <svg
              aria-hidden="true"
              class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-base-content/75"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
            >
              <circle cx="10" cy="10" r="7" />
              <path d="m15 15 6 6" />
            </svg>
            @if (query()) {
              <button
                type="button"
                class="icon-button absolute inset-y-0 right-0"
                aria-label="Clear search"
                (click)="query.set(''); search.focus()"
              >
                <span aria-hidden="true">✕</span>
              </button>
            }
          </div>
        }
        <button
          type="button"
          class="btn"
          aria-label="Refresh devices"
          [attr.aria-disabled]="devicesQuery.isFetching()"
          [attr.aria-busy]="devicesQuery.isFetching()"
          (click)="!devicesQuery.isFetching() && devicesQuery.refetch()"
        >
          @if (devicesQuery.isFetching()) {
            <span class="loading loading-spinner size-4"></span>
          } @else {
            <app-icon class="size-4" icon="refresh" />
          }
          Refresh
        </button>
      </div>
      @if (authService.notice(); as notice) {
        <div role="alert" class="alert alert-warning">
          {{ notice }}
          <button
            type="button"
            class="icon-button"
            aria-label="Dismiss"
            (click)="authService.notice.set('')"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      }
      @if (devicesQuery.isError() || authService.listRefreshFailed()) {
        <div role="alert" class="alert alert-error">
          Unable to load devices. Check your connection and refresh.
        </div>
      }
      <div class="device-grid" [attr.aria-busy]="devicesQuery.isFetching()">
        @let results = matches();
        @if (results && devices().length) {
          <p role="status" class="col-span-full secondary" [class.sr-only]="results.size > 0">
            {{ results.size ? 'Devices found: ' + results.size : 'No matching devices.' }}
          </p>
        }
        @for (entry of devices(); track entry.did) {
          <app-device
            #card
            class="min-w-0"
            [hidden]="
              entry.device &&
              results &&
              !results.has(card) &&
              !card.panel() &&
              !card.controls()?.pending() &&
              !card.controls()?.message() &&
              !card.controls()?.commandUnconfirmed() &&
              !card.refreshFailed() &&
              !card.commandPending()
            "
            [inert]="lanOpen()"
            [device]="entry.device"
            [setupOpen]="lanOpen()"
            [reviewing]="commands.draft()?.did === entry.did && commands.reviewing()"
            [commandPending]="commands.pendingDevices().includes(entry.did)"
            (executeCommand)="commands.open($event, true)"
          />
        } @empty {
          <div role="status" class="col-span-full py-12 text-center">
            @if (devicesQuery.isFetching()) {
              Loading devices…
            } @else if (listReady()) {
              No devices found for {{ country() }}.
            }
          </div>
        }
      </div>
    </main>

    @if (lanOpen()) {
      <app-lan-setup
        [inventory]="lanDevices"
        [fromSettings]="lanRequested() === 'settings'"
        [pickingServer]="server() === 'setup'"
        (server)="server.set('setup')"
        (closed)="closeLan($event)"
      />
    }
    <app-set-country-dialog
      [visible]="!!server()"
      [fromSetup]="server() === 'setup' && lanOpen()"
      (returned)="server.set(null)"
      (visibleChange)="closeServer()"
    />
    <app-settings-dialog
      [(visible)]="settingsVisible"
      [offersSetup]="hasLan()"
      [setupBlocked]="lanBlocked"
      [setupOpen]="lanRequested() === 'settings'"
      (setup)="lanRequested.set('settings')"
      (cleared)="reloadCards()"
    />

    <app-execute-command-dialog
      #commands
      [services]="commandCard()?.controls()?.view()?.snapshot?.services"
      [blocked]="
        devicesQuery.isFetching() || !commandCard() || !!commandCard()?.controls()?.rawBlocked()
      "
      [device]="commandCard()?.currentDevice()"
      (returned)="commandCard()?.returnToInfo()"
      [route]="commandCard()?.controls()?.rawRoute() ?? null"
      (started)="commandCard()?.controls()?.startCommand($event)"
      (retryStatus)="commandCard()?.retryCommandStatus()"
      (unavailable)="commandCard()?.controls()?.localUnavailable()"
      [unconfirmed]="!!commandCard()?.controls()?.commandUnconfirmed()"
      (settled)="commandSettled($event)"
      (refreshInventory)="commandCard()?.refreshDevice(true)"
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
    SettingsDialogComponent,
    LanSetupDialogComponent,
    ExecuteCommandDialogComponent,
  ],
})
class DeviceListComponent {
  updates = inject(ReleaseChecks)

  constructor() {
    const destroy = inject(DestroyRef)
    afterNextRender(() => this.updates.watch(destroy))
  }

  server = signal<'header' | 'setup' | null>(null)
  settingsVisible = signal(false)

  miService = inject(MiService)
  authService = inject(AuthService)
  private queue = inject(ReadQueue)

  deviceComponents = viewChildren(DeviceComponent)
  query = signal('')
  // Filter the live cards in place. Setup still needs the complete inventory,
  // and a change (including an action's Sending… message) stays visible
  // through its outcome without inflating the match count.
  matches = computed(() => {
    const term = this.query().trim().toLowerCase()
    if (!term) return null
    return new Set(
      this.deviceComponents().filter((card) => {
        const device = card.currentDevice()
        return (
          device &&
          [device.name, device.model, device.localip, device.did].some((text) =>
            text?.toLowerCase().includes(term)
          )
        )
      })
    )
  })

  private setupAtStart = this.authService.takeLanSetup(this.miService.sessionId)
  // Setup works through the cloud. A change to or from LAN only drops the
  // request, so nothing opens later by itself.
  lanRequested = linkedSignal<boolean, 'startup' | 'settings' | null>({
    source: this.authService.lanOnly,
    computation: (only, previous) => (!only && !previous && this.setupAtStart ? 'startup' : null),
  })
  private settingsButton = viewChild<ElementRef<HTMLButtonElement>>('settingsButton')
  private commands = viewChild(ExecuteCommandDialogComponent)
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
      return { device, offline: untracked(() => !!card.controls()?.cloudOffline()) }
    })
  })

  // Only the empty setup can open the server picker. Back reveals that same
  // sheet. Cancel, a native close or a successful change ends the flow.
  closeServer() {
    if (this.server() === 'setup') this.closeLan(false)
    this.server.set(null)
  }

  closeLan(back: boolean) {
    if (!this.lanRequested()) return
    // A LAN read replaces that light's grant. Resume visible cards with
    // fresh views and leave offscreen cards to their normal visibility hook.
    for (const card of this.deviceComponents()) {
      const controls = card.controls()
      if (controls && supportsLan(controls.device) && controls.device.isOnline)
        controls.invalidate()
    }
    this.lanRequested.set(null)
    // The server dialog also returns here when it closes.
    this.settingsButton()?.nativeElement.focus()
    if (back) this.settingsVisible.set(true)
  }

  // Visible cards read again now, the others when they come into view.
  reloadCards() {
    for (const card of this.deviceComponents()) card.controls()?.reload()
  }

  // A card's own read can find a device offline after the list was made.
  onlineCount = computed(
    () =>
      this.deviceComponents().filter(
        (card) =>
          card.controls()?.local() === 'Active' ||
          (card.currentDevice()?.isOnline && card.controls()?.readings()?.kind !== 'Offline')
      ).length
  )

  devicesQuery = injectQuery(() => ({
    queryKey: ['devices', this.miService.sessionId],
    retry: false,
    refetchOnWindowFocus: !this.authService.lanOnly() && !this.lanRequested(),
    refetchOnReconnect: !this.authService.lanOnly() && !this.lanRequested(),
    networkMode: 'always',
    queryFn: async () => {
      const devices = await this.miService.getDevices()
      this.queue.prune(devices)
      return devices
    },
    staleTime: 1000 * 60 * 10,
    structuralSharing: false,
  }))

  listReady = computed(() => this.devicesQuery.isSuccess() && !this.authService.listRefreshFailed())

  // A repeated identity is ambiguous. Show one unavailable card for it.
  devices = computed(() => {
    const devices = new Map<string, Device | null>()
    for (const device of this.devicesQuery.data() ?? [])
      devices.set(device.did, devices.has(device.did) ? null : device)
    return Array.from(devices, ([did, device]) => ({ did, device }))
  })

  // Only inventory refreshes replace the devices held by setup. Status
  // reads share its queue and can finish without changing the selection.
  private refreshingDevice = computed(() =>
    this.deviceComponents().some((card) => card.controls()?.refreshingDevice())
  )

  lanBlocked = computed(
    () =>
      !this.listReady() ||
      this.devicesQuery.isFetching() ||
      !!this.server() ||
      !!this.commands()?.draft() ||
      !!this.commands()?.pendingDevices().length ||
      this.refreshingDevice() ||
      this.deviceComponents().some((card) => card.panel())
  )

  lanOpen = computed(
    () =>
      this.server() !== 'header' &&
      !!this.lanRequested() &&
      this.listReady() &&
      !this.settingsVisible() &&
      !this.refreshingDevice()
  )

  country = computed(() => {
    const country = this.authService.session()?.country
    return this.authService.countryName(country ?? '')
  })

  commandSettled(device: Device) {
    const card = this.deviceComponents().find((item) => item.currentDevice() === device)
    if (this.commandCard() !== card) card?.resume()
  }

  // The dialog checks the identity and exact opening row before dispatch.
  commandCard = computed(() => {
    const draft = this.commands()?.draft()
    return draft && this.deviceComponents().find((card) => card.currentDevice()?.did === draft.did)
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
