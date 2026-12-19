import { Component, input } from '@angular/core'
import type { DeviceControls } from './device-controls'

@Component({
  selector: 'app-lan-control',
  host: { class: 'block border-t border-base-content/10' },
  template: `
    @let card = controls();
    @let lan = card.lan();
    @if (
      lan &&
      lan.kind === 'Available' &&
      lan.ticket &&
      (lan.enabled === true || lan.enabled === false)
    ) {
      <button
        type="button"
        class="lan-row"
        role="switch"
        [attr.aria-label]="'LAN control · ' + card.device.name"
        aria-description="Allows Yeelight apps on your local network to control this light. Xiaomi miIO works independently."
        [attr.aria-checked]="lan.enabled"
        [attr.aria-disabled]="card.busy() || card.checkingLan()"
        [attr.aria-busy]="card.changingLan()"
        (click)="card.setLan(lan)"
      >
        <span class="min-w-0 grow"
          >LAN control
          <small [class.sr-only]="!info()"
            >Allows Yeelight apps on your local network to control this light. Xiaomi miIO works
            independently.</small
          >
        </span>
        @if (card.changingLan()) {
          <small>{{ lan.enabled ? 'Turning off…' : 'Turning on…' }}</small>
        }
        <span class="device-switch" [class.enabled]="lan.enabled" aria-hidden="true"></span>
      </button>
    } @else {
      <div class="lan-row">
        <span class="grow">LAN control</span>
        <small role="status">
          @if (!card.device.isOnline || card.readings()?.kind === 'Offline') {
            Offline
          } @else if (card.readings()?.kind === 'Renewed' || lan?.kind === 'Stale') {
            Refresh needed
          } @else if (!lan || card.checkingLan()) {
            Checking…
          } @else if (lan.kind === 'Busy') {
            Busy
          } @else {
            Unavailable
          }
        </small>
      </div>
    }
  `,
})
export class LanControlComponent {
  controls = input.required<DeviceControls>()
  info = input(false)
}
