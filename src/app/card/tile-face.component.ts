import { Component, computed, input } from '@angular/core'
import { type Field, format, numberMode, rgbHex, shortcutLabel, sleeping } from './device-view'

export const colors = [
  { name: 'Amber', rgb: 0xffac44 },
  { name: 'Cream', rgb: 0xffebce },
  { name: 'Sky blue', rgb: 0x70caff },
  { name: 'Rose', rgb: 0xff719d },
]

// The editor paints these options as spans. The live control alone renders
// buttons and attaches the device handlers.
export function choiceButtons(field: Field, shortcut: boolean) {
  const { control, state } = field.row
  const domain = control?.domain ?? ('piid' in field.row ? field.row.sleepDomain : undefined)
  if (domain?.kind !== 'Choice' || state.kind !== 'Value') return
  const speed = field.hint === 'Speed'
  const inline =
    (speed && domain.options.length <= 5) ||
    (shortcut && field.hint === 'Mode' && domain.options.length <= 3)
  if (!inline) return
  return domain.options.map((option) => {
    const selected = option.value === state.value
    const style = !selected ? 'btn-ghost' : speed ? 'btn-accent' : 'bg-accent/20 border-accent/70'
    return {
      ...option,
      selected,
      classes:
        'btn btn-sm h-auto min-h-10 min-w-10 rounded-full px-2 py-1 whitespace-normal ' +
        (speed && shortcut ? 'flex-auto ' : 'flex-1 ') +
        style,
    }
  })
}

// Deliberately presentational. Only the live property component wraps
// these faces in device controls. The editor supplies layout buttons.
@Component({
  selector: 'app-tile-face',
  host: { class: 'block min-w-0 grow' },
  template: `
    @let item = field();
    @let domain = item.row.control?.domain ?? sleepDomain(item);
    @let state = item.row.state;
    @if (state.kind === 'Value' && (domain || sleeping(item))) {
      @switch (domain?.kind ?? (item.hint === 'Rgb' ? 'Rgb' : 'Range')) {
        @case ('Toggle') {
          @if (item.hint === 'Power') {
            <span class="device-tile" [class.power-on]="state.value" [class.power-disc]="disc()">
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                width="18"
                height="18"
                stroke="currentColor"
                stroke-width="2.2"
                fill="none"
                stroke-linecap="round"
              >
                <path d="M12 3v9M6.3 6.3a8 8 0 1 0 11.4 0" />
              </svg>
              @if (!disc()) {
                {{ item.channel || item.label }} {{ state.value ? 'on' : 'off' }}
              }
            </span>
          } @else {
            <span class="device-tile">
              <span class="grow">{{ label(item) }}</span>
              <span class="device-switch" [class.enabled]="state.value" aria-hidden="true"></span>
            </span>
          }
        }
        @case ('Range') {
          @let value = amount() ?? state.value;
          @if (numberMode(item)) {
            <span class="device-tile flex-wrap">
              {{ label(item) }}
              <span class="ml-auto rounded-field bg-base-100 px-3 py-2"
                >{{ value }}{{ item.unit }}</span
              >
              <span class="btn">Set</span>
            </span>
          } @else {
            @let warm = item.hint === 'Temperature';
            <span
              class="device-tile level-track"
              [class.channel-off]="item.off"
              [class.warm-track]="warm"
              [style.--level]="level(item, value)"
            >
              @if (warm) {
                <svg
                  aria-hidden="true"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                >
                  <path d="M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0z" />
                </svg>
              } @else if (item.hint === 'Brightness') {
                <svg
                  aria-hidden="true"
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                >
                  <circle cx="12" cy="12" r="4" />
                  <path
                    d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"
                  />
                </svg>
              }
              @if (panel() || (!warm && item.hint !== 'Brightness')) {
                <span>{{ panel() ? item.label : label(item) }}</span>
              } @else if (item.channel || wide()) {
                <span>{{ wide() ? label(item) : item.channel }}</span>
              }
              <span class="ml-auto font-semibold">{{ item.off ? 'Off' : value + item.unit }}</span>
            </span>
          }
        }
        @case ('Rgb') {
          @if (item.row.control?.setting) {
            <span class="secondary">{{ label(item) }}</span>
          }
          <span class="color-row" [class.channel-off]="item.off">
            @if (item.channel) {
              <span>{{ item.channel }}</span>
            }
            <span class="swatch wheel"
              ><i [style.background-color]="item.idle ? null : rgbHex(state.value)"></i
            ></span>
            @for (color of colors; track color.rgb) {
              <span class="swatch" [class.chosen]="!item.idle && color.rgb === state.value">
                <i [style.background-color]="rgbHex(color.rgb)"></i>
              </span>
            }
          </span>
        }
        @case ('Choice') {
          @if (buttons(); as options) {
            <span class="choice-row">
              @if (item.hint === 'Speed' || item.channel) {
                <span>{{ label(item) }}</span>
              }
              @for (option of options; track option.value) {
                <span [class]="option.classes">{{ option.label }}</span>
              }
            </span>
          } @else {
            <span class="device-tile">
              {{ label(item) }}
              <span class="ml-auto font-semibold">{{ format(item.row) }}</span>
            </span>
          }
        }
      }
    }
  `,
})
export class TileFaceComponent {
  field = input.required<Field>()
  amount = input<number | string | boolean>()
  wide = input(false)
  panel = input(false)
  disc = input(false)
  buttons = computed(() => choiceButtons(this.field(), true))
  colors = colors
  label = shortcutLabel
  rgbHex = rgbHex
  format = format
  numberMode = numberMode
  sleeping = sleeping
  sleepDomain = ({ row }: Field) => ('piid' in row ? row.sleepDomain : undefined)

  level(field: Field, value: number | string | boolean) {
    if (field.off) return 0
    const domain = field.row.control?.domain
    const range = domain?.kind === 'Range' ? domain : field.sleepRange
    return range ? (Number(value) - range.min) / (range.max - range.min) : 0
  }
}
