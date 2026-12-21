import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  model,
  output,
  signal,
  viewChild,
} from '@angular/core'
import { version } from '../../../../package.json'
import { AuthService } from '../../auth.service'
import { ReadQueue } from '../../card/read-queue'
import { YeelightCards } from '../../card/yeelight-cards'
import { command } from '../../command'
import { ChevronComponent, IconComponent } from '../../icon/icon.component'
import { platform } from '../../platform/platform'
import { checkRelease, type ReleaseResult } from '../../platform/release'
import { DialogDirective } from '../dialog.directive'

export function formatBytes(bytes: number) {
  if (bytes < 1000) return bytes + ' B'
  const kilobytes = bytes / 1000
  return kilobytes < 999.5 ? Math.round(kilobytes) + ' KB' : (kilobytes / 1000).toFixed(1) + ' MB'
}

@Component({
  selector: 'app-settings-dialog',
  template: `
    <dialog
      #dialog
      class="modal not-open:hidden"
      aria-labelledby="settings-title"
      app-dialog
      [visible]="visible()"
      (onClose)="visible.set(false)"
      (close)="!dialog.open && visible.set(false)"
    >
      <div class="modal-box">
        <div class="sheet-head">
          <app-icon icon="settings" class="sheet-icon" />
          <h2 id="settings-title" tabindex="-1" autofocus>Settings</h2>
          <button type="button" class="icon-button" aria-label="Close" (click)="visible.set(false)">
            <span aria-hidden="true">✕</span>
          </button>
        </div>
        @if (desktop) {
          <div>
            <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span id="route-title">Device control</span>
              <div
                role="group"
                class="choice-row"
                aria-labelledby="route-title"
                aria-describedby="route-note"
              >
                @for (only of [false, true]; track only) {
                  <button
                    type="button"
                    class="btn btn-sm rounded-full"
                    [class]="auth.lanOnly() === only ? 'btn-primary' : 'btn-ghost'"
                    [attr.aria-pressed]="auth.lanOnly() === only"
                    [attr.aria-disabled]="choosing()"
                    (click)="choose(only)"
                  >
                    {{ only ? 'LAN only' : 'Auto' }}
                  </button>
                }
              </div>
            </div>
            <p id="route-note" class="secondary mt-1.5">
              {{
                auth.lanOnly()
                  ? 'Controls devices locally. Sign-in and the device list still use Xiaomi Cloud. Missing specifications may download on demand.'
                  : 'Uses Xiaomi miIO when available on your local network, otherwise Xiaomi Cloud.'
              }}
            </p>
            @if (problem()) {
              <p role="alert" class="mt-1.5">{{ problem() }}</p>
            }
          </div>
        }
        @if (offersSetup()) {
          <div>
            <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span id="yeelight-title">Show Yeelight LAN control on cards</span>
              <div
                role="group"
                class="choice-row"
                aria-labelledby="yeelight-title"
                aria-describedby="yeelight-note"
              >
                @for (choice of yeelight.choices; track choice) {
                  <button
                    type="button"
                    class="btn btn-sm rounded-full px-2"
                    [class]="yeelight.value() === choice ? 'btn-primary' : 'btn-ghost'"
                    [attr.aria-pressed]="yeelight.value() === choice"
                    (click)="yeelight.choose(choice)"
                  >
                    {{ choice }}
                  </button>
                }
              </div>
            </div>
            <p id="yeelight-note" class="secondary mt-1.5">
              @if (auth.lanOnly()) {
                Choose Auto to use Yeelight LAN control.
              } @else if (yeelight.value() === 'When disabled') {
                Show the switch only when Yeelight LAN control is off.
              } @else if (yeelight.value() === 'Always') {
                Show the switch on the card whenever LAN control is available.
              } @else {
                The switch stays available in Device info.
              }
            </p>
            @if (yeelight.unsaved()) {
              <p role="alert" class="mt-1.5">
                Couldn’t save. This choice lasts until you close the app.
              </p>
            }
          </div>
          <div class="device-links">
            <button
              type="button"
              #setupButton
              aria-haspopup="dialog"
              [attr.aria-disabled]="cannotSetUp()"
              [class.opacity-70]="cannotSetUp()"
              (click)="openSetup(dialog)"
            >
              <app-icon class="size-[20px]" icon="lan" />
              <span
                >Set up Yeelight LAN control<small>{{
                  auth.lanOnly()
                    ? 'Uses Xiaomi Cloud. Choose Auto first.'
                    : setupBlocked()()
                      ? 'Available once devices finish updating.'
                      : 'Uses Xiaomi Cloud.'
                }}</small></span
              >
              <app-chevron class="-rotate-90" />
            </button>
          </div>
        }
        <div>
          <div class="flex flex-wrap items-center justify-between gap-3">
            <span role="status">
              Cache
              <span class="ml-1 tabular-nums text-base-content/75">{{ label() }}</span>
            </span>
            <button
              type="button"
              class="btn"
              [attr.aria-disabled]="cannotClear()"
              [attr.aria-busy]="busy()"
              (click)="clear()"
            >
              @if (busy()) {
                <span class="loading loading-spinner size-4"></span>
              }
              Clear cache
            </button>
          </div>
          <p class="secondary mt-1.5">
            Clears downloaded specifications. Bundled specifications stay available.
          </p>
          @if (failed()) {
            <p role="alert" class="mt-1.5">Could not clear the cache. Try again.</p>
          }
        </div>
        @let result = release();
        <div #status role="status" tabindex="-1" class="secondary">
          <div class="flex items-center justify-between gap-x-2">
            <span>Mi Home Toolkit v{{ version }}</span>
            @if (result === 'current' || result === 'ahead') {
              <span class="flex min-h-11 w-28 items-center justify-end text-end">
                {{ result === 'current' ? 'Latest' : 'Ahead of stable' }}
              </span>
            } @else if (!result || result === 'checking' || result === 'unavailable') {
              <button
                #checkButton
                type="button"
                class="link min-h-11 w-28 text-end text-primary"
                title="Check GitHub for a new stable release"
                [attr.aria-disabled]="result === 'checking'"
                (click)="check(checkButton, status)"
              >
                {{ result === 'checking' ? 'Checking GitHub…' : 'Check for updates' }}
              </button>
            }
          </div>
          <div>
            @if (result === 'unavailable') {
              Couldn’t check GitHub. Try again later.
            } @else if (result && typeof result === 'object') {
              {{ result.tag }} is available.
              @if (openRelease) {
                <button
                  type="button"
                  class="link min-h-11 text-primary"
                  (click)="showRelease(result.tag)"
                >
                  View on GitHub ↗
                </button>
                @if (openFailed()) {
                  Couldn’t open GitHub.
                }
              } @else {
                <a
                  class="link inline-flex min-h-11 items-center text-primary"
                  [href]="result.url"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View on GitHub ↗
                </a>
              }
            }
          </div>
        </div>
      </div>
    </dialog>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ChevronComponent, IconComponent, DialogDirective],
})
export class SettingsDialogComponent {
  readonly version = version
  release = signal<ReleaseResult | 'checking' | null>(null)
  openRelease = platform.openRelease
  openFailed = signal(false)

  auth = inject(AuthService)
  yeelight = inject(YeelightCards)
  desktop = platform.supportsLocalLights
  visible = model(false)
  // Some listed light has the setting that the batch setup turns on.
  offersSetup = input(false)
  // Read again at the click, which can come before the next render.
  setupBlocked = input<() => boolean>(() => false)
  setup = output()
  setupOpen = input(false)
  private setupButton = viewChild<ElementRef<HTMLButtonElement>>('setupButton')
  private setupScroll?: number
  // Controls based on the removed data no longer work.
  cleared = output()

  // Undefined while measuring, null if it cannot be measured.
  size = signal<number | null | undefined>(undefined)
  busy = signal(false)
  failed = signal(false)
  private queue = inject(ReadQueue)
  private destroy = inject(DestroyRef)
  private measurement = 0
  choosing = signal(false)
  problem = signal('')

  constructor() {
    afterRenderEffect(() => {
      if (this.setupOpen() || this.setupScroll === undefined) return
      if (this.visible()) {
        const button = this.setupButton()?.nativeElement
        const sheet = button?.closest('.modal-box')
        if (sheet) sheet.scrollTop = this.setupScroll
        button?.focus()
      }
      this.setupScroll = undefined
    })
    effect(() => {
      if (this.setupOpen()) return
      if (!this.visible()) {
        if (typeof this.release() === 'string' && this.release() !== 'checking')
          this.release.set(null)
        this.openFailed.set(false)
        this.measurement++
        this.failed.set(false)
        this.size.set(undefined)
        return
      }
      if (this.busy()) return
      // Clearing can leave an empty store until visible cards finish reloading.
      // Keep the last measurement on screen while checking for a refill.
      void this.measure(this.queue.settledReads())
    })
  }

  async check(button: HTMLButtonElement, status: HTMLElement) {
    if (this.release() && this.release() !== 'unavailable') return
    this.release.set('checking')
    const result = await checkRelease(this.version)
    if (result !== 'unavailable' && document.activeElement === button) status.focus()
    this.release.set(result)
  }

  async showRelease(tag: string) {
    this.openFailed.set(false)
    await this.openRelease?.(tag).catch(() => this.openFailed.set(true))
  }

  private async measure(reads: number) {
    const measurement = ++this.measurement
    const size = await command<number>('cache_size').catch(() => null)
    if (measurement === this.measurement && reads === this.queue.settledReads()) this.size.set(size)
  }

  label() {
    const size = this.size()
    return size === undefined
      ? 'Measuring…'
      : size === null
        ? 'Size unavailable'
        : formatBytes(size)
  }

  cannotSetUp() {
    return this.auth.lanOnly() || this.choosing() || this.setupBlocked()()
  }

  // Close first, so focus is back on the page before setup takes it.
  openSetup(dialog: HTMLDialogElement) {
    if (!dialog.open || this.cannotSetUp()) return
    this.setupScroll = dialog.querySelector('.modal-box')?.scrollTop ?? 0
    dialog.close()
    this.visible.set(false)
    this.setup.emit()
  }

  // The same choice again is another try to save it.
  async choose(only: boolean) {
    if (this.choosing() || (this.auth.lanOnly() === only && !this.problem())) return
    this.choosing.set(true)
    this.problem.set(
      await this.auth.setLanOnly(only).then(
        (saved) => (saved ? '' : 'Could not save this choice. It applies until the app closes.'),
        () => 'Could not change this. Try again.'
      )
    )
    this.choosing.set(false)
  }

  cannotClear() {
    return this.busy() || this.size() === undefined || this.size() === 0
  }

  async clear() {
    if (this.cannotClear()) return
    this.measurement++
    this.busy.set(true)
    const cleared = await command('clear_cache').then(
      () => true,
      () => false
    )
    if (this.destroy.destroyed) return
    // A failure can still have removed a part.
    this.cleared.emit()
    this.size.set(undefined)
    this.failed.set(!cleared && this.visible())
    this.busy.set(false)
  }
}
