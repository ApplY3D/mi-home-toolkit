import { ChangeDetectionStrategy, Component, inject, OnDestroy } from '@angular/core'
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms'
import { RouterLink } from '@angular/router'
import { AuthService } from '../auth.service'
import { DialogDirective } from '../dialogs/dialog.directive'
import { IconComponent } from '../icon/icon.component'

@Component({
  template: `
    <form class="flex flex-col gap-2 w-80" (ngSubmit)="login()" [formGroup]="form">
      <fieldset class="flex flex-col gap-2" [disabled]="auth.loading()">
        <label class="input flex items-center gap-2">
          <span class="label"><app-icon icon="email" class="w-4 h-4" /></span>
          <input
            formControlName="email"
            type="text"
            placeholder="Email/Phone/Xiaomi Account"
            autocomplete="username"
            autocorrect="off"
            autocapitalize="none"
          />
        </label>
        <label class="input flex items-center gap-2">
          <span class="label"><app-icon icon="password" class="w-4 h-4" /></span>
          <input
            formControlName="password"
            type="password"
            placeholder="Password"
            autocomplete="current-password"
          />
        </label>

        <select class="select" formControlName="country" aria-label="Server location">
          @for (country of auth.countries(); track country[0]) {
            <option [value]="country[0]">{{ country[1] }}</option>
          }
          <option disabled>If not listed, try matching from above</option>
        </select>

        <button
          [disabled]="form.invalid || auth.loading()"
          type="submit"
          class="btn w-full"
        >
          @if (auth.loading()) {
            <span class="loading loading-spinner loading-xs"></span>
          } @else {
            <app-icon icon="login" class="w-4 h-4" />
          }
          Login
        </button>
      </fieldset>
      @if (auth.loading()) {
        <button type="button" class="btn" (click)="auth.cancel()">Cancel sign-in</button>
      } @else if (auth.session()) {
        <a routerLink="/devices" class="btn btn-link">Return to devices</a>
        <button type="button" class="btn" (click)="auth.logout()">Sign out</button>
      }

      @if (auth.notice(); as notice) {
        <div role="alert" class="alert alert-error">
          <span>{{ notice }}</span>
          <button
            type="button"
            class="btn btn-sm btn-circle btn-ghost"
            aria-label="Dismiss"
            (click)="auth.notice.set('')"
          >
            ✕
          </button>
        </div>
      }
    </form>

    @let current = auth.prompt();
    @for (
      prompt of current ? [current] : [];
      track prompt.attempt.sequence + ':' + prompt.id
    ) {
      <dialog
        class="modal"
        app-dialog
        [visible]="true"
        (onClose)="auth.cancel(prompt)"
        (close)="auth.cancel(prompt)"
      >
        <div class="modal-box w-auto flex flex-col gap-4">
          @let challenge = prompt.challenge;
          @if (challenge.kind === 'ChooseDelivery') {
            <h3 class="font-bold text-lg">Send a verification code</h3>
            @for (channel of challenge.options; track channel) {
              <button
                type="button"
                class="btn"
                [class.btn-primary]="channel === challenge.default"
                (click)="auth.answer(prompt, { kind: 'Select', channel })"
              >
                {{ channel === 'Sms' ? 'SMS' : 'Email' }}
                {{ channel === challenge.default ? '(default)' : '' }}
              </button>
            }
          } @else {
            <form
              class="flex flex-col gap-3"
              (submit)="
                $event.preventDefault();
                auth.answer(prompt, { kind: 'Submit', code: code.value.trim() })
              "
            >
              @if (challenge.kind === 'Captcha') {
                <img
                  class="mx-auto"
                  width="125"
                  height="45"
                  [src]="challenge.image"
                  alt="CAPTCHA"
                />
                <button
                  type="button"
                  class="btn btn-link"
                  (click)="auth.answer(prompt, { kind: 'Refresh' })"
                >
                  Request new image
                </button>
              } @else {
                <h3 class="font-bold text-lg">Two-factor authentication</h3>
                <p>
                  Enter the code sent by
                  {{ challenge.channel === 'Sms' ? 'SMS' : 'email' }}.
                </p>
                @if (challenge.retry) {
                  <p role="alert" class="text-error">Incorrect code. Please try again.</p>
                }
              }
              <input
                #code
                (input)="submit.disabled = !code.value.trim()"
                class="input"
                required
                autofocus
                type="text"
                autocorrect="off"
                autocapitalize="none"
                [autocomplete]="challenge.kind === 'Captcha' ? 'off' : 'one-time-code'"
                [placeholder]="
                  challenge.kind === 'Captcha' ? 'CAPTCHA' : 'Verification code'
                "
              />
              <button #submit type="submit" class="btn w-full" disabled>Submit</button>
            </form>
          }
          <button type="button" class="btn" (click)="auth.cancel(prompt)">
            Cancel sign-in
          </button>
        </div>
      </dialog>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      min-height: 100%;
      justify-content: center;
      align-items: center;
    }
  `,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [IconComponent, ReactiveFormsModule, DialogDirective, RouterLink],
})
export class LoginPageComponent implements OnDestroy {
  auth = inject(AuthService)
  form = inject(FormBuilder).nonNullable.group({
    email: ['', Validators.required],
    password: ['', Validators.required],
    country: ['cn', Validators.required],
  })

  login() {
    if (this.form.invalid || this.auth.loading()) return
    const credentials = this.form.getRawValue()
    this.form.controls.password.reset()
    void this.auth.login(credentials)
  }

  ngOnDestroy() {
    this.form.controls.password.reset()
    void this.auth.cancel()
  }
}
