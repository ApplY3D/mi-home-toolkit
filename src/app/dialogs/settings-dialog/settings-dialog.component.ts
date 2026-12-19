import {
  ChangeDetectionStrategy,
  Component,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core'
import { version } from '../../../../package.json'
import { AuthService } from '../../auth.service'
import { command } from '../../command'
import { ChevronComponent, IconComponent } from '../../icon/icon.component'
import { platform } from '../../platform/platform'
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
                  ? 'Controls devices locally. Sign-in and the device list still use Xiaomi Cloud. MIoT devices need online specifications.'
                  : 'Uses Xiaomi miIO when available on your local network, otherwise Xiaomi Cloud.'
              }}
            </p>
            @if (problem()) {
              <p role="alert" class="mt-1.5">{{ problem() }}</p>
            }
          </div>
        }
        @if (offersSetup()) {
          <div class="device-links">
            <button
              type="button"
              aria-haspopup="dialog"
              [attr.aria-disabled]="cannotSetUp()"
              [class.opacity-70]="cannotSetUp()"
              (click)="openSetup(dialog)"
            >
              <app-icon class="size-[20px]" icon="lan" />
              <span
                >Set up LAN control<small>{{
                  auth.lanOnly()
                    ? 'Uses Xiaomi Cloud. Choose Auto first.'
                    : setupBlocked()()
                      ? 'Available once devices finish updating.'
                      : 'Enable Yeelight LAN control for other apps.'
                }}</small></span
              >
              <app-chevron class="-rotate-90" />
            </button>
          </div>
        }
        <div>
          <div class="flex items-center justify-between gap-3">
            <span role="status">
              Cache
              <span class="ml-1 tabular-nums text-base-content/75">{{ label() }}</span>
            </span>
            <button
              type="button"
              class="btn"
              [attr.aria-disabled]="busy() || size() === 0"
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
            Downloaded device specifications. They download again when needed.
          </p>
          @if (failed()) {
            <p role="alert" class="mt-1.5">Could not clear the cache. Try again.</p>
          }
        </div>
        <p class="secondary">Mi Home Toolkit v{{ version }}</p>
      </div>
    </dialog>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ChevronComponent, IconComponent, DialogDirective],
})
export class SettingsDialogComponent {
  readonly version = version
  auth = inject(AuthService)
  desktop = platform.supportsLocalLights
  visible = model(false)
  // Some listed light has the setting that the batch setup turns on.
  offersSetup = input(false)
  // Read again at the click, which can come before the next render.
  setupBlocked = input<() => boolean>(() => false)
  setup = output()
  // Controls based on the removed data no longer work.
  cleared = output()

  // Undefined while measuring, null if it cannot be measured.
  size = signal<number | null | undefined>(undefined)
  busy = signal(false)
  failed = signal(false)
  private measurement = 0
  choosing = signal(false)
  problem = signal('')

  constructor() {
    effect(() => {
      if (this.visible()) untracked(() => this.measure())
    })
  }

  label() {
    const size = this.size()
    return size === undefined
      ? 'Measuring…'
      : size === null
        ? 'Size unavailable'
        : formatBytes(size)
  }

  private async measure() {
    const measurement = ++this.measurement
    this.failed.set(false)
    this.size.set(undefined)
    const size = await command<number>('cache_size').catch(() => null)
    if (measurement === this.measurement) this.size.set(size)
  }

  cannotSetUp() {
    return this.auth.lanOnly() || this.choosing() || this.setupBlocked()()
  }

  // Close first, so focus is back on the page before setup takes it.
  openSetup(dialog: HTMLDialogElement) {
    if (this.cannotSetUp()) return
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

  async clear() {
    if (this.busy() || this.size() === 0) return
    this.busy.set(true)
    const cleared = await command('clear_cache').then(
      () => true,
      () => false
    )
    // A failure can still have removed a part.
    this.cleared.emit()
    await this.measure()
    this.failed.set(!cleared)
    this.busy.set(false)
  }
}
