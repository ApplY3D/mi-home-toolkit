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
import { DialogDirective } from '../dialogs/dialog.directive'
import { HelpTipComponent } from '../dialogs/help-tip.component'
import { ChevronComponent, IconComponent } from '../icon/icon.component'
import { MiService } from '../mi.service'
import type { Device } from '../types'
import { DeviceControls, type DeviceNotice, type OfflineCheck } from './device-controls'
import { DeviceDetailsComponent } from './device-details.component'
import { DeviceReadingsComponent } from './device-readings.component'
import { DeviceThumbnailComponent } from './device-thumbnail.component'
import { type Layout, isGroup, shareKeys } from './device-view'
import { Layouts, type Scope } from './layouts'
import { PropertyControlComponent } from './property-control.component'
import { ShortcutOrderComponent } from './shortcut-order.component'
import { identity, ReadQueue } from './read-queue'
import { YeelightCards } from './yeelight-cards'

@Component({
  selector: 'app-device',
  host: {
    '(focusin)': 'focused = $event.target',
    '(focusout)': 'clearFocus($event)',
    '(window:focus)': 'resume()',
    '(document:visibilitychange)': 'resume()',
    '(keydown)': "(!$event.repeat || $event.key !== 'Enter')",
  },
  templateUrl: './device.component.html',
  imports: [
    ShortcutOrderComponent,
    ChevronComponent,
    IconComponent,
    DialogDirective,
    DeviceThumbnailComponent,
    DeviceDetailsComponent,
    DeviceReadingsComponent,
    PropertyControlComponent,
  ],
})
export class DeviceComponent {
  private mi = inject(MiService)
  private layouts = inject(Layouts)
  private yeelight = inject(YeelightCards)
  private queue = inject(ReadQueue)
  private destroy = inject(DestroyRef)
  private host = inject<ElementRef<HTMLElement>>(ElementRef)
  private dialog = viewChild<ElementRef<HTMLDialogElement>>('dialog')
  private opener = viewChild<ElementRef<HTMLButtonElement>>('opener')
  private refreshCard = viewChild<ElementRef<HTMLButtonElement>>('refreshCard')
  private refreshPanel = viewChild<ElementRef<HTMLButtonElement>>('refreshPanel')
  focused: EventTarget | null = null
  private visible = false
  private retryAfterCommand?: DeviceControls
  executeCommand = output<Device>()
  // The list can observe a newly inserted card before its device is bound.
  device = input<Device | null>(null)
  setupOpen = input(false)
  commandPending = input(false)
  reviewing = input(false)
  manual = computed(() => this.setupOpen() || this.commandPending() || this.reviewing())
  currentDevice = linkedSignal(() => this.device())
  refreshFailed = linkedSignal({
    source: () => [this.device(), this.controls()?.reported()],
    computation: () => false,
  })
  // A renewed client can replace every row, even when the sign-in, region
  // and device are unchanged. Only presentation survives that replacement.
  private presentation = computed(() => {
    const device = this.currentDevice()
    const session = this.mi.auth.session()
    return JSON.stringify([session?.id, session?.country, device?.uid, device && identity(device)])
  })
  // A new row reference alone is not a reason to probe an offline address again.
  // Carry only retry timing and eligibility, never a reading or its grants.
  private offlineEndpoint = computed(() => {
    const device = this.currentDevice()
    return device?.localControl
      ? JSON.stringify([this.presentation(), device.mac, device.localip])
      : null
  })
  private offlineCheck = computed(() => {
    this.offlineEndpoint()
    return signal<OfflineCheck | undefined>(undefined)
  })
  private notice = computed<DeviceNotice>(() => {
    this.presentation()
    return { message: signal('') }
  })
  panel = linkedSignal({ source: this.presentation, computation: () => false })
  details = signal(false)
  editing = signal(false)
  spinning = computed(() => this.controls()?.spinning() ?? false)
  private editor = viewChild(ShortcutOrderComponent)
  private title = viewChild<ElementRef<HTMLElement>>('title')
  private infoLink = viewChild<ElementRef<HTMLButtonElement>>('infoLink')
  private editLink = viewChild<ElementRef<HTMLButtonElement>>('editLink')
  private returning?: 'edit' | 'info' | 'raw'
  private panelScroll = 0
  private infoScroll = 0
  // A layout choice follows the account, server and device spec. Drafts
  // and grants never do. A renewal or temporary failure keeps the scope.
  private scope = computed(
    (): Scope | null => {
      const device = this.currentDevice()
      const session = this.mi.auth.session()
      if (!device?.did || !session) return null
      return {
        profile: session.profile ?? null,
        country: session.country,
        did: device.did,
        model: device.model,
        spec: device.spec_type,
        group: isGroup(device),
      }
    },
    { equal: (a, b) => JSON.stringify(a) === JSON.stringify(b) }
  )
  // The account list can arrive after the card. Then a stored choice applies.
  private stored = computed(() => {
    const scope = this.scope()
    return !!scope && this.layouts.stored(scope)
  })
  order = linkedSignal({
    source: () => (this.stored(), this.scope()),
    computation: (scope): Layout | null =>
      scope ? untracked(() => this.layouts.get(scope)) : null,
  })
  lifetime = computed(() => {
    const scope = this.scope()
    return scope ? this.layouts.lifetime(scope) : 'session'
  })
  savable = computed(() => {
    const scope = this.scope()
    return !!scope && this.layouts.savable(scope)
  })
  controls = computed(() => {
    const device = this.currentDevice()
    if (!device) return null
    // Changing the allowed route replaces the card's state. Nothing queued,
    // granted or still running under the other choice can reach the new one.
    const route = this.mi.auth.lanOnly()
    const notice = this.notice()
    return new DeviceControls(
      device,
      this.mi,
      this.queue,
      this.order,
      this.manual,
      this.commandPending,
      this.reviewing,
      notice,
      this.offlineCheck(),
      this.yeelight,
      () =>
        !this.destroy.destroyed &&
        this.currentDevice() === device &&
        this.notice() === notice &&
        this.mi.auth.session()?.id === this.mi.sessionId &&
        this.mi.auth.lanOnly() === route
    )
  })

