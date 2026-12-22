import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  DestroyRef,
  inject,
  input,
  output,
  signal,
} from '@angular/core'
import { FormBuilder, ReactiveFormsModule } from '@angular/forms'
import { CommandError } from '../../command'
import { identity } from '../../card/read-queue'
import { isGroup } from '../../card/device-view'
import type { Device, ReadingService } from '../../types'
import { MiService, type RawRoute } from '../../mi.service'
import { ChevronComponent, IconComponent } from '../../icon/icon.component'
import { DialogDirective } from '../dialog.directive'

@Component({
  selector: 'app-execute-command-dialog',
  template: `
    <dialog
      #dialog
      class="modal not-open:hidden"
      aria-labelledby="command-title"
      app-dialog
      [visible]="!!draft()"
      (onClose)="dismiss()"
      (close)="!dialog.open && dismiss()"
    >
      @let waiting = pendingDevices().includes(draft()?.did ?? '');
      <form
        class="modal-box"
        [formGroup]="form"
        (submit)="$event.preventDefault(); executeCommand()"
        (keydown)="(!$event.repeat || $event.key !== 'Enter')"
      >
        <div class="sheet-head">
          @if (canReturn()) {
            <button class="icon-button" type="button" title="Back" (click)="back(dialog)">
              <app-chevron class="rotate-90" /><span class="sr-only">Back</span>
            </button>
          } @else {
            <app-icon icon="terminal" class="sheet-icon" />
          }
          <h2 id="command-title">
            Raw command<small>{{ device()?.name }}</small>
          </h2>
          @if (draft()?.fromInfo) {
            <button type="button" class="icon-button" aria-label="Close" (click)="dismiss()">
              <span aria-hidden="true">✕</span>
            </button>
          }
        </div>
        <div class="sheet-body space-y-2">
          <p id="command-route" class="text-sm" aria-live="polite">
            <strong>{{ routeLabel(route()) }}</strong> · May change settings.
          </p>
          <div class="sample flex items-center justify-between gap-2">
            <label for="raw-method" class="text-sm font-semibold">Method</label>
            @if (!retired() && example(); as sample) {
              <button
                type="button"
                class="btn btn-sm min-w-0"
                [disabled]="waiting"
                (click)="form.reset(sample); invalidJson.set(false)"
              >
                <span class="truncate">{{ sample.label }}</span>
              </button>
            }
          </div>
          <div class="field">
            <input
              id="raw-method"
              type="text"
              #method
              autofocus
              required
              spellcheck="false"
              formControlName="method"
              class="input font-mono"
              autocomplete="off"
              [readonly]="waiting || retired()"
            />
          </div>
          <label class="field">
            Parameters (JSON)
            <textarea
              class="textarea resize-y font-mono"
              formControlName="params"
              [attr.aria-invalid]="invalidJson()"
              (input)="invalidJson.set(false)"
              [readonly]="waiting || retired()"
              spellcheck="false"
              autocorrect="off"
            ></textarea>
          </label>
          <label class="field">
            <span aria-live="polite"
              >{{ reply()?.status === 'error' ? 'Error' : 'Result' }}
              @if (reply(); as r) {
                · {{ attempt() }} · {{ routeLabel(r.route) }}
              }
            </span>
            <textarea
              readonly
              class="textarea resize-y font-mono"
              [class.textarea-error]="reply()?.status === 'error'"
              [class.textarea-success]="reply()?.status === 'success'"
              spellcheck="false"
              [value]="reply()?.text ?? ''"
            ></textarea>
          </label>
        </div>
        <div id="command-status" role="status" class="text-sm">
          @if (waiting) {
            <span class="delayed">Sending…</span>
          } @else if (retired()) {
            Device refreshed. Reset to start a new command.
          } @else if (invalidJson()) {
            <span role="alert" class="text-error"
              >Enter valid JSON for the command parameters.</span
            >
          } @else if (unconfirmed()) {
            No reply. Sending again may repeat the command.
          } @else if (route() && reply(); as response) {
            {{ response.status === 'success' ? 'Reply received. See Result.' : response.text }}
          }
          @if (!waiting && !retired() && !route()) {
            LAN unavailable.
            <button type="button" class="link" (click)="reviewing.set(false); retryStatus.emit()">
              Refresh status
            </button>
          }
        </div>
        <div class="sheet-actions">
          @if (waiting) {
            <button class="btn" type="button" (click)="stopWaiting(method)">Stop waiting</button>
          } @else if (draft()?.fromInfo) {
            <button type="button" class="btn" (click)="clear(method)">Reset</button>
          } @else {
            <button type="button" class="btn" (click)="dismiss()">Close</button>
          }
          <button
            class="btn btn-primary"
            type="submit"
            [disabled]="form.invalid || !method.value.trim() || retired()"
            [attr.aria-disabled]="
              form.invalid || !method.value.trim() || !!waiting || retired() || blocked()
            "
            [attr.aria-busy]="waiting"
            aria-describedby="command-route command-status"
          >
            Send
          </button>
        </div>
      </form>
    </dialog>
  `,
  styles: `
    .sheet-body p {
      min-height: 1lh;
    }
    @container sheet (width < 18em) {
      .sheet-body p {
        min-height: 2lh;
      }
    }
    .sample {
      height: 2.25rem;
    }
    .textarea {
      height: clamp(3.5rem, 11dvh, 6rem);
      min-height: 3rem;
    }
    #command-status {
      height: 2lh;
      overflow-y: auto;
    }
    .sheet-actions {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .sheet-actions .btn {
      min-height: max(44px, 2.5lh);
      height: auto;
      padding-inline: 4px;
    }
    .delayed {
      animation: reveal 0s 200ms backwards;
    }
    @keyframes reveal {
      from {
        opacity: 0;
      }
      to {
        opacity: 1;
      }
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [ChevronComponent, IconComponent, DialogDirective, ReactiveFormsModule],
})
export class ExecuteCommandDialogComponent {
  device = input<Device | null>()
  draft = signal<{
    did: string
    scope: string
    revision: number
    fromInfo: boolean
    account: string | null
    original: WeakSet<Device>
  } | null>(null)
  services = input<ReadingService[]>()
  invalidJson = signal(false)
  private sentCloud = false
  private lastExample = signal<{ method: string; params: string; label: string } | null>(null)
  example = computed(() => {
    const device = this.device()
    if (!device || isGroup(device)) return null
    if (device.lanControl)
      return { method: 'get_prop', params: '["lan_ctrl"]', label: 'Read Yeelight LAN control' }
    const service = this.services()?.find((s) => s.properties.length)
    if (!service) return this.lastExample()
    const row = service.properties[0]
    return {
      method: 'get_properties',
      params: JSON.stringify([{ did: device.did, siid: service.siid, piid: row.piid }]),
      label: 'Read ' + row.label,
    }
  })
  route = input<RawRoute | null>('Cloud')
  routeLabel(route: RawRoute | null) {
    return route === 'Cloud' ? 'Xiaomi Cloud' : 'LAN'
  }
  blocked = input(false)
  private scope(device: Device) {
    const session = this.miService.auth.session()
    return JSON.stringify([
      session?.id,
      session?.country,
      session?.profile,
      this.miService.auth.lanOnly(),
      identity(device),
      device.uid,
      device.mac,
      device.parent_model,
      device.shareFlag,
      device.name,
    ])
  }

  returned = output()
  // A cache replacement can precede the next render. Check again at the click.
  canReturn() {
    const draft = this.draft()
    const device = this.device()
    return (
      draft?.fromInfo &&
      device &&
      draft.scope === this.scope(device) &&
      draft.revision === this.miService.auth.session()?.revision &&
      this.miService.currentRow(device)
    )
  }

  back(dialog: HTMLDialogElement) {
    if (!dialog.open) return
    // Native close can synchronously clear the draft that identifies the card.
    if (this.canReturn()) this.returned.emit()
    dialog.close()
    this.dismiss()
  }

  open(device: Device, fromInfo = false) {
    const session = this.miService.auth.session()
    if (
      this.draft() ||
      !session ||
      session.id !== this.miService.sessionId ||
      !this.miService.currentRow(device) ||
      isGroup(device)
    )
      return
    // Remember exact row membership without retaining its token or references.
    this.draft.set({
      did: device.did,
      scope: this.scope(device),
      revision: session.revision,
      fromInfo,
      account: session.account,
      original: new WeakSet([device]),
    })
  }

  retired = computed(() => {
    const draft = this.draft()
    const device = this.device()
    return (
      !!draft &&
      (!device ||
        !draft.original.has(device) ||
        draft.account !== this.miService.auth.session()?.account ||
        draft.revision !== this.miService.auth.session()?.revision)
    )
  })

  constructor() {
    this.destroyRef.onDestroy(() => this.dismiss())
    effect(() => {
      const draft = this.draft()
      if (!draft) return
      const device = this.device()
      if (
        !device?.rowRef ||
        !device.isOnline ||
        draft.scope !== this.scope(device) ||
        (draft.revision === this.miService.auth.session()?.revision &&
          draft.account !== this.miService.auth.session()?.account)
      )
        this.dismiss()
    })
  }
  started = output<RawRoute>()
  unavailable = output()
  retryStatus = output()
  settled = output<Device>()
  unconfirmed = input(false)
  refreshInventory = output()
  private miService = inject(MiService)
  private destroyRef = inject(DestroyRef)

  form = inject(FormBuilder).group({
    method: '',
    params: '',
  })

  reviewing = signal(false)
  attempt = signal(0)
  reply = signal<{ status: 'pending' | 'error' | 'success'; text: string; route: RawRoute } | null>(
    null
  )

  // The UI guard outlives the form. The transport owns actual serialization.
  pendingDevices = signal<string[]>([])

  private stops = new Map<string, () => void>()
  stopWaiting(method: HTMLInputElement) {
    this.stops.get(this.draft()?.did ?? '')?.()
    method.focus()
  }

  private clearForm() {
    this.invalidJson.set(false)
    this.form.reset()
    this.attempt.set(0)
    this.reply.set(null)
  }

  clear(method: HTMLInputElement) {
    const device = this.device()
    const draft = this.draft()
    if (!draft || this.reply()?.status === 'pending') return
    if (!device || draft.scope !== this.scope(device) || !this.miService.currentRow(device))
      return this.dismiss()
    // Only an explicit reset can bind a blank form to a new inventory row.
    this.clearForm()
    this.draft.set(null)
    this.open(device, draft.fromInfo)
    method.focus()
  }

  dismiss() {
    const draft = this.draft()
    if (!draft) return
    // Resume status only on exit. Local commands never request cloud inventory.
    const device = this.device()
    if (
      this.sentCloud &&
      !this.pendingDevices().includes(draft.did) &&
      !this.destroyRef.destroyed &&
      device &&
      !this.retired() &&
      draft.scope === this.scope(device) &&
      this.miService.currentRow(device)
    )
      this.refreshInventory.emit()
    this.sentCloud = false
    this.lastExample.set(null)
    this.reviewing.set(false)
    this.clearForm()
    this.draft.set(null)
  }

  async executeCommand() {
    const device = this.device()
    const { method, params } = this.form.value
    const draft = this.draft()
    const revision = draft?.revision
    const route = this.route()
    if (
      !route ||
      !device?.did ||
      !draft ||
      this.retired() ||
      draft.scope !== this.scope(device) ||
      !this.miService.currentRow(device) ||
      revision == null ||
      isGroup(device) ||
      !method?.trim() ||
      this.blocked() ||
      this.pendingDevices().includes(device.did)
    )
      return
    if (params) {
      try {
        JSON.parse(params)
      } catch {
        this.invalidJson.set(true)
        return
      }
    }
    const did = device.did
    this.reviewing.set(true)
    this.pendingDevices.update((devices) => [...devices, did])
    this.attempt.update((count) => count + 1)
    this.lastExample.set(this.example())
    const warning = this.miService.auth.commandWarning(device)
    this.started.emit(route)
    const commandId = this.miService.commandId()
    const pending = { status: 'pending', text: '', route } as const
    this.reply.set(pending)
    // Each exchange has a 30 s transport timeout. Bound the UI attempt too.
    // Only the winner can publish or release it, even after a manual retry.
    const expired = Symbol()
    let timer: ReturnType<typeof setTimeout>
    const deadline = new Promise<typeof expired>((resolve) => {
      const stop = () => {
        this.stops.delete(did)
        resolve(expired)
        void this.miService.stopCommand(commandId)
      }
      this.stops.set(did, stop)
      timer = setTimeout(stop, 35_000)
    })
    const stop = this.stops.get(did)!
    const unregister = this.destroyRef.onDestroy(() => {
      clearTimeout(timer)
      warning.set(true)
    })
    try {
      const data = await Promise.race([
        this.miService.callDevice({
          device,
          revision,
          method,
          params,
          route,
          commandId,
          active: () => this.stops.get(did) === stop,
        }),
        deadline,
      ])
      const timedOut = data === expired
      if (this.destroyRef.destroyed) return
      warning.set(timedOut)
      if (this.reply() !== pending) return
      if (route === 'Cloud' && !timedOut) this.sentCloud = true
      this.reply.set(
        timedOut ? null : { route, status: 'success', text: JSON.stringify(data) ?? '' }
      )
    } catch (error) {
      const definite =
        error instanceof CommandError &&
        [
          'CommandInterrupted',
          'InvalidParams',
          'LanOnly',
          'RawRejected',
          'RawTooLarge',
          'RawBusy',
          'RawUnavailable',
          'RawUnsent',
        ].includes(error.kind)
      if (this.destroyRef.destroyed) return
      if (!definite || error.kind === 'CommandInterrupted') warning.set(true)
      if (this.reply() !== pending) return
      if (route === 'Cloud' && !definite) this.sentCloud = true
      const code = error instanceof CommandError ? error.xiaomiCode : undefined
      const text = definite
        ? code === undefined
          ? error.message
          : `Xiaomi rejected the command (error ${code}).`
        : code === undefined
          ? 'Request failed. Delivery unknown. Check the device before retrying.'
          : `Xiaomi returned error ${code}. The command may have run. Check the device before retrying.`
      if (error instanceof CommandError && error.kind === 'RawUnsent') this.unavailable.emit()
      this.reply.set({ route, status: 'error', text })
    } finally {
      this.stops.delete(did)
      clearTimeout(timer!)
      if (!this.destroyRef.destroyed) {
        unregister()
        this.pendingDevices.update((devices) => devices.filter((id) => id !== did))
        // A fast command can finish before the original card renders as busy.
        if (
          draft.scope === this.scope(device) &&
          revision === this.miService.auth.session()?.revision &&
          this.miService.currentRow(device)
        )
          this.settled.emit(device)
      }
    }
  }
}
