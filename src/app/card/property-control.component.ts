import { TileFaceComponent, choiceButtons, colors } from './tile-face.component'
import {
  afterRenderEffect,
  Component,
  computed,
  ElementRef,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core'
import { type DeviceControls, rangeValue } from './device-controls'
import {
  decimalRange,
  granted,
  type Field,
  format,
  numberMode,
  remembered,
  rgbHex,
  shortcutLabel,
  sleeping,
} from './device-view'

@Component({
  selector: 'app-property-control',
  imports: [TileFaceComponent],
  host: {
    class: 'block min-w-0',
    '[class.opacity-60]': 'settingBlocked() && (!card().busy() || card().spinning())',
  },
  template: `
    @let property = field();
    @let title = shortcutLabel(property);
    @let state = property.row.state;
    @let control = property.row.control;
    @if (property.passive && (granted(property) || sleeping(property))) {
      <div role="img" [attr.aria-label]="title + ' · ' + (property.off ? 'Off' : 'Turning on')">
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
            (pointerdown)="pressToggle($event)"
            (keydown)="toggleKey($event)"
            (keyup)="toggleKeyUp($event)"
            (blur)="toggleBlur()"
            (click)="toggle(!state.value)"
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
          @if (numberMode()) {
            <div class="flex items-end gap-2">
              <label class="flex min-w-0 grow flex-wrap items-center justify-between gap-2">
                <span class="min-w-0">
                  {{ title }}
                  <span class="secondary block" [class.text-error]="invalidNumber()">
                    {{ domain.min }} to {{ domain.max }}{{ property.unit }}, step {{ domain.step }}
                    <span class="block">
                      @if (invalidNumber()) {
                        Check the range and step.
                        @if (decimalRange(domain)) {
                          Use a dot for decimals.
                        }
                      } @else {
                        Press Enter or Done, or select Set.
                      }
                    </span>
                  </span>
                </span>
                <input
                  #slider
                  type="text"
                  [attr.inputmode]="numberMode()"
                  enterkeyhint="done"
                  autocomplete="off"
                  spellcheck="false"
                  class="input w-48 max-w-full text-end tabular-nums"
                  [value]="draft()"
                  [readOnly]="interrupted()"
                  [attr.aria-disabled]="blocked() || interrupted()"
                  [attr.aria-invalid]="invalidNumber()"
                  (pointerdown)="!unavailable()"
                  (beforeinput)="beforeNumber($event)"
                  (paste)="allowNumber()"
                  (compositionstart)="composing = true; typeNumber(slider)"
                  (compositionend)="composing = false"
                  (input)="typeNumber(slider)"
                  (keydown)="numberKey($event)"
                  (blur)="$event.relatedTarget !== setButton && leaveNumber()"
                />
              </label>
              <button
                #setButton
                type="button"
                class="btn min-h-11"
                [attr.aria-label]="'Set ' + title"
                [attr.aria-disabled]="blocked() || interrupted() || invalidNumber()"
                (pointerdown)="$event.preventDefault()"
                (blur)="$event.relatedTarget !== slider && leaveNumber()"
                (click)="commitNumber()"
              >
                Set
              </button>
            </div>
            @if (interrupted()) {
              <p role="status" class="secondary">
                Entry interrupted. Press Escape or leave this field, then enter the full number
                again.
              </p>
            }
          } @else {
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
                (wheel)="wheel($event, slider)"
                (keydown)="keyDown($event)"
                (keyup)="keyUp($event)"
                (blur)="cancel()"
                (input)="preview(slider)"
                (change)="change(slider)"
              />
            </label>
          }
          @if (presets().length) {
            <div
              role="group"
              [attr.aria-label]="label() + ' presets'"
              class="mt-1 flex flex-wrap gap-1"
            >
              @for (kelvin of presets(); track kelvin) {
                <button
                  type="button"
                  class="btn h-auto min-h-11 min-w-max flex-1 rounded-full px-2 text-sm whitespace-nowrap tabular-nums"
                  [attr.aria-disabled]="blocked()"
                  (click)="commit(kelvin)"
                >
                  {{ kelvin }} K
                </button>
              }
            </div>
          }
        }
        @case ('Choice') {
          @if (buttons(); as options) {
            <div role="group" [attr.aria-label]="label()" class="choice-row">
              @if (property.hint === 'Speed' || property.channel) {
                <span>{{ title }}</span>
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
                class="select w-auto min-w-0 max-w-full py-1 whitespace-normal"
                [attr.title]="state.choice"
                [attr.aria-label]="label()"
                [disabled]="blocked() && !control.setting"
                [attr.aria-disabled]="blocked()"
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
          @if (control.setting) {
            <span class="secondary">{{ title }}</span>
          }
          <div role="group" [attr.aria-label]="label()" class="color-row">
            @if (shortcut() && property.channel) {
              <span>{{ property.channel }}</span>
            }
            <label class="swatch wheel" [attr.title]="'Choose ' + title.toLowerCase()">
              <i [style.background-color]="property.idle ? null : rgbHex(state.value)"></i>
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
                [class.chosen]="!property.idle && preset.rgb === state.value"
                [attr.aria-pressed]="!property.idle && preset.rgb === state.value"
                [attr.title]="preset.name"
                [attr.aria-label]="preset.name + ' · ' + label()"
                [attr.aria-disabled]="blocked()"
                (click)="commit(preset.rgb)"
              >
                <i [style.background-color]="rgbHex(preset.rgb)"></i>
              </button>
            }
          </div>
          @if (!domain.allowBlack && draft() === 0) {
            <p role="alert">Choose a color other than black, or switch the light off.</p>
          }
        }
      }
    } @else {
      <div class="flex flex-wrap justify-between gap-1">
        {{ property.label }}
        <span class="font-medium">{{ property.text ?? format(property.row) }}</span>
      </div>
    }
    @if (busyNotice()) {
      <p role="status" class="secondary">
        {{
          card().busy()
            ? 'Device busy. Try again shortly.'
            : 'Device was busy. Last change not sent.'
        }}
      </p>
    } @else if (explainBlock()) {
      <p role="status" class="secondary">Refresh status to update this setting.</p>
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
  private title = computed(() => shortcutLabel(this.field()))
  card = input.required<DeviceControls>()
  settingBlocked = computed(() => this.card().settingBlocked(this.field()))
  blocked = computed(() => !!this.field().passive || this.card().locked() || this.settingBlocked())
  explainBlock = linkedSignal({ source: this.settingBlocked, computation: () => false })
  protected busyNotice = signal(false)
  private noticeTimer?: ReturnType<typeof setTimeout>
  protected unavailable() {
    // Keep the refusal readable even if the read finishes immediately.
    clearTimeout(this.noticeTimer)
    const busy = this.blocked() && !this.field().passive && this.card().busy()
    this.busyNotice.set(busy)
    if (busy) this.noticeTimer = setTimeout(() => this.busyNotice.set(false), 3000)
    else if (this.settingBlocked()) this.explainBlock.set(true)
    return this.blocked()
  }

  // Keep focus across polls, but bind a press to the report that started it.
  private pressed?: { report?: Field['reported']; holdingSpace: boolean }
  private pressListeners?: AbortController
  pressToggle(event: PointerEvent | KeyboardEvent) {
    this.pressListeners?.abort()
    this.pressed = undefined
    if (!this.field().reported.control?.setting) return
    this.pressed = {
      report: this.unavailable() ? undefined : this.field().reported,
      holdingSpace: 'key' in event && event.key === ' ',
    }
    if (!('pointerId' in event)) return
    // A release elsewhere won't click this button. Don't consume a later
    // assistive click with the abandoned press, even if the report changed.
    const button = event.currentTarget as HTMLElement
    const listeners = (this.pressListeners = new AbortController())
    const release = (end: PointerEvent) => {
      if (end.pointerId !== event.pointerId) return
      listeners.abort()
      if (end.type === 'pointercancel' || !end.composedPath().includes(button))
        this.pressed = undefined
    }
    const options = { capture: true, signal: listeners.signal }
    document.addEventListener('pointerup', release, options)
    document.addEventListener('pointercancel', release, options)
  }
  toggleKey(event: KeyboardEvent) {
    if (event.key !== ' ' && event.key !== 'Enter') return
    if (event.repeat && this.field().reported.control?.setting) event.preventDefault()
    else this.pressToggle(event)
  }
  toggleBlur() {
    // A button loses its pending Space activation when focus leaves.
    // Keep the report guard for pointer presses and already released keys.
    if (this.pressed?.holdingSpace) this.pressed = undefined
  }
  toggleKeyUp(event: KeyboardEvent) {
    if (event.key !== ' ' || !this.field().reported.control?.setting) return
    if (this.pressed?.holdingSpace) this.pressed.holdingSpace = false
    // Focus can return before the abandoned key is released.
    else event.preventDefault()
  }
  toggle(value: boolean) {
    this.pressListeners?.abort()
    const pressed = this.pressed
    this.pressed = undefined
    if (pressed === undefined || pressed.report === this.field().reported) this.commit(value)
  }
  apply = output<number | boolean>()
  format = format
  rgbHex = rgbHex
  buttons = computed(() => choiceButtons(this.field(), this.shortcut()))
  presets = computed(() => {
    const { hint, unit, row } = this.field()
    const domain = row.control?.domain
    if (this.shortcut() || hint !== 'Temperature' || unit !== ' K' || domain?.kind !== 'Range')
      return []
    return [2700, 4000, 5000, 6500].filter(
      (value) =>
        value >= domain.min && value <= domain.max && (value - domain.min) % domain.step === 0
    )
  })
  colors = colors
  granted = granted
  sleeping = sleeping
  wide = input(false)
  private colorPress?: Field['reported']
  private gesture?: {
    field: Field
    key?: string
    slider?: HTMLInputElement
    wheel?: {
      timer?: ReturnType<typeof setTimeout>
      current: () => boolean
      direction: number
      distance: number
    }
    listeners: AbortController
  }
  // Another field's pending choice repaints this one. Keep a drag in place.
  draft = linkedSignal<Field, number | string | boolean>({
    source: this.field,
    computation: ({ row: { state } }, previous) =>
      this.gesture && previous ? previous.value : state.kind === 'Value' ? state.value : '',
  })
  protected decimalRange = decimalRange
  protected numberMode = computed(() => numberMode(this.field()))
  protected composing = false
  private parsedNumber = computed(() => {
    const domain = this.field().row.control?.domain
    if (domain?.kind === 'Range') {
      let text = String(this.draft()).trim()
      // Never guess whether a grouped integer like 1,000 means one or a thousand.
      if (decimalRange(domain) && !/^-?[1-9]\d*,\d{3}$/.test(text)) text = text.replace(',', '.')
      return rangeValue(domain, text)
    }
    return undefined
  })
  invalidNumber = computed(() => this.parsedNumber() === undefined)

  // A refused digit can turn the rest of the entry into a different valid
  // number. Keep the field editable until the first refusal so software
  // keyboards can signal it through beforeinput, even without a keydown.
  protected interrupted = signal(false)
  protected allowNumber() {
    if (this.blocked()) this.interrupted.set(true)
    return !this.interrupted()
  }

  protected beforeNumber(event: InputEvent) {
    if (event.inputType !== 'insertLineBreak' && event.inputType !== 'insertParagraph')
      return this.allowNumber()
    if (!event.isComposing) this.commitNumber()
    return false
  }

  typeNumber(input: HTMLInputElement) {
    if (!this.allowNumber()) return this.reset(input)
    const edit = this.gesture ?? this.begin()
    if (!edit || edit.field.reported !== this.field().reported) {
      this.interrupted.set(true)
      return this.reset(input)
    }
    edit.slider = input
    this.draft.set(input.value)
  }

  numberKey(event: KeyboardEvent) {
    if (event.isComposing) return
    if (event.key === 'Escape' && (this.gesture || this.interrupted())) {
      event.preventDefault()
      event.stopPropagation()
      this.leaveNumber()
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (!event.repeat) this.commitNumber()
    } else if (
      (event.key.length === 1 && !event.metaKey && !event.ctrlKey) ||
      event.key === 'Backspace' ||
      event.key === 'Delete'
    ) {
      if (!this.allowNumber()) event.preventDefault()
    }
  }

  protected leaveNumber() {
    this.cancel()
    this.composing = false
    this.interrupted.set(false)
  }

  protected commitNumber() {
    if (this.unavailable()) return
    const value = this.parsedNumber()
    if (this.gesture && !this.interrupted() && !this.composing && value !== undefined)
      this.finish(value)
  }

  private slider = viewChild<ElementRef<HTMLInputElement>>('slider')

  constructor() {
    // A reply can restore the report before the binding saw the released value.
    afterRenderEffect(() => {
      const slider = this.slider()?.nativeElement
      const draft = String(this.draft())
      if (slider && !this.gesture && slider.value !== draft) slider.value = draft
    })
  }

  private begin(key?: string) {
    if (this.gesture?.wheel) this.cancel()
    if (this.unavailable() || !this.card().beginEdit(this.cancel)) return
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

  wheel(event: WheelEvent, slider: HTMLInputElement) {
    const { deltaMode, deltaX, deltaY } = event
    if (
      this.field().reported.control?.setting ||
      document.activeElement !== slider ||
      !document.hasFocus() ||
      !event.cancelable ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey ||
      event.buttons ||
      !Number.isFinite(deltaY) ||
      Math.abs(deltaY) <= Math.abs(deltaX) ||
      this.blocked() ||
      (this.gesture && !this.gesture.wheel)
    )
      return

    const domain = this.field().row.control?.domain
    const value = this.draft()
    if (domain?.kind !== 'Range' || typeof value !== 'number') return
    const direction = -Math.sign(deltaY)
    const next = value + direction * domain.step
    const within = next >= domain.min && next <= domain.max
    if (!this.gesture) {
      if (!within) return
      const edit = this.begin()
      if (!edit) return
      edit.slider = slider
      edit.wheel = { current: this.card().wheelGuard(edit.field), direction: 0, distance: 0 }
      window.addEventListener('blur', this.cancel, { signal: edit.listeners.signal })
    }
    const wheel = this.gesture?.wheel
    if (!wheel) return
    if (!wheel.current()) return this.cancel()
    event.preventDefault()

    // Respond immediately to a notch or reversal. Gather small trackpad
    // deltas between steps so momentum doesn't race to the end of the range.
    wheel.distance += Math.abs(deltaY) / (deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 40 : 1)
    if (direction !== wheel.direction || wheel.distance >= 1) {
      wheel.direction = direction
      wheel.distance = 0
      if (within) {
        slider.value = String(next)
        this.draft.set(next)
      }
    }
    clearTimeout(wheel.timer)
    wheel.timer = setTimeout(() => {
      if (this.gesture?.wheel !== wheel) return
      const state = this.gesture.field.row.state
      if (
        document.activeElement !== slider ||
        !document.hasFocus() ||
        !wheel.current() ||
        state.kind !== 'Value' ||
        state.value === this.draft()
      )
        return this.cancel()
      this.finish(this.draft())
    }, 250)
  }

  // A press records identity only. It may end elsewhere or span a refresh.
  // Keyboard and assistive clicks can arrive without a pointer press.
  pressColor(event: PointerEvent) {
    this.colorPress = event.isPrimary && event.button === 0 ? this.field().reported : undefined
  }

  activateColor(event: MouseEvent) {
    const current = event.detail === 0 || this.colorPress === this.field().reported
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
    if (this.unavailable()) return event.preventDefault()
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
    if (event.key !== 'Tab' && event.key !== 'Escape' && this.unavailable())
      return event.preventDefault()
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
      if (this.unavailable()) return false
      if (!event.repeat) this.begin(event.key)
    }
    return true
  }

  keyUp(event: KeyboardEvent) {
    if (this.gesture?.key === event.key) this.finish(this.draft())
  }

  cancel = () => {
    const slider = this.release()
    // A read or an expired grant may have cancelled a partial entry.
    if (slider?.type === 'text') this.interrupted.set(true)
    this.card().endEdit(this.cancel)
    this.reset(slider)
  }

  private release() {
    this.colorPress = undefined
    const slider = this.gesture?.slider
    clearTimeout(this.gesture?.wheel?.timer)
    this.gesture?.listeners.abort()
    this.gesture = undefined
    return slider
  }

  private reset(slider?: HTMLInputElement) {
    const state = this.field().row.state
    if (state.kind === 'Value') {
      this.draft.set(state.value)
      if (slider) slider.value = String(state.value)
    }
  }

  ngOnDestroy() {
    clearTimeout(this.noticeTimer)
    this.pressListeners?.abort()
    this.cancel()
  }

  // A native picker can emit several changes, even after a refresh.
  // Consume the activation once, against the exact report it started on.
  // Choose before ending the gesture, so a read that finished meanwhile
  // compares the new value.
  private finish(value: number | boolean | string) {
    const started = this.gesture?.field.reported
    const slider = this.release()
    const same = started === this.field().reported
    const accepted = same && this.commit(value)
    this.card().endEdit(this.cancel)
    // A rejected black color keeps its draft for the alert.
    const domain = this.field().row.control?.domain
    const black = domain?.kind === 'Rgb' && !domain.allowBlack && this.draft() === 0
    if (!accepted && !(same && black)) this.reset(slider)
  }

  select(choice: HTMLSelectElement) {
    const state = this.field().row.state
    const value = choice.value
    if (state.kind === 'Value') choice.value = String(state.value)
    this.finish(value === '' ? NaN : Number(value))
  }

  preview(input: HTMLInputElement) {
    if (
      this.gesture?.wheel ||
      this.blocked() ||
      this.gesture?.field.reported !== this.field().reported
    )
      input.value = String(this.draft())
    else {
      this.gesture.slider = input
      this.draft.set(input.valueAsNumber)
    }
  }

  change(input: HTMLInputElement) {
    if (this.gesture?.key) return
    if (!this.gesture?.wheel) this.finish(input.valueAsNumber)
    input.value = String(this.draft())
  }

  colorChange(color: HTMLInputElement) {
    const value = Number.parseInt(color.value.slice(1), 16)
    const state = this.field().row.state
    if (state.kind === 'Value') color.value = rgbHex(state.value)
    this.finish(value)
  }

  // True when the card accepted the value as its pending choice.
  commit(value: number | boolean | string) {
    const { control, state } = this.field().row
    if (this.unavailable() || !control || state.kind !== 'Value') return false
    const domain = control.domain
    if (domain.kind === 'Rgb') this.draft.set(value)
    // Two choices can arrive before the next paint.
    const choice = this.card().choices().get(this.field().key)
    // The opposite mode may already be on its way, even before the next paint.
    const recall =
      (!choice && remembered(this.field())) ||
      ((!choice || choice.superseded) && this.card().pendingMode(this.field()))
    if (value === state.value && !choice && this.field().scene) {
      this.card().message.set(this.title() + ' · Already stored. Choose another value to switch.')
      return false
    }
    if (value === (choice?.value ?? state.value) && !recall) {
      if (this.field().idle || this.field().storedWarmth) {
        const setting = this.field().storedWarmth ? 'temperature' : 'color'
        this.card().message.set(
          this.title() + ' · Already stored. Choose another ' + setting + ' to switch.'
        )
      } else if (this.field().pairedMode && !choice) {
        this.card().message.set(this.title() + ' · Already reported. Nothing sent.')
      }
      return false
    }
    if (domain.kind === 'Toggle') {
      if (typeof value !== 'boolean') return false
    } else {
      if (typeof value !== 'number') return false
      if (domain.kind === 'Range') {
        if (rangeValue(domain, String(value)) !== value) return false
      } else if (!Number.isSafeInteger(value)) return false
      if (domain.kind === 'Choice' && !domain.options.some((o) => o.value === value)) return false
      if (domain.kind === 'Rgb' && (value < (domain.allowBlack ? 0 : 1) || value > 0xffffff))
        return false
    }
    this.apply.emit(value)
    if (this.card().choices().get(this.field().key)?.value === value) return true
    this.reset()
    return false
  }
}