  constructor() {
    // Share one delay across the card and panel. Fast local replies keep the refresh icon.
    afterRenderEffect((cleanup) => {
      const card = this.controls()
      if (!card?.refreshBusy()) return
      const timer = setTimeout(() => card.spinning.set(true), 300)
      cleanup(() => {
        clearTimeout(timer)
        card.spinning.set(false)
      })
    })
    afterRenderEffect(() => {
      const card = this.controls()
      const revision = this.mi.auth.session()?.revision
      untracked(() => card?.revisionChanged(revision))
    })
    afterRenderEffect(() => {
      const card = this.controls()
      if (!card?.hasLan) return
      this.yeelight.value()
      untracked(() => card.updateLanVisibility())
    })
    // A miss applies to one offline period. Even a hidden card can come
    // back online in the list. Keep unused retries without granting new ones.
    afterRenderEffect(() => {
      if (!this.currentDevice()?.isOnline) return
      this.offlineCheck().update((check) => {
        if (!check?.reason) return check
        return check.retries ? { retries: check.retries } : undefined
      })
    })
    // One saved layout serves a bulb at home and away. The first cloud report
    // moves an older choice to the shared keys.
    afterRenderEffect(() => {
      const view = this.controls()?.reported()
      const scope = this.scope()
      const order = this.order()
      if (!view || !scope || !order) return
      const shared = shareKeys(
        order,
        view.sections.flatMap((section) => section.fields)
      )
      if (shared === order) return
      untracked(() => {
        this.layouts.set(scope, shared)
        this.order.set(shared)
      })
    })
    afterRenderEffect(() => {
      const title = this.title()?.nativeElement
      if (!title) return
      const sheet = title.closest<HTMLElement>('.modal-box')
      const target = this.returning
      this.returning = undefined
      const link =
        target === 'raw'
          ? sheet?.querySelector<HTMLButtonElement>('app-device-details [aria-haspopup="dialog"]')
          : target === 'edit'
            ? untracked(this.editLink)?.nativeElement
            : target === 'info'
              ? untracked(this.infoLink)?.nativeElement
              : null
      if (sheet)
        sheet.scrollTop = link ? (target === 'raw' ? this.infoScroll : this.panelScroll) : 0
      const destination = link ?? title
      destination.focus()
    })
    afterRenderEffect(() => {
      const card = this.controls()
      if (!card || card.busy()) return
      // Keep focus on a surviving control. If a failed or changed snapshot
      // removed it, provide a stable destination without stealing outside focus.
      if (
        this.focused instanceof HTMLElement &&
        (!this.focused.isConnected || this.focused.matches(':disabled')) &&
        document.activeElement === document.body
      ) {
        if (this.details() && this.focused.matches('[aria-haspopup="dialog"]')) {
          const raw = this.dialog()?.nativeElement.querySelector<HTMLButtonElement>(
            'app-device-details [aria-haspopup="dialog"]'
          )
          if (raw) return raw.focus()
        }
        const button = this.panel() ? (this.refreshPanel() ?? this.title()) : this.refreshCard()
        button?.nativeElement.focus()
      }
    })
    // Commands invalidate both views before dispatch. A native close may
    // detach the draft, so resume the original card when the DID is free
    // even if there is no longer a dialog to receive a result.
    afterRenderEffect(() => {
      const card = this.controls()
      if (this.manual()) untracked(() => card?.hidden())
      else {
        const retry = this.retryAfterCommand
        this.retryAfterCommand = undefined
        queueMicrotask(() => {
          if (retry && retry === this.controls()) this.readStatus()
          else this.resume()
        })
      }
    })
    afterRenderEffect((cleanup) => {
      const card = this.controls()
      if (!card) return
      const observer =
        typeof IntersectionObserver === 'undefined'
          ? undefined
          : new IntersectionObserver((entries) => {
              if (card !== this.controls() || this.destroy.destroyed) return
              this.visible = entries[entries.length - 1].isIntersecting
              if (this.visible || this.panel()) this.resume()
              else card.hidden()
            })
      observer?.observe(this.host.nativeElement)
      if (!observer) {
        this.visible = true
        queueMicrotask(() => this.resume())
      }
      const unwatch = this.mi.watch(card.device, () => card.bulbChanged())
      cleanup(() => {
        unwatch()
        observer?.disconnect()
        card.dispose()
      })
    })
  }

