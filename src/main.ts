import { bootstrapApplication } from '@angular/platform-browser'
import { appConfig } from './app/app.config'
import { AppComponent } from './app/app.component'
import { CommandError } from './app/command'

bootstrapApplication(AppComponent, appConfig).catch((error) => {
  const root = document.querySelector('app-root')
  if (!root) return
  root.textContent =
    error instanceof CommandError &&
    (error.kind === 'AlreadyRunning' || error.kind === 'DataUnavailable')
      ? error.message
      : 'Could not start Mi Home Toolkit. Reload to try again.'
})
