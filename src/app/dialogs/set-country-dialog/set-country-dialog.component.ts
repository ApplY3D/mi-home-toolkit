import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  model,
  output,
  signal,
} from '@angular/core'
import { AuthService } from '../../auth.service'
import { ChevronComponent, IconComponent } from '../../icon/icon.component'
import { DialogDirective } from '../dialog.directive'
import { MiService } from '../../mi.service'

@Component({
  selector: 'app-set-country-dialog',
  template: `
    <dialog
      #dialog
      class="modal not-open:hidden"
      aria-labelledby="country-title"
      app-dialog
      [visible]="visible()"
      (onClose)="close(select)"
      (close)="!dialog.open && reset(select)"
    >
      <form class="modal-box" (submit)="$event.preventDefault(); setCountry(select.value)">
        <div class="sheet-head">
          @if (fromSetup()) {
            <button
              type="button"
              class="icon-button"
              title="Back"
              [disabled]="saving()"
              (click)="back(select)"
            >
              <app-chevron class="rotate-90" /><span class="sr-only">Back</span>
            </button>
          } @else {
            <app-icon icon="server" class="sheet-icon" />
          }
          <h2 id="country-title">Server location</h2>
        </div>
        <select
          #select
          autofocus
          class="select"
          aria-labelledby="country-title"
          [disabled]="saving()"
        >
          @for (country of countries(); track country[0]) {
            <option [value]="country[0]" [selected]="country[0] === authService.session()?.country">
              {{ country[1] }}
            </option>
          }
        </select>
        @if (status() === 'error') {
          <p role="alert">Could not change server location.</p>
        }
        @if (status() === 'detached') {
          <p role="status">A server change is still pending.</p>
        }
        <div class="sheet-actions">
          @if (!fromSetup()) {
            <button
              type="button"
              (click)="close(select)"
              [disabled]="status() === 'pending'"
              class="btn"
            >
              Cancel
            </button>
          }
          <button
            class="btn btn-primary"
            type="submit"
            [attr.aria-busy]="saving()"
            [disabled]="saving()"
          >
            @if (saving()) {
              <span class="loading loading-spinner size-4"></span>
            }
            Change server
          </button>
        </div>
      </form>
    </dialog>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [ChevronComponent, IconComponent, DialogDirective],
})
export class SetCountryDialogComponent {
  visible = model(false)
  fromSetup = input(false)
  returned = output()

  authService = inject(AuthService)
  miService = inject(MiService)
  countries = this.authService.countries

  status = signal<'idle' | 'pending' | 'detached' | 'error'>('idle')
  saving = computed(() => this.status() === 'pending' || this.status() === 'detached')

  back(select: HTMLSelectElement) {
    if (!this.visible() || !this.fromSetup() || this.saving()) return
    this.returned.emit()
    this.reset(select)
  }

  close(select: HTMLSelectElement) {
    if (this.status() !== 'pending') this.reset(select)
  }

  reset(select: HTMLSelectElement) {
    if (!this.visible()) return
    select.value = this.authService.session()?.country ?? ''
    // A forced native close discards the draft while the server change can still finish.
    this.status.set(this.saving() ? 'detached' : 'idle')
    this.visible.set(false)
  }

  async setCountry(country: string) {
    if (!country || !this.visible() || this.saving()) return
    this.status.set('pending')
    try {
      await this.authService.setCountry(this.miService.sessionId, country)
      if (this.status() === 'pending') this.visible.set(false)
      this.status.set('idle')
    } catch {
      this.status.set(this.status() === 'pending' ? 'error' : 'idle')
    }
  }
}