  clearFocus(event: FocusEvent) {
    if (event.relatedTarget) this.focused = null
  }

  // The dialog clears reviewing in the same click. Wait for the input to
  // reach this card before asking for a manual read after a lost reply.
  retryCommandStatus() {
    if (this.reviewing()) this.retryAfterCommand = this.controls() ?? undefined
    else this.readStatus()
  }

  // The dialog covers the list, so its request also reads an offscreen card.
  private readStatus() {
    if (this.destroy.destroyed || document.hidden || this.manual() || this.visible || this.panel())
      this.resume(true)
    else this.controls()?.readOnce()
  }

  resume(manual = false) {
    if (this.destroy.destroyed) return
    if (document.hidden || this.manual()) this.controls()?.hidden()
    else if (this.visible || this.panel()) this.controls()?.visible(manual)
  }

  open() {
    this.opener()?.nativeElement.focus()
    this.details.set(false)
    this.editing.set(false)
    this.panel.set(true)
    this.resume()
  }

  showInfo(card: DeviceControls) {
    this.panelScroll = this.scrollTop()
    card.cancelEdit()
    this.details.set(true)
  }

  private scrollTop() {
    return this.title()?.nativeElement.closest('.modal-box')?.scrollTop ?? 0
  }

  // Rebuild Device info from the current row. Never retain a token reveal or a draft.
  returnToInfo() {
    if (this.destroy.destroyed || !this.controls() || this.panel()) return
    this.returning = 'raw'
    this.open()
    this.details.set(true)
  }

