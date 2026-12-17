import { Component, input, linkedSignal, output } from '@angular/core'
import type { Control } from '../types'

export function rgbHex(value: string | number | boolean) {
  return '#' + Number(value).toString(16).padStart(6, '0').toUpperCase()
}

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
        @case ('Rgb') {
          <input
            #color
            type="color"
            class="h-9 w-14 cursor-pointer rounded border border-base-300"
            [attr.aria-label]="label()"
            [value]="rgbHex(draft())"
            [disabled]="blocked()"
            (input)="draft.set(parseColor(color.value))"
          />
          @if (draft() === 0) {
            <span>Use power to turn off. Choose a color other than black.</span>
          } @else {
            <span>Set to {{ rgbHex(draft()) }}</span>
          }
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

  rgbHex = rgbHex

  parseColor(value: string) {
    return /^#[0-9a-f]{6}$/i.test(value) ? Number.parseInt(value.slice(1), 16) : 0
  }

  select(value: string) {
    const domain = this.control().domain
    if (domain.kind !== 'Choice') return
    const option = domain.options.find((item) => String(item.value) === value)
    if (option) this.draft.set(option.value)
  }

  candidate() {
    const value = this.draft()
    if (this.blocked() || value === this.reported()) return
    if (this.control().domain.kind === 'Rgb' && value === 0) return
    if (typeof value === 'boolean') return value
    return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
  }

  commit() {
    const value = this.candidate()
    if (value !== undefined) this.apply.emit(value)
  }
}
