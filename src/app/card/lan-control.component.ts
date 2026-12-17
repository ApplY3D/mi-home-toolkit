import { Component, DestroyRef, inject, input, linkedSignal } from '@angular/core'
import { MiService } from '../mi.service'
import type { Device, LanControl, WriteResult } from '../types'
import { writeMessage } from './write-message'

type View = { busy: boolean; message: string; enabled?: boolean; ticket?: string }

@Component({
  selector: 'app-lan-control',
  template: `
    @let view = state();
    <section
      aria-label="LAN Control"
      class="text-sm"
      (keydown)="(!$event.repeat || $event.key !== 'Enter')"
    >
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-semibold">LAN Control</span>
        <span role="status" aria-atomic="true">
          @if (view.enabled === true || view.enabled === false) {
            Cloud reports {{ view.enabled ? 'On' : 'Off' }}.
          } @else if (!view.busy) {
            Unknown.
          }
          {{ view.message }}
        </span>
        <button
          #readButton
          type="button"
          class="btn btn-sm btn-outline aria-disabled:opacity-60"
          [attr.aria-disabled]="view.busy"
          [attr.aria-busy]="view.busy"
          (click)="read(readButton)"
        >
          Read LAN Control
        </button>
        @if (view.ticket && view.enabled === false) {
          <button
            type="button"
            class="btn btn-sm btn-primary"
            (click)="change(view, true, readButton)"
          >
            Enable LAN Control
          </button>
        } @else if (view.ticket && view.enabled === true) {
          <button
            type="button"
            class="btn btn-sm btn-primary"
            (click)="change(view, false, readButton)"
          >
            Disable LAN Control
          </button>
        }
      </div>
      <p class="text-xs">Enabling allows local network control. Cloud values may be cached.</p>
    </section>
  `,
})
export class LanControlComponent {
  device = input.required<Device>()
  mi = inject(MiService)
  destroyRef = inject(DestroyRef)
  state = linkedSignal({
    source: this.device,
    computation: (): View => ({ busy: false, message: '' }),
  })

  private begin(readButton: HTMLButtonElement, message: string) {
    const op = { busy: true, message }
    this.state.set(op)
    const focused = document.activeElement
    if (focused !== readButton && readButton.parentElement?.contains(focused)) readButton.focus()
    return op
  }

  async read(readButton: HTMLButtonElement) {
    const device = this.device()
    if (this.destroyRef.destroyed || this.state().busy || !device.isOnline || !device.lanControl)
      return
    const op = this.begin(readButton, 'Reading…')
    const result = await this.mi
      .readLanControl(device)
      .catch((): LanControl => ({ kind: 'Unavailable' }))
    if (this.destroyRef.destroyed || this.state() !== op) return
    if (result.kind === 'Available') {
      this.state.set({ busy: false, message: '', enabled: result.enabled, ticket: result.ticket })
      return
    }
    const messages = {
      Busy: 'Device busy. Read again in a moment.',
      Stale: 'Device changed. Refresh the device.',
      Unavailable: 'LAN Control unavailable.',
      Renewed: 'Session renewed. Read again.',
    }
    this.state.set({ busy: false, message: messages[result.kind] })
  }

  async change(view: View, enabled: boolean, readButton: HTMLButtonElement) {
    const device = this.device()
    if (this.destroyRef.destroyed || this.state() !== view || view.busy) return
    if (!device.isOnline || !device.lanControl || !view.ticket) return
    if (typeof view.enabled !== 'boolean' || view.enabled === enabled) return
    const op = this.begin(readButton, enabled ? 'Enabling…' : 'Disabling…')
    const result = await this.mi
      .setLight(device, 'Lan', view.ticket, enabled)
      .catch((): WriteResult => ({ kind: 'Unknown' }))
    if (this.destroyRef.destroyed || this.state() !== op) return
    const next: View = { busy: false, message: writeMessage(result) }
    if (result.kind === 'Acknowledged') {
      const check = result.check
      if (
        (check.kind === 'Matched' || check.kind === 'Different') &&
        check.state.kind === 'Value' &&
        typeof check.state.value === 'boolean'
      ) {
        next.enabled = check.state.value
        if (check.kind === 'Matched' && !result.pending) next.ticket = check.ticket
      }
    }
    this.state.set(next)
  }
}
