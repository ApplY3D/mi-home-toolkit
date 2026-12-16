import { inject } from '@angular/core'
import { Router, Routes } from '@angular/router'
import { AuthService } from './auth.service'

export function loggedInGuardWithRedirect(url: string) {
  return () => {
    if (inject(AuthService).session()) return true
    return inject(Router).parseUrl(url)
  }
}

export const routes: Routes = [
  {
    path: 'login',
    loadComponent: () =>
      import('./pages/login-page.component').then((m) => m.LoginPageComponent),
  },
  {
    path: 'devices',
    loadComponent: () =>
      import('./pages/devices-page.component').then(
        (m) => m.DevicesPageComponent
      ),
    canActivate: [loggedInGuardWithRedirect('login')],
  },
  {
    path: '**',
    redirectTo: 'devices',
    pathMatch: 'full',
  },
]
