import {
  ChangeDetectionStrategy,
  Component,
  inject,
  OnDestroy,
  linkedSignal,
} from '@angular/core'
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms'
import { RouterLink } from '@angular/router'
import { AuthService } from '../auth.service'
import { DialogDirective } from '../dialogs/dialog.directive'
import { HelpTipComponent } from '../dialogs/help-tip.component'
import { IconComponent } from '../icon/icon.component'

@Component({
  template: `
    <form
      class="flex w-full max-w-80 flex-col gap-2"
      (ngSubmit)="login()"
      [formGroup]="form"
    >
      @if (!auth.qr() && auth.supportsSavedAccounts && auth.accounts().length) {
        <fieldset
          class="flex min-w-0 flex-col gap-2"
          [disabled]="auth.loading() || !!auth.forgetting()"
        >
          <legend class="font-semibold mb-2">Saved accounts</legend>
          @for (account of auth.accounts(); track account.id) {
            @let active = account.id === auth.session()?.account;
            <div class="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                class="btn h-auto min-h-10 min-w-0 max-w-full grow basis-40 flex-wrap justify-between py-2 whitespace-normal wrap-anywhere disabled:text-base-content/60"
                [disabled]="account.status !== 'Ready' || active"
                (click)="auth.restore(account.id)"
              >
                <span>
                  ••••{{ account.suffix }} · {{ auth.countryName(account.country) }}
                </span>
                @if (auth.restoring() === account.id) {
                  <span class="loading loading-spinner loading-xs"></span>
                } @else if (account.status === 'Expired') {
                  Expired
                } @else if (account.status === 'Removing') {
                  Unavailable
                } @else if (active) {
                  Current
                } @else if (auth.retry() === account.id) {
                  Retry
                } @else {
                  Sign in
                }
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm disabled:text-base-content/60"
                [disabled]="active"
                (click)="auth.forget(account.id)"
              >
                {{ auth.forgetting() === account.id ? 'Forgetting…' : 'Forget' }}
              </button>
            </div>
          }
          <p class="text-xs opacity-75">
            Sign out stops automatic sign-in. Forget removes a saved session from this
            computer.
          </p>
        </fieldset>
        <div
          class="divider my-1 h-auto min-h-4 text-center text-sm whitespace-normal before:basis-0 after:basis-0"
        >
          Sign in to another account
        </div>
      }
      @let qr = auth.qr();
      @if (qr) {
        <section class="flex flex-col gap-3 text-center">
          <h2 class="font-semibold">Sign in with QR code</h2>
          <p class="text-sm">
            Device server · {{ auth.countryName(form.controls.country.value) }}
          </p>
          <div role="status" class="text-sm">
            @if (qr.kind === 'Scan') {
              <img
                class="mx-auto mb-2 size-[min(14rem,38dvh)]"
                width="256"
                height="256"
                [src]="qr.image"
                alt="Xiaomi sign-in QR code"
              />
              Scan with the Xiaomi Home app and confirm sign-in on your phone. Keep this
              code private.
            } @else if (qr.kind !== 'Stopped' && qr.kind !== 'Ready') {
              <span class="loading loading-spinner loading-xs"></span>
              {{
                qr.kind === 'Loading'
                  ? 'Getting a code…'
                  : 'Approved. Checking your session…'
              }}
            }
          </div>
        </section>
      } @else {
        <fieldset
          class="flex min-w-0 flex-col gap-2"
          [disabled]="auth.loading() || !!auth.forgetting()"
        >
          <label class="input flex items-center gap-2">
            <span class="label"><app-icon icon="email" class="w-4 h-4" /></span>
            <input
              formControlName="email"
              type="text"
              placeholder="Email, phone or ID"
              aria-label="Email, phone or Xiaomi Account ID"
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
        </fieldset>
      }

      @if (auth.supportsSavedAccounts) {
        <fieldset [disabled]="auth.loading() || !!auth.forgetting()">
          <label class="flex min-h-8 cursor-pointer items-center gap-2 text-sm">
            <input
              class="checkbox checkbox-sm shrink-0"
              type="checkbox"
              formControlName="remember"
            />
            Remember me on this computer
          </label>
        </fieldset>
      }
      <div class="relative flex items-center gap-1">
        <label class="flex min-h-8 grow cursor-pointer items-center gap-2 text-sm">
          <input
            #setup
            class="checkbox checkbox-sm shrink-0"
            type="checkbox"
            aria-describedby="setup-tip"
            [checked]="setupLan()"
            [disabled]="
              (auth.loading() && (!qr || qr.kind === 'Verifying')) ||
              !!auth.forgetting()
            "
            (change)="setupLan.set(setup.checked)"
          />
          Set up LAN control after sign-in
        </label>
        <app-help-tip label="About LAN control setup" tipId="setup-tip">
          After sign-in, pick the lights to turn it on for. Nothing changes until you
          confirm.
        </app-help-tip>
      </div>

      @if (qr) {
        @if (qr.kind === 'Ready') {
          <button type="button" class="btn" (click)="loginQr()">Show QR code</button>
        }
        @if (qr.kind === 'Scan' || qr.kind === 'Stopped') {
          <button type="button" class="btn" (click)="loginQr()">Get a new code</button>
        }
        <button
          type="button"
          class="btn btn-ghost h-auto min-h-10 whitespace-normal"
          (click)="auth.cancel()"
        >
          {{ auth.loading() ? 'Cancel and use password' : 'Use password' }}
        </button>
      } @else {
        <fieldset
          class="flex min-w-0 flex-col gap-2"
          [disabled]="auth.loading() || !!auth.forgetting()"
        >
          <button
            [disabled]="form.invalid || auth.loading()"
            type="submit"
            class="btn w-full"
          >
            @if (auth.loading() && !auth.restoring()) {
              <span class="loading loading-spinner loading-xs"></span>
            } @else {
              <app-icon icon="login" class="w-4 h-4" />
            }
            Login
          </button>
          <button type="button" class="btn btn-ghost" (click)="chooseQr()">
            Sign in with QR code
          </button>
        </fieldset>
        @if (auth.loading()) {
          @if (auth.restoring()) {
            <p role="status" class="text-sm text-center">Checking saved session…</p>
          }
          <button type="button" class="btn" (click)="auth.cancel()">
            Cancel sign-in
          </button>
        } @else if (auth.session()) {
          <a routerLink="/devices" class="btn btn-link">Return to devices</a>
          <button type="button" class="btn" (click)="auth.logout()">Sign out</button>
        }
      }

      @if (auth.notice(); as notice) {
        <div role="alert" class="alert alert-error">
          <span>{{ notice }}</span>
          <button
            type="button"
            class="btn btn-sm btn-circle"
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
        <div class="modal-box flex min-w-0 max-w-sm flex-col gap-4 p-4 sm:p-6">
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
                  <p role="alert" class="text-error">
                    Incorrect code. Please try again.
                  </p>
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
  host: { class: 'flex min-h-full flex-col items-center justify-center p-3' },
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    HelpTipComponent,
    IconComponent,
    ReactiveFormsModule,
    DialogDirective,
    RouterLink,
  ],
})
export class LoginPageComponent implements OnDestroy {
  auth = inject(AuthService)
  form = inject(FormBuilder).nonNullable.group({
    email: ['', Validators.required],
    password: ['', Validators.required],
    country: ['cn', Validators.required],
    remember: false,
  })

  setupLan = linkedSignal({
    source: () => this.auth.session()?.id,
    computation: () => false,
  })

  chooseQr() {
    if (
      this.auth.loading() ||
      this.auth.forgetting() ||
      this.form.controls.country.invalid
    )
      return
    if (!this.auth.supportsSavedAccounts) return void this.loginQr()
    this.form.controls.password.reset()
    // Desktop commits Remember me when requesting the code. Choose it first,
    // then lock it for that ticket, even if phone approval races cancellation.
    this.auth.qr.set({ kind: 'Ready' })
  }

  loginQr() {
    const { country, remember, password } = this.form.controls
    if (country.invalid || this.auth.forgetting()) return
    if (this.auth.loading() && this.auth.qr()?.kind !== 'Scan') return
    password.reset()
    return this.auth.loginQr(
      country.value,
      this.auth.supportsSavedAccounts && remember.value,
      this.setupLan
    )
  }

  login() {
    if (
      this.auth.qr() ||
      this.form.invalid ||
      this.auth.loading() ||
      this.auth.forgetting()
    )
      return
    const credentials = this.form.getRawValue()
    this.form.controls.password.reset()
    return this.auth.login(credentials, this.setupLan)
  }

  ngOnDestroy() {
    this.form.controls.password.reset()
    void this.auth.cancel()
  }
}
