import { TileFaceComponent, choiceButtons, colors } from './tile-face.component'
import { Component, computed, input, linkedSignal, output } from '@angular/core'
import type { DeviceControls } from './device-controls'
import { granted, type Field, format, rgbHex, shortcutLabel } from './device-view'

@Component({
  selector: 'app-property-control',
  imports: [TileFaceComponent],
  host: { class: 'block min-w-0' },
  template: `
    @let property = field();
    @let title = shortcutLabel(property);
    @let state = property.row.state;
    @let control = property.row.control;
    @if (property.off && granted(property)) {
      <div role="img" [attr.aria-label]="title + ' · Off'">
        <app-tile-face [field]="property" [panel]="!shortcut()" [wide]="wide()" />
      </div>
    } @else if (state.kind === 'Value' && control && granted(property)) {
      @let domain = control.domain;
      @switch (domain.kind) {
        @case ('Toggle') {
          <button
            type="button"
            role="switch"
            class="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-full text-start aria-disabled:cursor-wait"
            [class.power-button]="powerStyle()"
            [attr.title]="label()"
            [attr.aria-label]="label()"
            [attr.aria-checked]="state.value"
            [attr.aria-disabled]="blocked()"
            (click)="commit(!state.value)"
          >
            @if (powerStyle() || shortcut()) {
              <app-tile-face [field]="property" [disc]="!!powerStyle()" />
            } @else {
              <strong>{{ section() || title }}</strong>
              <span class="device-switch" [class.enabled]="state.value" aria-hidden="true"></span>
            }
          </button>
        }
        @case ('Range') {
          <label class="relative block rounded-full" [attr.title]="title">
            <app-tile-face
              [field]="property"
              [panel]="!shortcut()"
              [amount]="draft()"
              [wide]="wide()"
            />
            <input
              #slider
              type="range"
              class="absolute inset-0 size-full cursor-ew-resize touch-pan-y opacity-0"
              [attr.aria-label]="label()"
              [attr.aria-valuetext]="draft() + property.unit"
              [min]="domain.min"
              [max]="domain.max"
              [step]="domain.step"
              [value]="draft()"
              [attr.aria-disabled]="blocked()"
              (pointerdown)="drag($event)"
              (keydown)="keyDown($event)"
              (keyup)="keyUp($event)"
              (blur)="cancel()"
              (input)="preview(slider)"
              (change)="change(slider)"
            />
          </label>
        }
        @case ('Choice') {
          @if (buttons(); as options) {
            <div role="group" [attr.aria-label]="label()" class="choice-row">
              @if (property.hint === 'Speed' || property.channel) {
                <span [class.sr-only]="shortcut() && !property.channel">{{ title }}</span>
              }
              @for (option of options; track option.value) {
                <button
                  type="button"
                  [class]="option.classes"
                  [attr.aria-pressed]="option.selected"
                  [attr.aria-disabled]="blocked()"
                  (click)="commit(option.value)"
                >
                  {{ option.label }}
                </button>
              }
            </div>
          } @else {
            <!-- A wrapping label can forward a second activation after an option click. -->
            <div class="flex flex-wrap items-center justify-between gap-2">
              {{ title }}
              <select
                #choice
                class="select w-auto min-w-0 max-w-full"
                [attr.aria-label]="label()"
                [disabled]="blocked()"
                (pointerdown)="choicePress($event)"
                (keydown)="choiceKey($event)"
                (keyup)="releaseChoice($event)"
                (click)="choiceClick($event)"
                (pointercancel)="cancel()"
                (contextmenu)="cancel()"
                (focusout)="pickerBlur($event)"
                (cancel)="cancel()"
                (change)="select(choice)"
              >
                @for (option of domain.options; track option.value) {
                  <option [value]="option.value" [selected]="option.value === state.value">
                    {{ option.label }}
                  </option>
                }
              </select>
            </div>
          }
        }
        @case ('Rgb') {
          <div role="group" [attr.aria-label]="label()" class="color-row">
            @if (shortcut() && property.channel) {
              <span>{{ property.channel }}</span>
            }
            <label class="swatch wheel" [attr.title]="'Choose ' + title.toLowerCase()">
              <i [style.background-color]="rgbHex(state.value)"></i>
              <input
                #color
                type="color"
                class="absolute inset-0 size-full cursor-pointer opacity-0"
                [attr.aria-label]="label()"
                [value]="rgbHex(state.value)"
                [disabled]="blocked()"
                (pointerdown)="pressColor($event)"
                (click)="activateColor($event)"
                (keyup.enter)="colorEnter(color)"
                (keydown.escape)="cancel()"
                (keyup.escape)="cancel()"
                (pointercancel)="cancel()"
                (blur)="pickerBlur($event)"
                (cancel)="cancel()"
                (change)="colorChange(color)"
              />
            </label>
            @for (preset of colors; track preset.rgb) {
              <button
                type="button"
                class="swatch"
                [class.chosen]="preset.rgb === state.value"
                [attr.aria-pressed]="preset.rgb === state.value"
                [attr.title]="preset.name"
                [attr.aria-label]="preset.name + ' · ' + label()"
                [attr.aria-disabled]="blocked()"
                (click)="commit(preset.rgb)"
              >
                <i [style.background-color]="rgbHex(preset.rgb)"></i>
              </button>
            }
          </div>
          @if (draft() === 0) {
            <p role="alert">Choose a color other than black, or switch the light off.</p>
          }
        }
      }
    } @else {
      <div class="flex flex-wrap justify-between gap-1">
        {{ property.label }} <span class="font-medium">{{ format(property.row) }}</span>
      </div>
    }
  `,
})
export class PropertyControlComponent {
  field = input.required<Field>()
  label = input.required<string>()
  powerStyle = input(false)
  section = input<string>()
  shortcut = input(false)
  shortcutLabel = shortcutLabel
  card = input.required<DeviceControls>()
  blocked = computed(() => !!this.field().off || this.card().busy())
  apply = output<number | boolean>()
  format = format
  rgbHex = rgbHex
  buttons = computed(() => choiceButtons(this.field(), this.shortcut()))
  colors = colors
  granted = granted
  wide = input(false)
  private colorPress?: Field
  private gesture?: {
    field: Field
    key?: string
    slider?: HTMLInputElement
    listeners: AbortController
  }
  draft = linkedSignal(() => {
    const state = this.field().row.state
    return state.kind === 'Value' ? state.value : ''
  })

