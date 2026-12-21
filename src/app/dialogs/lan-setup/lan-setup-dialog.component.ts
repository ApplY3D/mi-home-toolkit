import {
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core'
import { AuthService } from '../../auth.service'
import { supportsLan } from '../../card/device-view'
import { ReadQueue } from '../../card/read-queue'
import { ChevronComponent, IconComponent } from '../../icon/icon.component'
import { MiService } from '../../mi.service'
import type { Device } from '../../types'
import { DialogDirective } from '../dialog.directive'
import { HelpTipComponent } from '../help-tip.component'
import { LanSetup } from './lan-setup'

type Entry = { device: Device; offline: boolean }

@Component({
  selector: 'app-lan-setup',
  imports: [ChevronComponent, IconComponent, DialogDirective, HelpTipComponent],
  templateUrl: './lan-setup-dialog.component.html',
  host: {
    '(window:focus)': 'setup()?.refreshStale()',
    '(document:visibilitychange)': 'setup()?.refreshStale()',
  },
  styles: `
    .lights {
      border: 1px solid var(--line);
      border-radius: var(--radius-field);
    }
    .row:first-child {
      border-start-start-radius: inherit;
      border-start-end-radius: inherit;
    }
    .row:last-child {
      border-end-start-radius: inherit;
      border-end-end-radius: inherit;
    }
    .row {
      display: flex;
      gap: 10px;
      align-items: center;
      min-height: 48px;
      padding: 6px 12px;
    }
    label {
      cursor: pointer;
    }
    label:hover {
      background: var(--color-base-200);
    }
    .row + .row,
    summary + .row {
      border-top: 1px solid var(--line);
    }
    .row input {
      flex: none;
    }
    .row > span:first-of-type {
      flex: 1;
      min-width: 0;
      font-weight: 600;
    }
    .row small {
      display: block;
    }
    .row > span + span {
      max-width: 51%;
      text-align: end;
      font-size: 0.8125rem;
      line-height: 1.25;
    }
  `,
})
export class LanSetupDialogComponent {
  private closing = false
  private mi = inject(MiService)
  private queue = inject(ReadQueue)
  private dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog')
  private status = viewChild<ElementRef<HTMLElement>>('status')
  auth = inject(AuthService)
  country = computed(() => this.auth.countryName(this.auth.session()?.country ?? ''))
  inventory = input.required<() => Entry[]>()
  fromSettings = input(false)
  pickingServer = input(false)
  server = output()
  closed = output<boolean>()
  private serverButton = viewChild<ElementRef<HTMLButtonElement>>('serverButton')
  setup = signal<LanSetup | null>(null)

  // Renewal rotates references even when setup still shows the same lights.
  // Keep those results. GrantStamp retires the old tickets for queued writes.
  private selection = linkedSignal({
    source: () => ({
      devices: this.inventory()(),
      // Sample the revision when the cards receive their new rows.
      revision: untracked(() => this.auth.session()?.revision),
    }),
    computation: ({ devices, revision }, previous): Entry[] => {
      if (!previous || previous.source.revision === revision) return devices
      const original = previous.value
      const eligible = ({ device }: Entry) => supportsLan(device) && device.isOnline
      const targets = original.filter(eligible)
      const current = devices.filter(eligible)
      if (targets.length !== current.length) return devices
      const byId = new Map(current.map(({ device }) => [device.did, device]))
      const fields: (keyof Device)[] = [
        'did', 'model', 'spec_type', 'pid', 'parent_id', 'uid', 'mac', 'name', 'isOnline', 'lanControl',
      ]
      // A new card temporarily has no reading. Compare the actual inventory,
      // keeping the original offline exclusions for this opening.
      const same = targets.every(({ device }) => {
        const next = byId.get(device.did)
        return next && fields.every((key) => device[key] === next[key])
      })
      return same ? original : devices
    },
  })

  constructor() {
    let returning = false
    afterRenderEffect(() => {
      if (this.pickingServer()) returning = true
      else if (returning) {
        returning = false
        this.serverButton()?.nativeElement.focus()
      }
    })
    inject(DestroyRef).onDestroy(() => this.setup()?.dispose())
    afterRenderEffect(() => {
      // Wait until new cards have received their inputs. Keep the rendered
      // selection tied to this inventory even while a send waits for a slot.
      const devices = this.selection()
      const dialog = this.dialog().nativeElement
      untracked(() => {
        if (this.setup()) return this.close(false, true)
        const lights = devices.map(({ device, offline }) =>
          offline ? { ...device, isOnline: false } : device
        )
        this.setup.set(
          new LanSetup(lights, this.mi, this.queue, () => dialog.open && this.selection() === devices)
        )
      })
    })
    afterRenderEffect(() => {
      this.auth.session()
      untracked(() => this.setup()?.refreshStale())
    })
    afterRenderEffect(() => {
      const setup = this.setup()
      if (setup?.run().length) {
        setup.working()
        this.status()?.nativeElement.focus()
      }
    })
  }

  close(back = false, forced = false) {
    const setup = this.setup()
    if (this.closing || (setup?.working() && !forced)) return
    this.closing = true
    setup?.dispose()
    this.dialog().nativeElement.close()
    this.closed.emit(back && this.fromSettings())
  }
}
