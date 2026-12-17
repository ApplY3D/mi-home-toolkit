import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnInit,
  inject,
  input,
} from '@angular/core'
import { Icon } from './icon.types'

@Component({
  standalone: true,
  selector: 'app-icon',
  template: ``,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IconComponent implements OnInit {
  el = inject(ElementRef)

  icon = input.required<Icon>()

  ngOnInit() {
    fetch(`/assets/icons/${this.icon()}.svg`)
      .then((r) => r.text())
      .then((i) => (this.el.nativeElement.innerHTML = i))
  }
}

@Component({
  selector: 'app-chevron',
  template: `
    <svg
      aria-hidden="true"
      class="size-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  `,
})
export class ChevronComponent {}
