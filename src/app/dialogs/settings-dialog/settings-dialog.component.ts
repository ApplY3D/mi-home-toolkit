import {
  ChangeDetectionStrategy,
  Component,
  effect,
  model,
  output,
  signal,
  untracked,
} from '@angular/core'
import { command } from '../../command'
import { IconComponent } from '../../icon/icon.component'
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
      </div>
    </dialog>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, DialogDirective],
})
export class SettingsDialogComponent {
  visible = model(false)
  // Controls based on the removed data no longer work.
  cleared = output()

  // Undefined while measuring, null if it cannot be measured.
  size = signal<number | null | undefined>(undefined)
  busy = signal(false)
  failed = signal(false)
  private measurement = 0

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
