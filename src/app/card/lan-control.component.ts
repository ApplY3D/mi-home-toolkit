import { Component, input } from '@angular/core'
import { HelpTipComponent } from '../dialogs/help-tip.component'
import type { DeviceControls } from './device-controls'

@Component({
  selector: 'app-lan-control',
  host: { class: 'block border-t border-base-content/10' },
  imports: [HelpTipComponent],
  template: `
    @let card = controls();
    @let lan = card.lan();
    <div class="lan-row relative">
      <span>Yeelight LAN control</span>
      <app-help-tip class="z-10 -mx-2" label="About Yeelight LAN control" [tipId]="tipId">
        {{ explanation }}
      </app-help-tip>
      @if (
        lan &&
        lan.kind === 'Available' &&
        lan.ticket &&
        (lan.enabled === true || lan.enabled === false)
      ) {
        <button
          type="button"
          class="flex min-h-[44px] grow items-center justify-end gap-2 before:absolute before:inset-0"
          role="switch"
          [attr.aria-label]="'Yeelight LAN control · ' + card.device.name"
          [attr.aria-description]="explanation"
          [attr.aria-checked]="lan.enabled"
          [attr.aria-disabled]="card.busy() || card.checkingLan()"
          [attr.aria-busy]="card.changingLan()"
          (click)="card.setLan(lan)"
        >
          @if (card.changingLan()) {
            <small>{{ lan.enabled ? 'Turning off…' : 'Turning on…' }}</small>
          }
          <span class="device-switch" [class.enabled]="lan.enabled" aria-hidden="true"></span>
        </button>
      } @else {
        <small class="ms-auto" role="status">
          @if (!card.device.isOnline || card.cloudOffline()) {
            Offline
          } @else if (card.readings()?.kind === 'Renewed' || lan?.kind === 'Stale') {
            Refresh needed
          } @else if (card.commandPending() || card.commandUnconfirmed() || card.reviewing()) {
            Paused
          } @else if (!lan || card.checkingLan()) {
            Checking…
          } @else if (lan.kind === 'Busy') {
            Busy
          } @else {
            Unavailable
          }
        </small>
      }
    </div>
  `,
})
export class LanControlComponent {
  controls = input.required<DeviceControls>()
  private static nextTip = 0
  readonly tipId = `device-lan-tip-${LanControlComponent.nextTip++}`
  readonly explanation =
    'This Yeelight setting uses Xiaomi Cloud. Turning it on lets apps on your local network control this light without a password. The toolkit uses Xiaomi miIO for local commands.'
}
