import { Component, input, linkedSignal, output } from '@angular/core'
import type { Control } from '../types'

@Component({
  selector: 'app-property-control',
  template: `
    @let domain = control().domain;
    <div class="flex flex-wrap items-center gap-2">
      @switch (domain.kind) {
        @case ('Toggle') {
          <input
            #toggle
            type="checkbox"
            class="toggle toggle-primary"
            [attr.aria-label]="label()"
            [checked]="draft() === true"
            [disabled]="blocked()"
            (change)="draft.set(toggle.checked)"
          />
          <span>Set to {{ draft() ? 'On' : 'Off' }}</span>
        }
        @case ('Range') {
          <div class="w-48 max-w-full">
            <input
              #slider
              type="range"
              class="range range-primary w-full"
              [attr.aria-label]="label()"
              [attr.aria-valuetext]="draft() + unit()"
              [min]="domain.min"
              [max]="domain.max"
              [step]="domain.step"
              [value]="draft()"
              [disabled]="blocked()"
              (input)="draft.set(slider.valueAsNumber)"
            />
          </div>
          <span>Set to {{ draft() }}{{ unit() }}</span>
        }
        @case ('Choice') {
          <span>Set to</span>
          <select
            #choice
            class="select select-sm w-auto max-w-full"
            [attr.aria-label]="label()"
            [disabled]="blocked()"
            (change)="select(choice.value)"
          >
            @for (option of domain.options; track option.value) {
              <option [value]="option.value" [selected]="option.value === draft()">
                {{ option.label }}
              </option>
            }
          </select>
        }
      }
      <button
        type="button"
        class="btn btn-sm btn-primary aria-disabled:opacity-60"
        [attr.aria-label]="'Apply ' + label()"
        [attr.aria-disabled]="candidate() === undefined"
        (click)="commit()"
      >
        Apply
      </button>
    </div>
  `,
})
export class PropertyControlComponent {
  label = input.required<string>()
  control = input.required<Control>()
  unit = input.required<string>()
  reported = input.required<string | number | boolean>()
  blocked = input.required<boolean>()
  apply = output<boolean | number>()
  draft = linkedSignal(this.reported)

  select(value: string) {
    const domain = this.control().domain
    if (domain.kind !== 'Choice') return
    const option = domain.options.find((item) => String(item.value) === value)
    if (option) this.draft.set(option.value)
  }

  candidate() {
    const value = this.draft()
    if (this.blocked() || value === this.reported()) return
    if (typeof value === 'boolean') return value
    return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
  }

  commit() {
    const value = this.candidate()
    if (value !== undefined) this.apply.emit(value)
  }
}
