import { ChangeDetectionStrategy, Component, computed, inject, model, signal } from '@angular/core'
import { AuthService } from '../../auth.service'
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
      <form
        class="modal-box min-w-0 max-w-sm p-4 sm:p-6"
        (submit)="$event.preventDefault(); setCountry(select.value)"
      >
        <h3 id="country-title" class="mb-4 text-lg font-semibold">Server location</h3>
        <select
          #select
          class="select w-full disabled:text-base-content/60"
          aria-labelledby="country-title"
          [disabled]="saving()"
        >
          @for (country of countries(); track country[0]) {
            <option [value]="country[0]" [selected]="country[0] === authService.session()?.country">
              {{ country[1] }}
            </option>
          }
          <option disabled>If not listed, try matching from above</option>
        </select>
        @if (status() === 'error') {
          <p role="alert" class="mt-2 text-sm">Could not change server location.</p>
        }
        @if (status() === 'detached') {
          <p role="status" class="mt-2 text-sm">A server change is still pending.</p>
        }
        <div class="modal-action flex-wrap">
          <button
            type="button"
            (click)="close(select)"
            [disabled]="status() === 'pending'"
            class="btn btn-ghost disabled:text-base-content/60"
          >
            Cancel
          </button>
          <button
            class="btn btn-primary h-auto min-h-10 max-w-full whitespace-normal disabled:text-base-content/60"
            type="submit"
            [disabled]="saving()"
          >
            Change server
          </button>
        </div>
      </form>
    </dialog>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [DialogDirective],
})
export class SetCountryDialogComponent {
  visible = model(false)

  authService = inject(AuthService)
  miService = inject(MiService)
  countries = this.authService.countries

  status = signal<'idle' | 'pending' | 'detached' | 'error'>('idle')
  saving = computed(() => this.status() === 'pending' || this.status() === 'detached')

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
