import { Component, computed, input, linkedSignal } from '@angular/core'
import { deviceImageUrl } from '../data/device-images'
import type { Device } from '../types'

// Only the illustration uses these names. Capabilities come from the device.
const categories = new Map([
  ['light', 'light'],
  ['ceiling-light', 'light'],
  ['desk-lamp', 'light'],
  ['outlet', 'plug'],
  ['plug', 'plug'],
  ['switch', 'switch'],
  ['fan', 'fan'],
  ['vacuum', 'vacuum'],
  ['robot-cleaner', 'vacuum'],
  ['speaker', 'speaker'],
  ['wifispeaker', 'speaker'],
  ['camera', 'camera'],
])

@Component({
  selector: 'app-device-thumbnail',
  host: {
    class: 'block size-[36px] shrink-0 rounded-full bg-base-200 text-base-content/75',
    'aria-hidden': 'true',
    '[class.device-lit]': 'powered()',
    '[class.device-offline]': 'offline()',
    '[class.text-base-content/60]': 'powered() === false',
  },
  template: `
    @for (url of urls(); track url) {
      <img
        class="size-full object-contain"
        alt=""
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
        [src]="url"
        (error)="urls.set([])"
      />
    } @empty {
      <svg
        class="size-full p-[7px]"
        viewBox="0 0 32 32"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        @switch (category()) {
          @case ('light') {
            <path d="M12 22c0-5-5-5-5-11a9 9 0 0 1 18 0c0 6-5 6-5 11z" />
            <path d="M16 22v-7l-3-3m3 3 3-3M12 25h8m-6 3h4" />
          }
          @case ('plug') {
            <path class="fill-accent/50" d="M7 11h18v4a9 9 0 0 1-18 0z" />
            <path d="M11 11V4m10 7V4m-5 20v5M5 11h22m-9 4-4 3h4" />
          }
          @case ('switch') {
            <rect x="5" y="3" width="22" height="26" rx="5" />
            <rect class="fill-accent/50" x="10" y="7" width="12" height="18" rx="2" />
            <path d="M14 11h4" />
          }
          @case ('fan') {
            <circle cx="16" cy="14" r="12" />
            <path class="fill-info/50" d="M16 14C5 7 21 0 16 14c12-6 10 12 0 0-1 14-15 3 0 0Z" />
            <path d="M16 26v3m-6 0h12" />
          }
          @case ('vacuum') {
            <circle cx="16" cy="16" r="13" />
            <circle class="fill-info/50" cx="16" cy="11" r="4" />
            <path d="M4 21q12 5 24 0m-14-2h4" />
          }
          @case ('speaker') {
            <rect x="6" y="2" width="20" height="28" rx="5" />
            <circle class="fill-secondary/40" cx="16" cy="19" r="6" />
            <circle cx="16" cy="8" r="2" />
          }
          @case ('camera') {
            <rect x="4" y="3" width="24" height="21" rx="8" />
            <circle class="fill-info/50" cx="16" cy="13.5" r="6" />
            <path d="M16 24v5m-7 0h14" />
          }
          @default {
            <rect x="4" y="4" width="24" height="24" rx="7" />
            <path class="fill-accent/50" d="M10 15l6-5 6 5v7H10z" />
            <path d="M16 22v-4" />
          }
        }
      </svg>
    }
  `,
})
export class DeviceThumbnailComponent {
  device = input.required<Device>()
  powered = input<boolean>()
  offline = input(false)
  iconOnly = input(false)

  // Key the element by URL so a late error cannot remove its replacement.
  // A failed URL stays retired until the device itself is refreshed.
  urls = linkedSignal(() => {
    if (this.iconOnly()) return []
    const url = deviceImageUrl(this.device().model)
    return url?.trim() ? [url] : []
  })

  category = computed(() => {
    const { spec_type, model } = this.device()
    const type = spec_type?.match(/^urn:miot-spec-v2:device:([^:]+):/)?.[1]
    return categories.get(type ?? '') ?? categories.get(model.split('.')[1])
  })
}
