import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  Injector,
  OnDestroy,
  linkedSignal,
  viewChild,
} from '@angular/core'
import { takeUntilDestroyed } from '@angular/core/rxjs-interop'
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms'
import { RouterLink } from '@angular/router'
import { merge } from 'rxjs'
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
      @if (!auth.supportsSavedAccounts) {
        <p class="secondary">
          Browser sign-in requires a trusted proxy at <code>http://localhost:1304</code>.
        </p>
      }
      @if (!auth.qr() && auth.supportsSavedAccounts && auth.accounts().length) {
        <fieldset
          class="flex min-w-0 flex-col gap-2"
          aria-labelledby="accounts-title"
          [disabled]="auth.loading() || !!auth.forgetting()"
        >
          <legend
            class="relative flex w-full items-center justify-between text-base font-semibold"
          >
            <span id="accounts-title">Saved accounts</span>
            <app-help-tip label="About saved accounts" tipId="accounts-tip">
              Sign out stops automatic sign-in. Forget removes the saved session.
            </app-help-tip>
          </legend>
          @for (account of auth.accounts(); track account.id) {
            @let active = account.id === auth.session()?.account;
            <div class="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                class="btn min-w-0 grow basis-40 flex-wrap justify-between"
                [disabled]="account.status !== 'Ready' || active"
                (click)="auth.restore(account.id)"
              >
                <span>
                  {{ account.mask }} · {{ auth.countryName(account.country) }}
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
                class="btn btn-ghost btn-sm text-error"
                [disabled]="active"
                (click)="auth.forget(account.id)"
              >
                {{ auth.forgetting() === account.id ? 'Forgetting…' : 'Forget' }}
              </button>
            </div>
          }
        </fieldset>
        <div
          class="divider my-0 h-auto min-h-4 text-center text-sm whitespace-normal before:basis-0 after:basis-0"
        >
          Sign in to another account
        </div>
      }
      @let qr = auth.qr();
      @if (qr) {
        <section class="flex flex-col gap-3 text-center">
          <h2 class="text-base font-semibold">Sign in with QR code</h2>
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
          <label class="input">
            <app-icon class="secondary size-4 shrink-0" icon="email" />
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
          <label class="input">
            <app-icon class="secondary size-4 shrink-0" icon="password" />
            <input
              #password
              formControlName="password"
              type="password"
              placeholder="Password"
              aria-label="Password"
              autocomplete="current-password"
            />
          </label>

          <select class="select" formControlName="country" aria-label="Server location">
            @for (country of auth.countries(); track country[0]) {
              <option [value]="country[0]">{{ country[1] }}</option>
            }
          </select>
        </fieldset>
      }

      <div>
        @if (auth.supportsSavedAccounts) {
          <fieldset [disabled]="auth.loading() || !!auth.forgetting()">
            <label class="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input
                class="checkbox shrink-0"
                type="checkbox"
                formControlName="remember"
              />
              Remember me on this computer
            </label>
          </fieldset>
        }
        @if (!auth.lanOnly()) {
          <div class="relative flex items-center gap-1">
            <label class="flex min-h-11 grow cursor-pointer items-center gap-2 text-sm">
              <input
                #setup
                class="checkbox shrink-0"
                type="checkbox"
                aria-describedby="setup-tip"
                [checked]="setupLan()"
                [disabled]="
                  (auth.loading() && (!qr || qr.kind === 'Verifying')) ||
                  !!auth.forgetting()
                "
                (change)="setupLan.set(setup.checked)"
              />
              Set up Yeelight LAN control
            </label>
            <app-help-tip label="About Yeelight LAN control setup" tipId="setup-tip">
              After sign-in, choose lights and confirm to enable LAN control via Xiaomi Cloud.
            </app-help-tip>
          </div>
        }
      </div>

      @if (qr) {
        @if (qr.kind === 'Ready') {
          <button type="button" class="btn btn-primary" (click)="loginQr()">
            Show QR code
          </button>
        }
        @if (qr.kind === 'Scan' || qr.kind === 'Stopped') {
          <button type="button" class="btn btn-primary" (click)="loginQr()">
            Get a new code
          </button>
        }
        <button type="button" class="btn" (click)="auth.cancel()">
          {{ auth.loading() ? 'Cancel and use password' : 'Use password' }}
        </button>
      } @else {
        <fieldset
          class="flex min-w-0 flex-wrap gap-2"
          [disabled]="auth.loading() || !!auth.forgetting()"
        >
          <button
            [disabled]="form.invalid || auth.loading()"
            [attr.aria-busy]="auth.loading() && !auth.restoring()"
            type="submit"
            class="btn btn-primary grow"
          >
            @if (auth.loading() && !auth.restoring()) {
              <span class="loading loading-spinner loading-xs"></span>
            } @else {
              <app-icon icon="login" class="w-4 h-4" />
            }
            Sign in
          </button>
          <button type="button" class="btn grow" (click)="chooseQr()">
            Sign in with QR code
          </button>
        </fieldset>
        @if (auth.loading() && !auth.prompt()) {
          @if (auth.restoring()) {
            <p role="status" class="text-sm text-center">Checking saved session…</p>
          }
          <button type="button" class="btn" (click)="auth.cancel()">
            Cancel sign-in
          </button>
        } @else if (auth.session() && !auth.loading()) {
          <div class="flex flex-wrap gap-2">
            <a routerLink="/devices" class="btn btn-link grow">Return to devices</a>
            <button type="button" class="btn grow" (click)="signOut()">
              Sign out
            </button>
          </div>
        }
      }

      @if (auth.notice(); as notice) {
        <div role="alert" class="alert alert-error">
          <span>{{ notice }}</span>
          <button
            type="button"
            class="icon-button"
            aria-label="Dismiss"
            (click)="auth.notice.set('')"
          >
            <span aria-hidden="true">✕</span>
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
        class="modal not-open:hidden"
        aria-labelledby="challenge-title"
        app-dialog
        [visible]="true"
        (onEscapeClick)="auth.cancel(prompt)"
        (close)="auth.cancel(prompt)"
      >
        <div class="modal-box">
          @let challenge = prompt.challenge;
          <div class="sheet-head">
            <app-icon icon="password" class="sheet-icon" />
            <h2
              id="challenge-title"
              tabindex="-1"
              [attr.autofocus]="challenge.kind === 'ChooseDelivery' ? '' : null"
            >
              @switch (challenge.kind) {
                @case ('ChooseDelivery') {
                  Send a verification code
                }
                @case ('Captcha') {
                  Image verification
                }
                @default {
                  Two-factor authentication
                }
              }
            </h2>
          </div>
          <p class="secondary">Respond within 3 minutes.</p>
          @if (challenge.kind === 'ChooseDelivery') {
            <div class="sheet-actions">
              <button type="button" class="btn" (click)="auth.cancel(prompt)">
                Cancel sign-in
              </button>
              @for (channel of deliveryOptions(); track channel) {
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
            </div>
          } @else {
            <form
              class="contents"
              (submit)="
                $event.preventDefault();
                auth.answer(prompt, { kind: 'Submit', code: code.value.trim() })
              "
            >
              @if (challenge.kind === 'Captcha') {
                @if (auth.submittedImage) {
                  <p role="alert">Xiaomi requested another check. Enter the new image.</p>
                }
                <div class="flex flex-wrap items-center gap-2">
                  <img width="125" height="45" [src]="challenge.image" alt="CAPTCHA" />
                  <button
                    type="button"
                    class="btn btn-link"
                    (click)="auth.answer(prompt, { kind: 'Refresh' })"
                  >
                    Request new image
                  </button>
                </div>
              } @else {
                <p>
                  Enter the code sent by
                  {{ challenge.channel === 'Sms' ? 'SMS' : 'email' }}.
                </p>
                @if (challenge.retry) {
                  <p role="alert">Incorrect code. Try again.</p>
                }
              }
              <label class="field">
                {{
                  challenge.kind === 'Captcha'
                    ? 'Characters in the image'
                    : 'Verification code'
                }}
                <input
                  #code
                  (input)="submit.disabled = !code.value.trim()"
                  class="input"
                  required
                  autofocus
                  type="text"
                  autocorrect="off"
                  autocapitalize="none"
                  [autocomplete]="
                    challenge.kind === 'Captcha' ? 'off' : 'one-time-code'
                  "
                />
              </label>
              <div class="sheet-actions">
                <button type="button" class="btn" (click)="auth.cancel(prompt)">
                  Cancel sign-in
                </button>
                <button #submit type="submit" class="btn btn-primary" disabled>
                  Submit
                </button>
              </div>
            </form>
          }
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
    email: ['', [Validators.required, Validators.pattern(/\S/)]],
    password: ['', Validators.required],
    country: ['cn', Validators.required],
    remember: false,
  })

  private injector = inject(Injector)
  private password = viewChild<ElementRef<HTMLInputElement>>('password')
  // What was typed for the current attempt, in memory only. A definite
  // rejection puts it back in the field. Anything else drops it.
  private typed = ''
  private returned = false

  constructor() {
    const { email, country, password } = this.form.controls
    effect(() => {
      if (this.auth.loading()) password.reset()
      else this.typed = ''
    })
    // Never carry a returned password over to another account or server.
    merge(email.valueChanges, country.valueChanges)
      .pipe(takeUntilDestroyed())
      .subscribe(() => {
        this.typed = ''
        if (this.returned && password.pristine) password.reset()
        this.returned = false
      })
  }

  private rejected() {
    const typed = this.typed
    this.typed = ''
    if (!typed) return
    this.returned = true
    this.form.controls.password.setValue(typed)
    afterNextRender(
      () => {
        this.password()?.nativeElement.focus()
        this.password()?.nativeElement.select()
      },
      { injector: this.injector }
    )
  }

  signOut() {
    this.form.controls.password.reset()
    return this.auth.logout()
  }

  // Match tab order to the action row, keeping the suggested channel last.
  deliveryOptions = computed(() => {
    const prompt = this.auth.prompt()?.challenge
    if (prompt?.kind !== 'ChooseDelivery') return []
    return [...prompt.options].sort(
      (a, b) => Number(a === prompt.default) - Number(b === prompt.default)
    )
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
    this.auth.notice.set('')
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
    credentials.email = credentials.email.trim()
    this.form.controls.password.reset()
    this.typed = credentials.password
    return this.auth.login(credentials, this.setupLan, () => this.rejected())
  }

  ngOnDestroy() {
    this.typed = ''
    this.form.controls.password.reset()
    void this.auth.cancel()
  }
}
