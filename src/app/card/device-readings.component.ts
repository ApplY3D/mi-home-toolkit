import { Component, computed, input } from '@angular/core'
import type { DeviceControls } from './device-controls'
import { DeviceActionsComponent } from './device-actions.component'
import { fixedWidth, format, granted, remembered, rgbHex, shortcutLabel } from './device-view'
import { LanControlComponent } from './lan-control.component'
import { PropertyControlComponent } from './property-control.component'

@Component({
  selector: 'app-device-readings',
  host: { class: 'contents' },
  imports: [PropertyControlComponent, DeviceActionsComponent, LanControlComponent],
  template: `
    @let card = controls();
    @let view = card.view();
    @let data = card.readings();
    @if (view && !card.group) {
      @if (expanded()) {
        @for (section of view.sections; track section.id) {
          @let first = section.fields[0];
          @let heading = first.row.control?.domain.kind === 'Toggle' && granted(first);
          @if (section.fields.length > 1 || first !== view.power || view.sections.length > 1) {
            <section class="flex flex-col gap-1">
              @if (section.name && !heading && section.name !== first.label) {
                <h3 class="font-semibold">{{ section.name }}</h3>
              }
              @for (field of section.fields; track field.key) {
                @if (field !== view.power || view.sections.length > 1) {
                  <app-property-control
                    [field]="field"
                    [section]="field.hint === 'Power' && field.channel ? section.name : ''"
                    [label]="shortcutLabel(field)"
                    [card]="card"
                    (apply)="card.write(field, $event)"
                  />
                }
              }
            </section>
          }
        }
        @if (previousMode(); as mode) {
          <button
            type="button"
            class="btn w-full"
            [attr.aria-disabled]="card.busy() || card.locked() || card.stale()"
            (click)="card.write(mode.field, mode.value, 'recall')"
          >
            @if (mode.color) {
              <span
                aria-hidden="true"
                class="size-5 shrink-0 rounded-full border border-base-content/20"
                [style.background-color]="mode.color"
              ></span>
              Use previous color
            } @else {
              Use white · {{ mode.value }} K
            }
          </button>
        } @else if (view.snapshot.lights?.length && view.snapshot.local !== 'Active') {
          <p class="secondary">Color and warmth can change the lighting mode.</p>
        }
      } @else {
        @if (card.onCard().length) {
          <div class="shortcut-tiles">
            @for (item of card.onCard(); track item.field.key) {
              @let field = item.field;
              <app-property-control
                [class.full]="item.full || fixedWidth(field)"
                [field]="field"
                [shortcut]="true"
                [wide]="!!item.full"
                [label]="shortcutLabel(field) + ' · ' + card.device.name"
                [card]="card"
                (apply)="card.write(field, $event)"
              />
            }
          </div>
        }
        @if (view.facts.length && !view.direct.length) {
          <dl class="flex flex-wrap justify-between gap-x-3 gap-y-1">
            @for (fact of view.facts; track fact.key) {
              <div class="min-w-0">
                <dt class="secondary">{{ shortcutLabel(fact) }}</dt>
                @let hex = fact.row.state.kind === 'Value' ? rgbHex(fact.row.state.value) : '';
                @if (fact.hint === 'Rgb' && hex) {
                  <dd class="swatch cursor-auto" role="img" [attr.aria-label]="hex">
                    <i [style.background-color]="hex"></i>
                  </dd>
                } @else {
                  <dd class="text-xl font-semibold tabular-nums">
                    {{ fact.text ?? format(fact.row) }}
                  </dd>
                }
              </div>
            }
          </dl>
        }
      }
      @for (service of expanded() ? view.actions : view.direct; track service.siid) {
        <app-device-actions
          [service]="service"
          [card]="card"
          (run)="card.invoke(service, $event)"
        />
      }
      @if (view.snapshot.verifySpec) {
        <p>Read-only. Refresh to verify controls.</p>
      }
      @if (expanded() && !view.sections.length && !view.actions.length) {
        <p>See Device info for reported values.</p>
      }
    } @else if (card.online && !view) {
      @if (card.busy() || data === undefined) {
        <p role="status" class="secondary">Checking…</p>
      } @else if (data?.kind === 'LanOnly') {
        <p role="status">
          {{
            data.local === 'Standby'
              ? 'Can’t read this device on the home network.'
              : 'Local control is unavailable for this device.'
          }}
        </p>
      } @else if (data && data.kind !== 'Available') {
        @if (
          !card.group && (!card.hasLan || (data.kind !== 'NoSpec' && data.kind !== 'Unsupported'))
        ) {
          <p role="status">{{ messages[data.kind] }}</p>
        }
      } @else {
        <p role="alert">Couldn’t get device status.</p>
      }
    }
    @if (!expanded() && card.showLanOnCard) {
      <app-lan-control class="-mt-1 -mb-1.5" [controls]="card" />
    }
    @if (card.message()) {
      <p role="status" aria-atomic="true">{{ card.message() }}</p>
    }
    @if (card.stale()) {
      <p role="status">Settings may be out of date.</p>
    }
    @if (card.retry()) {
      <button
        type="button"
        class="btn"
        [attr.aria-disabled]="card.busy()"
        (click)="card.refresh('manual')"
      >
        Retry status
      </button>
    }
  `,
})
export class DeviceReadingsComponent {
  controls = input.required<DeviceControls>()
  expanded = input(false)
  previousMode = computed(() => {
    const view = this.controls().reported()
    if (view?.snapshot.local !== 'Active' || !view.lit) return
    // A scene can leave both settings inactive. Only offer a definite switch.
    const inactive = view.sections.flatMap((section) => section.fields).filter(remembered)
    if (inactive.length !== 1) return
    const field = inactive[0]
    const state = field.reported.state
    if (
      !granted(field) ||
      field.passive ||
      state.kind !== 'Value' ||
      typeof state.value !== 'number'
    )
      return
    if (field.hint === 'Temperature') return { field, value: state.value, color: '' }
    const color = field.hint === 'Rgb' && rgbHex(state.value)
    return color && state.value ? { field, value: state.value, color } : undefined
  })
  format = format
  rgbHex = rgbHex
  granted = granted
  fixedWidth = fixedWidth
  shortcutLabel = shortcutLabel
  messages = {
    Stale: 'Settings unavailable. Refresh to check again.',
    SpecUnavailable: 'Couldn’t load controls.',
    Renewed: 'Session renewed. Refresh to continue.',
    Busy: 'Device busy. Try again shortly.',
    Offline: 'Device offline.',
    NoSpec: 'No matching controls.',
    Unsupported: 'No supported controls.',
  }
}
