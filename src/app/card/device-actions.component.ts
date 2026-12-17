import {
  afterRenderEffect,
  Component,
  ElementRef,
  input,
  linkedSignal,
  output,
  viewChild,
} from '@angular/core'
import type { ActionControl, ActionRequest, Device, ReadingService } from '../types'

type Draft = {
  action: ActionControl
  opener: HTMLButtonElement
  fields: (ActionControl['inputs'][number] & { value: number })[]
}

@Component({
  selector: 'app-device-actions',
  template: `
    <div class="mt-2 flex flex-wrap gap-2">
      @for (action of service().actions; track action.aiid) {
        <button
          #trigger
          type="button"
          class="btn btn-sm btn-outline aria-disabled:opacity-60"
          aria-haspopup="dialog"
          [attr.aria-disabled]="blocked()"
          [attr.aria-busy]="sending() === action.aiid"
          (click)="open(action, trigger)"
        >
          {{ action.label }}{{ action.kind === 'Transition' ? ' gradually' : '' }}
        </button>
      }
    </div>
    @let draft = selected();
    <dialog
      #dialog
      class="modal not-open:hidden"
      [attr.aria-label]="draft ? draft.action.label + ' · ' + device().name : null"
      (cancel)="$event.preventDefault(); close()"
      (click)="onDialogClick($event)"
    >
      @if (draft) {
        @let action = draft.action;
        <div class="modal-box space-y-3">
          <h3 class="text-lg font-bold">{{ action.label }} · {{ device().name }}</h3>
          <p>{{ device().model }} · ID ending in {{ device().did.slice(-4) }}</p>
          <p>{{ service().label }} · SIID {{ service().siid }} · AIID {{ action.aiid }}</p>
          @switch (action.kind) {
            @case ('Identify') {
              <p>The device may make a sound or flash.</p>
            }
            @case ('Playback') {
              <p>This request may affect other listeners.</p>
            }
            @case ('Adjust') {
              <p>Choose how much to change the current setting.</p>
            }
            @case ('Transition') {
              <p>Choose a target and how long the change should take.</p>
            }
          }
          @for (param of draft.fields; track param) {
            @let range = param.domain;
            <label class="block">
              {{ param.label }} ({{ param.unit }})
              @if (options(range); as values) {
                <select
                  class="select w-full"
                  #choice
                  required
                  (change)="param.value = amount(choice.value)"
                >
                  <option value="" disabled selected>Choose amount</option>
                  @for (value of values; track value) {
                    <option [value]="value">{{ value }}</option>
                  }
                </select>
              } @else {
                <input
                  #field
                  class="input w-full"
                  type="number"
                  required
                  [min]="range.min"
                  [max]="range.max"
                  [step]="range.step"
                  (input)="param.value = field.valueAsNumber"
                />
                <span class="text-xs">
                  {{ range.min }} to {{ range.max }}, step {{ range.step }}
                </span>
              }
            </label>
          }
          <div class="modal-action">
            <button type="button" class="btn btn-ghost" (click)="close()">Cancel</button>
            <button
              type="button"
              class="btn btn-primary"
              [disabled]="!valid(draft)"
              (click)="confirm(draft)"
            >
              Confirm {{ action.label }}
            </button>
          </div>
        </div>
      }
    </dialog>
  `,
})
export class DeviceActionsComponent {
  service = input.required<ReadingService>()
  device = input.required<Device>()
  blocked = input.required<boolean>()
  sending = input<number>()
  run = output<ActionRequest>()
  selected = linkedSignal({
    source: () => [this.service(), this.device(), this.blocked()],
    computation: (): Draft | null => null,
  })
  private dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog')

  constructor() {
    // A dismissal and another opening can share one render. Track the
    // draft itself and wait until its fields are mounted before showing it.
    afterRenderEffect(() => {
      const dialog = this.dialog().nativeElement
      if (!this.selected()) {
        if (dialog.open) dialog.close()
        return
      }
      dialog.showModal()
      dialog.querySelector<HTMLElement>('input, select, button')?.focus()
    })
  }

  open(action: ActionControl, opener: HTMLButtonElement) {
    if (this.blocked() || this.selected()) return
    this.selected.set({
      action,
      opener,
      fields: action.inputs.map((input) => ({ ...input, value: NaN })),
    })
  }

  onDialogClick(event: MouseEvent) {
    if (event.target === event.currentTarget) this.close()
  }

  close() {
    const dialog = this.dialog().nativeElement
    const draft = this.selected()
    if (!draft || !dialog.open) return
    const restore =
      dialog.contains(document.activeElement) || document.activeElement === document.body
    this.selected.set(null)
    dialog.close()
    // A pointer click need not have focused the opener before showModal.
    if (restore && draft.opener.isConnected) draft.opener.focus()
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
    if (!this.dialog().nativeElement.open || !this.valid(draft)) return
    this.close()
    this.run.emit({
      action: draft.action,
      inputs: draft.fields.map(({ piid, value }) => ({ piid, value })),
    })
  }
}
