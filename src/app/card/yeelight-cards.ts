import { Injectable, signal } from '@angular/core'

const key = 'yeelight-cards-v1'
const choices = ['Always', 'When disabled', 'Never'] as const
type Visibility = (typeof choices)[number]

function load(): Visibility {
  try {
    const saved = localStorage.getItem(key)
    return choices.find((choice) => choice === saved) ?? 'When disabled'
  } catch {
    return 'When disabled'
  }
}

@Injectable({ providedIn: 'root' })
export class YeelightCards {
  readonly choices = choices
  private selection = signal(load())
  readonly value = this.selection.asReadonly()
  readonly unsaved = signal(false)

  choose(choice: Visibility) {
    this.selection.set(choice)
    try {
      localStorage.setItem(key, choice)
      this.unsaved.set(false)
    } catch {
      this.unsaved.set(true)
    }
  }
}
