import {
  afterRenderEffect,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core'
import { AuthService } from '../../auth.service'
import { ReadQueue } from '../../card/read-queue'
import { MiService } from '../../mi.service'
import type { Device } from '../../types'
import { DialogDirective } from '../dialog.directive'
import { HelpTipComponent } from '../help-tip.component'
import { LanSetup } from './lan-setup'

@Component({
  selector: 'app-lan-setup',
  imports: [DialogDirective, HelpTipComponent],
  templateUrl: './lan-setup-dialog.component.html',
  host: {
    '(window:focus)': 'setup()?.refreshStale()',
    '(document:visibilitychange)': 'setup()?.refreshStale()',
  },
  styles: `
    .lights {
      border: 1px solid color-mix(in oklab, var(--color-base-content) 15%, transparent);
      border-radius: var(--radius-field);
    }
    .row,
    summary {
      display: flex;
      gap: 0.625rem;
      align-items: center;
      min-height: 2.75rem;
      padding: 0.375rem 0.75rem;
    }
    summary {
      display: list-item;
      font-weight: 500;
      line-height: 2rem;
    }
    summary,
    label {
      cursor: pointer;
    }
    summary:hover,
    label:hover {
      background: var(--color-base-200);
    }
    .row + .row,
    summary + .row {
      border-top: 1px solid color-mix(in oklab, var(--color-base-content) 10%, transparent);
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
      font-weight: 400;
      font-size: 0.75rem;
      line-height: 1rem;
      opacity: 0.75;
    }
    .row > span + span {
      max-width: 51%;
      text-align: end;
      font-size: 0.8125rem;
      line-height: 1.25;
    }
    footer button {
      height: auto;
      min-height: 2.75rem;
      max-width: 100%;
      white-space: normal;
      padding-block: 0.375rem;
    }
    @media (max-width: 27rem) {
      footer button {
        width: 100%;
      }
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
  inventory = input.required<() => Device[]>()
  closed = output<boolean>()
  setup = signal<LanSetup | null>(null)

  constructor() {
    inject(DestroyRef).onDestroy(() => this.setup()?.dispose())
    afterRenderEffect(() => {
      // Wait until new cards have received their inputs. Keep the rendered
      // selection tied to this inventory even while a send waits for a slot.
      const inventory = this.inventory()
      const devices = inventory()
      const dialog = this.dialog().nativeElement
      untracked(() => {
        if (this.setup()) return this.close(false, true)
        this.setup.set(
          new LanSetup(devices, this.mi, this.queue, () => dialog.open && inventory() === devices)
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

  close(changeServer = false, forced = false) {
    const setup = this.setup()
    if (this.closing || (setup?.working() && !forced)) return
    this.closing = true
    setup?.dispose()
    this.dialog().nativeElement.close()
    this.closed.emit(changeServer)
  }
}
