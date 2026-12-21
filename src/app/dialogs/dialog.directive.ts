import {
  DestroyRef,
  Directive,
  ElementRef,
  EventEmitter,
  Output,
  effect,
  inject,
  input,
} from '@angular/core'
import {
  outputFromObservable,
  takeUntilDestroyed,
} from '@angular/core/rxjs-interop'
import { fromEvent, map, merge } from 'rxjs'
import { HelpTipComponent } from './help-tip.component'

@Directive({
  standalone: true,
  selector: 'dialog[app-dialog]',
})
export class DialogDirective {
  visible = input(false)
  dr = inject(DestroyRef)
  elementRef = inject<ElementRef<HTMLDialogElement>>(ElementRef)

  @Output() onBackdropClick = new EventEmitter<void>()
  @Output() onEscapeClick = new EventEmitter<void>()
  onClose = outputFromObservable(
    merge(
      this.onBackdropClick.pipe(map(() => 'backdrop' as const)),
      this.onEscapeClick.pipe(map(() => 'esc' as const))
    )
  )

  constructor() {
    // Drags across the box boundary in either direction can click the dialog.
    // Only a primary press on the backdrop in this opening can close it.
    let outside = false
    effect(() => {
      const isVisible = this.visible()
      const dialog = this.elementRef.nativeElement
      outside = false
      if (isVisible) {
        // A pinned tip may never get a focusout event in WebKit.
        HelpTipComponent.dismissActive()
        dialog.showModal()
      } else dialog.close()
    })

    fromEvent<PointerEvent>(this.elementRef.nativeElement, 'pointerdown')
      .pipe(takeUntilDestroyed(this.dr))
      .subscribe((event) => (outside = !event.button && event.target === event.currentTarget))

    merge(
      fromEvent(this.elementRef.nativeElement, 'pointerup'),
      fromEvent(this.elementRef.nativeElement, 'pointercancel')
    )
      .pipe(takeUntilDestroyed(this.dr))
      .subscribe((event) => {
        if (event.type === 'pointercancel' || event.target !== event.currentTarget) outside = false
      })

    fromEvent(this.elementRef.nativeElement, 'click')
      .pipe(takeUntilDestroyed(this.dr))
      .subscribe((e) => {
        if (outside && e.target === e.currentTarget) this.onBackdropClick.next()
        outside = false
      })

    fromEvent(this.elementRef.nativeElement, 'cancel')
      .pipe(takeUntilDestroyed(this.dr))
      .subscribe((e) => (e.preventDefault(), this.onEscapeClick.next()))
  }
}
