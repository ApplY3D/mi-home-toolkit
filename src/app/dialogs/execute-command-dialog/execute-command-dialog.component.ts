import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  linkedSignal,
  model,
  output,
  signal,
} from '@angular/core'
import { FormBuilder, ReactiveFormsModule } from '@angular/forms'
import { CommandError } from '../../command'
import { isGroup } from '../../card/device-view'
import type { Device, ReadingService } from '../../types'
import { MiService } from '../../mi.service'
import { DialogDirective } from '../dialog.directive'

@Component({
  selector: 'app-execute-command-dialog',
  template: `
    <dialog
      #dialog
      class="modal not-open:hidden"
      aria-labelledby="command-title"
      app-dialog
      [visible]="!!device()"
      (onClose)="close()"
      (close)="!dialog.open && reset()"
    >
      @let busy = reply()?.status === 'pending';
      @let waiting = pendingDevices().includes(device()?.did ?? '');
      <form
        class="modal-box device-sheet"
        [formGroup]="form"
        (submit)="$event.preventDefault(); executeCommand()"
        (keydown)="(!$event.repeat || $event.key !== 'Enter')"
      >
        <h3 id="command-title" class="text-base font-semibold">
          Raw command · {{ device()?.name }}
        </h3>
        <p class="device-warning">
          Raw commands can change settings or make the device stop responding. Check the method and
          parameters before sending.
        </p>
        <label class="block text-sm font-semibold">
          Method
          <input
            type="text"
            autofocus
            required
            spellcheck="false"
            formControlName="method"
            class="input mt-1 w-full font-mono font-normal"
            autocomplete="off"
            [readonly]="busy"
          />
        </label>
        <label class="block text-sm font-semibold">
          Parameters (JSON)
          <textarea
            class="textarea mt-1 block w-full resize-y font-mono font-normal"
            formControlName="params"
            [attr.aria-invalid]="invalidJson()"
            (input)="invalidJson.set(false)"
            [readonly]="busy"
            spellcheck="false"
            autocorrect="off"
          ></textarea>
        </label>
        @if (invalidJson()) {
          <span class="block text-error" role="alert"
            >Enter valid JSON for the command parameters.</span
          >
        }
        @if (example(); as sample) {
          <div class="flex flex-wrap items-center gap-2">
            <span class="secondary">Example</span>
            <button
              type="button"
              class="btn btn-sm"
              [disabled]="busy"
              (click)="form.reset(sample); invalidJson.set(false)"
            >
              {{ sample.label }}
            </button>
          </div>
        }
        <label class="block text-sm" [hidden]="!reply()">
          Result
          <textarea
            readonly
            class="textarea mt-1 block w-full resize-y font-mono font-normal"
            [class.textarea-error]="reply()?.status === 'error'"
            [class.textarea-success]="reply()?.status === 'success'"
            spellcheck="false"
            [value]="reply()?.text ?? ''"
          ></textarea>
        </label>
        @if (waiting && !busy) {
          <p role="status" class="text-sm">A previous command for this device is still pending.</p>
        }
        @if (device() && blocked() && !waiting) {
          <p role="status">Device updating or changed. Reopen to send another command.</p>
        }
        <div class="modal-action mt-0 flex-wrap">
          <button
            type="button"
            class="btn btn-ghost disabled:text-base-content/60"
            [disabled]="busy"
            (click)="close()"
          >
            Close
          </button>
          <button
            class="btn btn-primary disabled:text-base-content/60 aria-disabled:text-base-content/60"
            type="submit"
            [disabled]="form.invalid"
            [attr.aria-disabled]="waiting || blocked()"
            [attr.aria-busy]="busy"
          >
            Send
          </button>
        </div>
      </form>
    </dialog>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [DialogDirective, ReactiveFormsModule],
})
export class ExecuteCommandDialogComponent {
  device = model<Device | null>(null)
  services = input<ReadingService[]>()
  invalidJson = signal(false)
  example = computed(() => {
    const device = this.device()
    if (!device || isGroup(device)) return null
    if (device.lanControl)
      return { method: 'get_prop', params: '["lan_ctrl"]', label: 'Read LAN control' }
    const service = this.services()?.find((s) => s.properties.length)
    if (!service) return null
    const row = service.properties[0]
    return {
      method: 'get_properties',
      params: JSON.stringify([{ did: device.did, siid: service.siid, piid: row.piid }]),
      label: 'Read ' + row.label,
    }
  })
  blocked = input(false)
  started = output()
  completed = output()
  private miService = inject(MiService)
  private destroyRef = inject(DestroyRef)

  form = inject(FormBuilder).group({
    method: '',
    params: '',
  })

  reply = linkedSignal({
    source: this.device,
    computation: (): { status: 'pending' | 'error' | 'success'; text: string } | null => null,
  })

  // A native close can dismiss the form but cannot cancel an in-flight command.
  pendingDevices = signal<string[]>([])

  close() {
    if (this.reply()?.status !== 'pending') this.reset()
  }

  reset() {
    if (!this.device()) return
    this.invalidJson.set(false)
    this.form.reset()
    this.reply.set(null)
    this.device.set(null)
  }

  async executeCommand() {
    const device = this.device()
    const { method, params } = this.form.value
    if (
      !device?.did ||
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
    this.pendingDevices.update((ids) => [...ids, device.did])
    this.started.emit()
    // Each opening owns its reply, even when the same device is reopened.
    const pending = { status: 'pending', text: 'Loading…' } as const
    this.reply.set(pending)
    try {
      const data = await this.miService.callDevice({ did: device.did, method, params })
      if (this.destroyRef.destroyed || this.reply() !== pending) return
      this.reply.set({ status: 'success', text: JSON.stringify(data) ?? '' })
    } catch (error) {
      if (this.destroyRef.destroyed || this.reply() !== pending) return
      const text = error instanceof CommandError ? error.message : 'Command failed'
      this.reply.set({ status: 'error', text })
    } finally {
      this.pendingDevices.update((ids) => ids.filter((id) => id !== device.did))
    }
    this.completed.emit()
  }
}