  private begin(key?: string) {
    if (!this.card().beginEdit(this.cancel)) return
    this.gesture?.listeners.abort()
    this.gesture = { field: this.field(), key, listeners: new AbortController() }
    return this.gesture
  }

  // WebKit does not always focus a dragged range. Listen only for the
  // duration of this pointer, including releases beyond the slider.
  drag(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0) return
    const drag = this.begin()
    if (!drag) return
    const options = { capture: true, signal: drag.listeners.signal }
    document.addEventListener(
      'keydown',
      (key) => {
        if (key.key === 'Escape') this.keyDown(key)
      },
      options
    )
    document.addEventListener(
      'pointercancel',
      (end) => {
        if (end.pointerId === event.pointerId) this.cancel()
      },
      options
    )
    document.addEventListener(
      'pointerup',
      (end) => {
        if (end.pointerId !== event.pointerId) return
        // Native change may run as the default action of pointerup. If it
        // never arrives (e.g. a thumb click), retire just this gesture.
        setTimeout(() => {
          if (this.gesture === drag) this.cancel()
        })
      },
      options
    )
    document.addEventListener('contextmenu', this.cancel, options)
    window.addEventListener('blur', this.cancel, { signal: drag.listeners.signal })
  }

  // A press records identity only. It may end elsewhere or span a refresh.
  // Keyboard and assistive clicks can arrive without a pointer press.
  pressColor(event: PointerEvent) {
    this.colorPress = event.isPrimary && event.button === 0 ? this.field() : undefined
  }

  activateColor(event: MouseEvent) {
    const current = event.detail === 0 || this.colorPress === this.field()
    this.colorPress = undefined
    return current && event.button === 0 && !!this.begin()
  }

  colorEnter(input: HTMLInputElement) {
    // Chromium can deliver Enter's keyup before change. Only release an
    // unchanged picker that has actually closed.
    const state = this.field().row.state
    if (
      state.kind === 'Value' &&
      input.value.toUpperCase() === rgbHex(state.value) &&
      CSS.supports('selector(:open)') &&
      !input.matches(':open')
    )
      this.cancel()
  }

  // Selects open on press. An option belongs to the gesture which opened
  // that menu, even if the field was replaced while the menu was open.
  choicePress(event: PointerEvent) {
    if (event.target === event.currentTarget && event.isPrimary && event.button === 0) this.begin()
  }

  choiceClick(event: MouseEvent) {
    if (event.target !== event.currentTarget) return this.cancel()
    if (event.detail === 0 && event.button === 0) this.begin()
  }

  pickerBlur(event: FocusEvent) {
    const picker = event.currentTarget as HTMLElement
    const next = event.relatedTarget
    // base-select moves focus into and between options. Returning to the
    // select ends the open menu, even if the selected value did not change.
    if (next instanceof Node && picker.contains(next) && next !== picker) return
    // An OS picker may deactivate the window while its input retains DOM
    // focus. Moving focus in the page always ends that activation.
    if (next || document.hasFocus() || !picker.contains(document.activeElement))
      return this.cancel()
    if (this.gesture) {
      document.addEventListener(
        'focusin',
        (focus) => {
          if (!(focus.target instanceof Node && picker.contains(focus.target))) this.cancel()
        },
        { capture: true, signal: this.gesture.listeners.signal }
      )
    }
  }

  releaseChoice(event: KeyboardEvent) {
    // Navigation and typeahead can leave the current value unchanged.
    if (!this.gesture || event.target !== event.currentTarget) return
    const picker = event.currentTarget as HTMLSelectElement
    if (CSS.supports('selector(:open)')) {
      if (!picker.matches(':open')) this.cancel()
    } else if (
      !event.altKey &&
      (this.adjustment(event.key) || (event.key.length === 1 && event.key !== ' '))
    )
      this.cancel()
  }

  private adjustment(key: string) {
    return /^(Arrow(Up|Down|Left|Right)|Home|End|Page(Up|Down))$/.test(key)
  }

  choiceKey(event: KeyboardEvent) {
    if (event.key === 'Escape') this.cancel()
    else if (
      event.target === event.currentTarget &&
      !event.repeat &&
      !event.metaKey &&
      !event.ctrlKey &&
      (event.key.length === 1 ||
        event.key === 'Enter' ||
        event.key === 'F4' ||
        this.adjustment(event.key))
    )
      this.begin()
  }

  keyDown(event: KeyboardEvent) {
    if (event.key === 'Escape' && this.gesture) {
      event.preventDefault()
      event.stopPropagation()
      this.cancel()
    }
    if (this.adjustment(event.key)) {
      if (this.blocked()) return false
      if (!event.repeat) this.begin(event.key)
    }
    return true
  }

  keyUp(event: KeyboardEvent) {
    if (this.gesture?.key === event.key) this.finish(this.draft())
  }

  cancel = () => {
    this.colorPress = undefined
    this.gesture?.listeners.abort()
    const slider = this.gesture?.slider
    this.gesture = undefined
    this.card().endEdit(this.cancel)
    const state = this.field().row.state
    if (state.kind === 'Value') {
      this.draft.set(state.value)
      if (slider) slider.value = String(state.value)
    }
  }

  ngOnDestroy() {
    this.cancel()
  }

  // A native picker can emit several changes, even after a refresh.
  // Consume the activation once, against the exact field it started on.
  private finish(value: number | boolean | string) {
    const field = this.gesture?.field
    this.cancel()
    if (field === this.field()) this.commit(value)
  }

  select(choice: HTMLSelectElement) {
    const state = this.field().row.state
    const value = choice.value
    if (state.kind === 'Value') choice.value = String(state.value)
    this.finish(value === '' ? NaN : Number(value))
  }

  preview(input: HTMLInputElement) {
    if (this.blocked() || this.gesture?.field !== this.field()) input.value = String(this.draft())
    else {
      this.gesture.slider = input
      this.draft.set(input.valueAsNumber)
    }
  }

  change(input: HTMLInputElement) {
    if (this.gesture?.key) return
    this.finish(input.valueAsNumber)
    input.value = String(this.draft())
  }

  colorChange(color: HTMLInputElement) {
    const value = Number.parseInt(color.value.slice(1), 16)
    const state = this.field().row.state
    if (state.kind === 'Value') color.value = rgbHex(state.value)
    this.finish(value)
  }

  commit(value: number | boolean | string) {
    const { control, state } = this.field().row
    if (this.blocked() || !control || state.kind !== 'Value') return
    const domain = control.domain
    if (domain.kind === 'Rgb') this.draft.set(value)
    if (value === state.value) return
    if (domain.kind === 'Toggle') {
      if (typeof value === 'boolean') this.apply.emit(value)
      return
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) return
    if (
      domain.kind === 'Range' &&
      (value < domain.min || value > domain.max || (value - domain.min) % domain.step !== 0)
    )
      return
    if (domain.kind === 'Choice' && !domain.options.some((o) => o.value === value)) return
    if (domain.kind === 'Rgb' && (value < 1 || value > 0xffffff)) return
    this.apply.emit(value)
  }
}
