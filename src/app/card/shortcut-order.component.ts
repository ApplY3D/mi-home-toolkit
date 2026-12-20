import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  output,
  signal,
} from '@angular/core'
import { ChevronComponent, IconComponent } from '../icon/icon.component'
import type { DeviceControls } from './device-controls'
import { DeviceThumbnailComponent } from './device-thumbnail.component'
import {
  arrangement,
  type Field,
  fixedWidth,
  type Layout,
  layoutKey,
  resolveLayout,
  shortcutLabel,
} from './device-view'
import type { Lifetime } from './layouts'
import { TileFaceComponent } from './tile-face.component'

type Drag = {
  id: number
  key: string
  origin: PointerEvent
  button: HTMLElement
  armed: boolean
  timer?: ReturnType<typeof setTimeout>
  over?: string
  offset?: string
}

@Component({
  selector: 'app-shortcut-order',
  // The enclosing dialog can also clear a selection or drag with Escape.
  changeDetection: ChangeDetectionStrategy.Eager,
  host: {
    class: 'contents',
    '(window:blur)': 'stop()',
    '(document:visibilitychange)': 'stop()',
  },
  imports: [ChevronComponent, DeviceThumbnailComponent, IconComponent, TileFaceComponent],
  templateUrl: './shortcut-order.component.html',
})
export class ShortcutOrderComponent {
  card = input.required<DeviceControls>()
  lifetime = input<Lifetime>('session')
  savable = input(false)
  saved = output<Layout | null>()
  // Done without a change. Nothing is written, even if a stored choice
  // arrived while the editor was open.
  closed = output()
  cancelled = output()
  label = shortcutLabel
  fixed = fixedWidth
  private changeDetector = inject(ChangeDetectorRef)
  private host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement
  private focusTarget = signal('h2')
  private ignoreClick = false
  drag?: Drag
  announcement = ''
  selected?: Field
  choosing = false

  // Freeze the preview and checklist together. A renewal cannot change a
  // drag target. Only layout keys and widths leave this component.
  view!: NonNullable<ReturnType<DeviceControls['view']>>
  summary = ''
  lanEnabled?: boolean
  draft = signal<Layout | null>(null)
  private loaded = signal<Layout | null>(null)
  private initial: string | null = null
  // What Done keeps. An unedited layout stays saved, even while missing grants
  // make it match the defaults. An edit back to the defaults follows them.
  choice = computed(() => {
    const draft = this.draft()
    if (draft === null || arrangement(draft) === this.initial) return draft && this.loaded()
    return arrangement(draft) === arrangement(this.view.defaults) ? null : draft
  })
  // Cancel replaces Back once Done would change the saved choice.
  changed = computed(() => arrangement(this.choice()) !== arrangement(this.loaded()))
  // This choice, or a reset, could be saved but is not.
  unsaved = computed(() => this.savable() && !this.changed() && this.lifetime() !== 'saved')
  status = computed(() => {
    if (this.unsaved() && this.lifetime() === 'failed')
      return 'Could not save on this computer. Kept until you sign out'
    if (!this.savable() || this.unsaved()) return 'Kept until you sign out'
    return this.changed() || !this.loaded()
      ? 'Changes are saved for this account on this computer'
      : 'Saved for this account on this computer'
  })
  tiles = computed(() => resolveLayout(this.layout, this.view.shortcuts))
  checklist = computed(() =>
    this.view.sections
      .map((section) => ({
        ...section,
        fields: section.fields.filter((field) => this.view.shortcuts.includes(field)),
      }))
      .filter((section) => section.fields.length)
  )

  constructor() {
    afterRenderEffect(() => {
      const selector = this.focusTarget()
      if (selector) {
        this.host.querySelector<HTMLElement>(selector)?.focus()
        this.focusTarget.set('')
      }
    })
  }

  ngOnInit() {
    const card = this.card()
    this.view = card.view()!
    this.summary = this.view.summary || card.status()
    const lan = card.lan()
    this.lanEnabled = card.showLanOnCard && lan?.kind === 'Available' ? lan.enabled : undefined
    this.rebase(card.order())
  }

  private rebase(choice: Layout | null) {
    this.loaded.set(choice)
    this.draft.set(choice)
    this.initial = arrangement(this.layout)
  }

  done() {
    if (this.changed()) this.save()
    else this.closed.emit()
  }

  // The editor stays open only if saving failed.
  save() {
    const choice = this.choice()
    this.saved.emit(choice)
    this.rebase(choice)
  }

  get layout() {
    return this.draft() ?? this.view.defaults
  }

  position(field: Field) {
    return this.tiles().findIndex((tile) => tile.field === field)
  }

  private focus(key?: string) {
    this.focusTarget.set(key ? '[data-key="' + key + '"]' : '.choose-shortcuts')
  }

  choose(open: boolean) {
    this.choosing = open
    this.selected = undefined
    this.focusTarget.set(open ? '[role=checkbox]' : '.choose-shortcuts')
  }

