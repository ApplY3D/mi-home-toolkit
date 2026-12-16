import { Injectable } from '@angular/core'
import { BehaviorSubject } from 'rxjs'
import { platform } from './platform/platform'

@Injectable({ providedIn: 'root' })
export class ConfigService {
  systemTheme$ = new BehaviorSubject<'dark' | 'light'>('dark')

  init() {
    return platform.observeTheme((theme) => this.systemTheme$.next(theme))
  }
}
