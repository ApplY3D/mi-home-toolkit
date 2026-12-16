import { ChangeDetectionStrategy, Component, inject, model } from '@angular/core'
import { injectMutation } from '@tanstack/angular-query-experimental'
import { AuthService } from '../../auth.service'
import { DialogDirective } from '../dialog.directive'
import { MiService } from '../../mi.service'

@Component({
  selector: 'app-set-country-dialog',
  template: ` <dialog class="modal" app-dialog [visible]="visible()" (onClose)="close()">
    <form
      class="modal-box"
      (submit)="$event.preventDefault(); setCountry(select.value)"
    >
      <button
        type="button"
        (click)="close()"
        [disabled]="countryMutation.isPending()"
        class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2"
      >
        ✕
      </button>

      <h3 class="font-bold text-lg mb-4">Server Location</h3>

      <div class="flex justify-around">
        <select #select [disabled]="countryMutation.isPending()" class="select">
          <option disabled>Server Location</option>
          @for (country of countries(); track country[0]) {
            <option [value]="country[0]" [selected]="country[0] === authService.session()?.country">
              {{ country[1] }}
            </option>
          }
          <option disabled>If not listed, try matching from above</option>
        </select>

        <button
          class="btn"
          type="submit"
          [disabled]="countryMutation.isPending()"
        >
          Submit
        </button>
      </div>
      @if (countryMutation.isError()) {
        <p role="alert" class="text-error">Could not change server location.</p>
      }
    </form>
  </dialog>`,
  styles: [``],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [DialogDirective],
})
export class SetCountryDialogComponent {
  visible = model(false)

  authService = inject(AuthService)
  miService = inject(MiService)
  countries = this.authService.countries

  countryMutation = injectMutation(() => ({
    retry: false,
    networkMode: 'always',
    mutationFn: (country: string) => this.authService.setCountry(this.miService.sessionId, country),
    onSuccess: () => this.visible.set(false),
  }))

  close() {
    if (this.countryMutation.isPending()) return
    this.countryMutation.reset()
    this.visible.set(false)
  }

  setCountry(country: string) {
    if (!country || this.countryMutation.isPending()) return
    this.countryMutation.mutate(country)
  }
}
