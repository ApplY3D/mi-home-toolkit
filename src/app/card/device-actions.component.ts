import {
  afterRenderEffect,
  Component,
  computed,
  ElementRef,
  input,
  linkedSignal,
  output,
  viewChild,
} from '@angular/core'
import type { DeviceControls } from './device-controls'
import { immediate } from './device-view'
import type { ActionControl, ActionRequest, ReadingService } from '../types'

type Draft = {
  action: ActionControl
  opener: HTMLButtonElement
  fields: (ActionControl['inputs'][number] & { value: number })[]
}

@Component({
  selector: 'app-device-actions',
  template: `
    @for (group of groups(); track group.playback) {
      <div
        class="flex flex-wrap items-center justify-evenly gap-2"
        [class.rounded-3xl]="group.playback"
        [class.bg-base-200]="group.playback"
        [class.p-1]="group.playback"
      >
        @for (action of group.items; track action.aiid) {
          <button
            #trigger
            type="button"
            class="btn"
            [class.btn-circle]="group.playback"
            [class.bg-base-100]="action.playback === 'play' || action.playback === 'pause'"
            [class.btn-ghost]="group.playback"
            [class.grow]="!group.playback"
            [attr.title]="action.playback ? action.label : null"
            [attr.aria-disabled]="blocked() || !!selected()"
            [attr.aria-expanded]="immediate(action) ? null : selected()?.action === action"
            (click)="open(action, trigger)"
          >
            @if (action.playback; as key) {
              <svg class="size-5" aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
                <path [attr.d]="icons[key]" />
              </svg>
              <span class="sr-only">{{ action.label }}</span>
            } @else if (action.kind === 'Identify') {
              <svg
                class="size-5 shrink-0"
                aria-hidden="true"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                viewBox="0 0 24 24"
              >
                <circle cx="12" cy="12" r="7" />
                <path d="M12 2v4m0 12v4M2 12h4m12 0h4" />
                <circle cx="12" cy="12" r="2" fill="currentColor" />
              </svg>
              Locate (may sound)
            } @else if (action.kind === 'Generic') {
              {{ service().label }} · {{ action.label }} #{{ service().siid }}.{{ action.aiid }}
            } @else {
              {{ action.label }}{{ action.kind === 'Transition' ? ' gradually' : '' }}
            }
          </button>
        }
      </div>
    }
    @if (selected(); as draft) {
      @let action = draft.action;
      <section #form class="mt-3 space-y-3 rounded-field bg-base-200 p-3">
        <h4 class="font-semibold">{{ action.label }} · {{ service().label }}</h4>
        @if (action.kind === 'Generic') {
          <p class="secondary">
            Sends this action once through Xiaomi Cloud. The device may respond with sound or light.
          </p>
        }
        @for (param of draft.fields; track param) {
          @let range = param.domain;
          <label class="field">
            {{ param.label }} ({{ param.unit }})
            @if (options(range); as values) {
              <select class="select" #choice required (change)="param.value = amount(choice.value)">
                <option value="" disabled selected>Choose amount</option>
                @for (value of values; track value) {
                  <option [value]="value">{{ value }}</option>
                }
              </select>
            } @else {
              <input
                #field
                class="input"
                type="number"
                required
                [min]="range.min"
                [max]="range.max"
                [step]="range.step"
                (input)="param.value = field.valueAsNumber"
              />
              <span class="secondary">
                {{ range.min }} to {{ range.max }}, step {{ range.step }}
              </span>
            }
          </label>
        }
        <div class="sheet-actions">
          <button type="button" class="btn" (click)="close()">Cancel</button>
          <button
            type="button"
            class="btn btn-primary"
            [disabled]="!valid(draft)"
            (click)="confirm(draft)"
          >
            Confirm {{ action.label }}
          </button>
        </div>
      </section>
    }
  `,
})
export class DeviceActionsComponent {
  service = input.required<ReadingService>()
  icons = {
    previous: 'M5 5h3v14H5zm14 0v14L8 12z',
    play: 'M6 3v18l15-9z',
    pause: 'M5 4h5v16H5zm9 0h5v16h-5z',
    next: 'M16 5h3v14h-3zM5 5v14l11-7z',
  }
  directOnly = input(false)
  groups = computed(() => {
    const actions =
      this.service().actions?.filter(
        (action) => action.ticket && (!this.directOnly() || immediate(action))
      ) ?? []
    const rank = (a: ActionControl) => Object.keys(this.icons).indexOf(a.playback!)
    return [
      {
        playback: true,
        items: actions.filter((a) => a.playback).sort((a, b) => rank(a) - rank(b)),
      },
      { playback: false, items: actions.filter((a) => !a.playback) },
    ].filter((group) => group.items.length)
  })
  immediate = immediate
  card = input.required<DeviceControls>()
  blocked = computed(() => this.card().busy() || this.card().locked())
  run = output<ActionRequest>()
  selected = linkedSignal({
    source: () => [this.service(), this.blocked()],
    computation: (): Draft | null => null,
  })
  private form = viewChild<ElementRef<HTMLElement>>('form')

  constructor() {
    afterRenderEffect((cleanup) => {
      const form = this.form()?.nativeElement
      if (!form) return
      // Tab can leave the confirmation without dismissing it.
      const scope = form.closest('dialog') ?? form
      const escape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        this.close()
      }
      scope.addEventListener('keydown', escape)
      cleanup(() => scope.removeEventListener('keydown', escape))
      form.querySelector<HTMLElement>('input, select, button')?.focus()
    })
  }

  open(action: ActionControl, opener: HTMLButtonElement) {
    if (this.blocked() || this.selected() || !this.service().actions?.includes(action)) return
    if (immediate(action)) {
      this.run.emit({ action, inputs: [] })
      return
    }
    if (!this.card().beginEdit(this.cancel)) return
    this.selected.set({
      action,
      opener,
      fields: action.inputs.map((input) => ({ ...input, value: NaN })),
    })
  }

  cancel = () => {
    this.card().endEdit(this.cancel)
    this.selected.set(null)
  }

  ngOnDestroy() {
    this.card().endEdit(this.cancel)
  }

  close() {
    const draft = this.selected()
    this.cancel()
    draft?.opener.focus()
  }

  options({ min, max, step }: ActionControl['inputs'][number]['domain']) {
    const count = (max - min) / step + 1
    return count <= 8 ? Array.from({ length: count }, (_, i) => min + i * step) : undefined
  }

  amount(value: string) {
    return value === '' ? NaN : Number(value)
  }

  valid(draft: Draft) {
    return (
      !this.blocked() &&
      this.selected() === draft &&
      draft.fields.every(
        ({ domain, value }) =>
          Number.isSafeInteger(value) &&
          value >= domain.min &&
          value <= domain.max &&
          (value - domain.min) % domain.step === 0
      )
    )
  }

  confirm(draft: Draft) {
    if (!this.valid(draft)) return
    this.close()
    this.run.emit({
      action: draft.action,
      inputs: draft.fields.map(({ piid, value }) => ({ piid, value })),
    })
  }
}