  // A placeholder from an earlier read is not a basis for a saved layout.
  edit(card: DeviceControls) {
    if (!card.reported()) return
    this.panelScroll = this.scrollTop()
    card.cancelEdit()
    this.editing.set(true)
  }

  // A repeated native dialog cancellation may be noncancelable. Handle
  // navigation before the browser starts closing the enclosing dialog.
  escapeSubview(event: KeyboardEvent) {
    if (event.key !== 'Escape' || (!this.editing() && !this.details())) return
    event.preventDefault()
    if (!event.repeat && !HelpTipComponent.dismissActive()) this.dismiss('esc')
  }

  dismiss(source: 'esc' | 'backdrop') {
    if (this.editing()) {
      if (source === 'esc' && !this.editor()?.escape()) this.back()
    } else if (source === 'esc' && this.details()) this.back()
    else this.close()
  }

  // A device change closes the editor. If a renewal could not keep the account
  // saved, the choice applies to this session only. If saving fails, the editor
  // stays open to say so and offers another try.
  save(layout: Layout | null) {
    const scope = this.scope()
    if (scope && this.mi.auth.session()?.id === this.mi.sessionId) {
      this.layouts.set(scope, layout)
      this.order.set(layout)
      if (this.lifetime() === 'failed') return
    }
    this.close()
  }

  back() {
    this.returning = this.editing() ? 'edit' : 'info'
    this.details.set(false)
    this.editing.set(false)
  }

  close() {
    this.dialog()?.nativeElement.close()
    this.panel.set(false)
    this.editing.set(false)
    this.controls()?.cancelEdit()
    if (!this.visible) this.controls()?.hidden()
    this.details.set(false)
    this.opener()?.nativeElement.focus()
  }

  command(card: DeviceControls) {
    if (
      this.controls() !== card ||
      !card.hasRaw ||
      card.rawBlocked() ||
      !this.panel() ||
      !this.details()
    )
      return
    this.infoScroll = this.scrollTop()
    this.close()
    this.executeCommand.emit(card.device)
  }

  async refreshDevice(afterCommand = false) {
    const card = this.controls()
    if (!card || card.working() || card.pending() || (this.manual() && !afterCommand)) return
    // Retry the known local address directly, even without internet access.
    if (card.lanOnly || (!afterCommand && card.local() === 'Active')) {
      this.refreshFailed.set(false)
      return card.refresh('manual')
    }
    const retryLocal = !!card.missedOffline()
    card.cancelEdit()
    card.refreshingDevice.set(true)
    const notice = card.message()
    const target = this.notice().target
    const revision = this.mi.auth.session()?.revision
    let checkStatus = false
    try {
      const updated = await this.mi.getDevice(card.device.did)
      if (this.destroy.destroyed) return
      const current = this.controls()
      const sameNotice =
        !!notice &&
        !afterCommand &&
        revision === this.mi.auth.session()?.revision &&
        current?.message === card.message &&
        current.message() === notice &&
        this.notice().target === target
      // A racing list may already have rendered an interim row. Only follow
      // the accepted inventory, never a superseded card response.
      if (current === card || (sameNotice && updated && this.mi.currentRow(updated))) {
        this.refreshFailed.set(false)
        // The replacement card starts with an automatic read.
        if (!afterCommand) this.queue.clearLanMiss(card.device)
        this.queue.replace(card.device.did, updated)
        this.currentDevice.set(updated)
      }
      const next = this.controls()
      checkStatus =
        (sameNotice || retryLocal) &&
        !!updated &&
        next?.device === updated &&
        next.message === card.message
    } catch {
      if (!this.destroy.destroyed && this.controls() === card) {
        this.refreshFailed.set(true)
        checkStatus = retryLocal
      }
    } finally {
      card.refreshingDevice.set(false)
      if (checkStatus || this.controls() === card) this.resume(checkStatus)
    }
  }
}