  select(field: Field, event: MouseEvent) {
    if (event.detail && this.ignoreClick) return
    this.choosing = false
    this.selected = this.selected === field ? undefined : field
  }

  toggle(field: Field) {
    const at = this.position(field)
    const key = layoutKey(field)
    if (at < 0) {
      this.draft.set([...this.layout, { key }])
      this.announcement = this.label(field) + ' added'
    } else {
      this.draft.set(this.layout.filter((item) => item.key !== key))
      this.announcement = this.label(field) + ' removed'
      this.selected = undefined
      if (!this.choosing) this.focus(this.tiles()[Math.min(at, this.tiles().length - 1)]?.field.key)
    }
  }

  resize(field: Field, full: boolean) {
    const key = layoutKey(field)
    if (!!this.layout.find((item) => item.key === key)?.full === full) return
    this.draft.set(
      this.layout.map((item) => (item.key !== key ? item : full ? { key, full } : { key }))
    )
    this.announcement = full ? 'Full width' : 'Auto width'
  }

  move(field: Field, to: number, refocus = false) {
    const target = this.tiles()[to]?.field
    if (!target || target === field) return
    // Keep temporarily unavailable keys in the layout, without making
    // them into new controls or shifting their width onto another field.
    const next = [...this.layout]
    const index = next.findIndex((item) => item.key === layoutKey(target))
    const [moved] = next.splice(
      next.findIndex((item) => item.key === layoutKey(field)),
      1
    )
    next.splice(index, 0, moved)
    this.draft.set(next)
    this.announcement = this.label(field) + ' moved to position ' + (to + 1)
    if (refocus) this.focus(field.key)
  }

  reset() {
    this.draft.set(null)
    this.selected = undefined
    this.choosing = false
    this.announcement = 'Default shortcuts restored'
    this.focus(this.tiles()[0]?.field.key)
  }

  escape() {
    if (this.drag) this.stop()
    else if (this.choosing) this.choose(false)
    else if (this.selected) {
      this.focus(this.selected.key)
      this.selected = undefined
    } else return false
    return true
  }

  keyDown(event: KeyboardEvent, field: Field, i: number) {
    if (this.drag) return
    if (event.key.startsWith('Arrow')) {
      event.preventDefault()
      const target = i + (['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : 1)
      if (this.selected === field) this.move(field, target, true)
      else if (this.tiles()[target]) this.focus(this.tiles()[target].field.key)
    } else if (this.selected === field && ['Delete', 'Backspace'].includes(event.key)) {
      event.preventDefault()
      this.toggle(field)
    }
  }

  start(event: PointerEvent, key: string) {
    if (event.button !== 0 || this.drag || !event.isPrimary) return
    this.ignoreClick = false
    const button = event.currentTarget as HTMLElement
    button.setPointerCapture(event.pointerId)
    const drag: Drag = {
      id: event.pointerId,
      origin: event,
      key,
      button,
      armed: event.pointerType === 'mouse',
    }
    this.drag = drag
    if (!drag.armed) {
      drag.timer = setTimeout(() => {
        drag.armed = true
        drag.offset = 'translate(0, 0)'
        this.changeDetector.markForCheck()
      }, 300)
      button.addEventListener('touchmove', this.hold, { passive: false })
    }
  }

  // Until the long press completes, a vertical swipe scrolls normally.
  private hold = (event: TouchEvent) => {
    if (this.drag?.armed && event.cancelable && event.touches.length === 1) event.preventDefault()
  }

  dragTo(event: PointerEvent) {
    const drag = this.drag
    if (!drag || drag.id !== event.pointerId) return
    const dx = event.clientX - drag.origin.clientX
    const dy = event.clientY - drag.origin.clientY
    if (!drag.offset && Math.hypot(dx, dy) < 6) return
    this.ignoreClick = true
    if (!drag.armed) return this.stop()
    drag.offset = 'translate(' + dx + 'px,' + dy + 'px)'
    drag.over =
      document
        .elementsFromPoint(event.clientX, event.clientY)
        .find((el) => el !== drag.button && el.hasAttribute('data-key') && this.host.contains(el))
        ?.getAttribute('data-key') ?? undefined
  }

  stop(event?: PointerEvent) {
    const drag = this.drag
    if (!drag || (event && drag.id !== event.pointerId)) return
    this.drag = undefined
    clearTimeout(drag.timer)
    drag.button.removeEventListener('touchmove', this.hold)
    if (event?.type !== 'pointerup') this.ignoreClick = true
    else if (drag.over) {
      this.choosing = false
      this.selected = this.view.shortcuts.find((field) => field.key === drag.key)!
      this.move(
        this.selected,
        this.tiles().findIndex((tile) => tile.field.key === drag.over),
        true
      )
    }
  }

  ngOnDestroy() {
    this.stop()
  }
}
