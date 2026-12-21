import { Component, ElementRef, inject, input, signal } from '@angular/core'

@Component({
  selector: 'app-help-tip',
  host: {
    class: 'inline-flex shrink-0',
    '(mouseenter)': 'show()',
    '(mouseleave)': 'leave()',
    '(focusout)': 'dismiss()',
    '(document:keydown.escape)': 'escape($event)',
    '(document:pointerdown)': 'outside($event)',
  },
  template: `
    <button
      type="button"
      class="icon-button"
      [attr.aria-label]="label()"
      [attr.aria-describedby]="tipId()"
      (focus)="show()"
      (click)="toggle()"
    >
      <svg
        aria-hidden="true"
        class="size-4"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v5.5M12 7.5v.01" />
      </svg>
    </button>
    <span
      role="tooltip"
      [id]="tipId()"
      class="pointer-events-none absolute inset-x-0 top-full z-10 rounded-field bg-base-content px-3 py-2 text-start text-sm font-normal text-base-100 shadow-md"
      [class.invisible]="!visible()"
      ><ng-content
    /></span>
  `,
})
export class HelpTipComponent {
  tipId = input.required<string>()
  label = input.required<string>()
  visible = signal(false)
  private static active?: HelpTipComponent
  private host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement
  private pinned = false

  static dismissActive() {
    if (!HelpTipComponent.active) return false
    HelpTipComponent.active.dismiss()
    return true
  }

  show() {
    if (this.visible()) return
    HelpTipComponent.dismissActive()
    HelpTipComponent.active = this
    this.visible.set(true)
  }

  leave() {
    if (!this.pinned) this.dismiss()
  }

  toggle() {
    if (this.pinned) this.dismiss()
    else {
      this.pinned = true
      this.show()
    }
  }

  dismiss() {
    if (HelpTipComponent.active !== this) return
    HelpTipComponent.active = undefined
    this.pinned = false
    this.visible.set(false)
  }

  escape(event: Event) {
    if (!this.visible()) return
    event.preventDefault()
    this.dismiss()
  }

  outside(event: Event) {
    if (event.target instanceof Node && !this.host.contains(event.target)) this.dismiss()
  }

  ngOnDestroy() {
    this.dismiss()
  }
}
