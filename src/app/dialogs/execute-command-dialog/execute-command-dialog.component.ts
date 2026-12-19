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
import { MiService } from '../../mi.service'
import { IconComponent } from '../../icon/icon.component'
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
      (onClose)="close()"
      (close)="!dialog.open && reset()"
    >
      @let busy = reply()?.status === 'pending';
      @let waiting = pendingDevices().includes(draft()?.did ?? '');
      <form
        class="modal-box"
        [formGroup]="form"
        (submit)="$event.preventDefault(); executeCommand()"
        (keydown)="(!$event.repeat || $event.key !== 'Enter')"
      >
        <div class="sheet-head">
          <app-icon icon="terminal" class="sheet-icon" />
          <h2 id="command-title">
            Raw command<small>{{ device()?.name }}</small>
          </h2>
        </div>
        <p class="alert alert-warning">
          Raw commands go through Xiaomi Cloud. They can change settings or make the device stop
          responding.
        </p>
        <label class="field">
          Method
          <input
            type="text"
            autofocus
            required
            spellcheck="false"
            formControlName="method"
            class="input font-mono"
            autocomplete="off"
            [readonly]="busy || retired()"
          />
        </label>
        <label class="field">
          Parameters (JSON)
          <textarea
            class="textarea resize-y font-mono"
            formControlName="params"
            [attr.aria-invalid]="invalidJson()"
            (input)="invalidJson.set(false)"
            [readonly]="busy || retired()"
            spellcheck="false"
            autocorrect="off"
          ></textarea>
        </label>
        @if (invalidJson()) {
          <span class="block text-error" role="alert"
            >Enter valid JSON for the command parameters.</span
          >
        }
        @if (!retired() && example(); as sample) {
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
        <label class="field" [hidden]="!reply()">
          Result
          <textarea
            readonly
            class="textarea resize-y font-mono"
            [class.textarea-error]="reply()?.status === 'error'"
            [class.textarea-success]="reply()?.status === 'success'"
            spellcheck="false"
            [value]="reply()?.text ?? ''"
          ></textarea>
        </label>
        @if (waiting && !busy) {
          <p role="status" class="text-sm">A previous command for this device is still pending.</p>
        }
        @if (retired() && !waiting) {
          <p role="status">Device refreshed. Copy any text you need. Reopen to send a command.</p>
        } @else if (draft() && blocked() && !waiting) {
          <p role="status">Device updating or changed. Reopen to send another command.</p>
        }
        <div class="sheet-actions">
          <button type="button" class="btn" [disabled]="busy" (click)="close()">Close</button>
          <button
            class="btn btn-primary"
            type="submit"
            [disabled]="form.invalid || retired()"
            [attr.aria-disabled]="waiting || retired() || blocked()"
            [attr.aria-busy]="busy"
          >
            @if (busy) {
              <span class="loading loading-spinner size-4"></span>
            }
            Send
          </button>
        </div>
      </form>
    </dialog>
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [IconComponent, DialogDirective, ReactiveFormsModule],
})
export class ExecuteCommandDialogComponent {
  device = input<Device | null>()
  draft = signal<{
    did: string
    scope: string
    revision: number
    original: WeakSet<Device>
  } | null>(null)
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
  private scope(device: Device) {
    const session = this.miService.auth.session()
    return JSON.stringify([
      session?.id,
      session?.country,
      session?.account,
      session?.profile,
      identity(device),
      device.uid,
      device.mac,
      device.parent_model,
      device.shareFlag,
      device.name,
    ])
  }

  open(device: Device) {
    const session = this.miService.auth.session()
    if (this.draft() || !session || !this.miService.currentRow(device) || isGroup(device)) return
    // Remember exact row membership without retaining its token or references.
    this.draft.set({
      did: device.did,
      scope: this.scope(device),
      revision: session.revision,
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
        draft.revision !== this.miService.auth.session()?.revision)
    )
  })

  constructor() {
    this.destroyRef.onDestroy(() => this.reset())
    effect(() => {
      const draft = this.draft()
      if (!draft) return
      const device = this.device()
      if (
        !device?.rowRef ||
        !device.isOnline ||
        this.miService.auth.lanOnly() ||
        draft.scope !== this.scope(device) ||
        (!this.reply() && draft.revision !== this.miService.auth.session()?.revision)
      )
        this.reset()
    })
  }
  started = output()
  completed = output()
  private miService = inject(MiService)
  private destroyRef = inject(DestroyRef)

  form = inject(FormBuilder).group({
    method: '',
    params: '',
  })

  reply = signal<{ status: 'pending' | 'error' | 'success'; text: string } | null>(null)

  // A native close can dismiss the form but cannot cancel an in-flight command.
  pendingDevices = signal<string[]>([])

  close() {
    if (this.reply()?.status !== 'pending') this.reset()
  }

  reset() {
    if (!this.draft()) return
    this.invalidJson.set(false)
    this.form.reset()
    this.reply.set(null)
    this.draft.set(null)
  }

  async executeCommand() {
    const device = this.device()
    const { method, params } = this.form.value
    const draft = this.draft()
    const revision = draft?.revision
    if (
      !device?.did ||
      !draft ||
      this.retired() ||
      draft.scope !== this.scope(device) ||
      this.miService.auth.lanOnly() ||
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
    this.pendingDevices.update((ids) => [...ids, device.did])
    this.started.emit()
    // Each opening owns its reply, even when the same device is reopened.
    const pending = { status: 'pending', text: 'Loading…' } as const
    this.reply.set(pending)
    try {
      const data = await this.miService.callDevice({ device, revision, method, params })
      if (this.destroyRef.destroyed || this.reply() !== pending) return
      this.reply.set({ status: 'success', text: JSON.stringify(data) ?? '' })
    } catch (error) {
      if (this.destroyRef.destroyed || this.reply() !== pending) return
      const text = error instanceof CommandError ? error.message : 'Command failed'
      this.reply.set({ status: 'error', text })
    } finally {
      this.pendingDevices.update((ids) => ids.filter((id) => id !== device.did))
    }
    if (!this.retired() && this.miService.currentRow(device)) this.completed.emit()
  }
}
