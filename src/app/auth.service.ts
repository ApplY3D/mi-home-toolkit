import { computed, inject, Injectable, signal } from '@angular/core'
import { Router } from '@angular/router'
import { QueryClient } from '@tanstack/angular-query-experimental'
import { Channel } from '@tauri-apps/api/core'
import { command, CommandError } from './command'

const saveWarning =
  'Signed in, but saved accounts could not be updated. Check your system credential store.'

type Session = { id: number; country: string; account: string | null; warning: boolean }
type Account = {
  id: string
  suffix: string
  country: string
  status: 'Ready' | 'Expired' | 'Removing'
}
type Startup = {
  frontend: number
  session: Session | null
  accounts: Account[]
  restore: string | null
  warning: boolean
}
type Attempt = { frontend: number; sequence: number }
type Delivery = 'Sms' | 'Email'
export type Prompt = {
  attempt: Attempt
  id: number
  challenge:
    | { kind: 'Captcha'; image: string }
    | { kind: 'ChooseDelivery'; options: Delivery[]; default: Delivery | null }
    | { kind: 'Verification'; channel: Delivery; retry: boolean }
}
type Answer =
  | { kind: 'Refresh' }
  | { kind: 'Select'; channel: Delivery }
  | { kind: 'Submit'; code: string }

@Injectable({ providedIn: 'root' })
export class AuthService {
  router = inject(Router)
  queries = inject(QueryClient)

  private frontend = 0
  private sequence = 0
  private accountRead = 0
  private lastPrompt = 0
  private active = signal<Attempt | null>(null)

  session = signal<Session | null>(null)
  accounts = signal<Account[]>([])
  currentAccount = computed(() =>
    this.accounts().find((a) => a.id === this.session()?.account)
  )
  restoring = signal<string | null>(null)
  forgetting = signal<string | null>(null)
  retry = signal<string | null>(null)
  countries = signal<[string, string][]>([])
  loading = computed(() => !!this.active())
  prompt = signal<Prompt | null>(null)
  notice = signal('')

  async init() {
    const sequence = this.sequence
    const startup = await command<Startup>('frontend_ready')
    if (sequence !== this.sequence || startup.frontend < this.frontend) return
    this.resetAttempt()
    this.frontend = startup.frontend
    this.accounts.set(startup.accounts)
    this.replaceSession(startup.session)
    if (startup.warning) {
      this.notice.set(
        'Could not load saved accounts. You can still sign in with a password.'
      )
    }
    this.countries.set(await command<[string, string][]>('get_countries'))
    // Let the login page render while the OS prompt or verification is pending.
    if (
      startup.restore &&
      !startup.session &&
      this.frontend === startup.frontend &&
      sequence === this.sequence
    ) {
      void this.restore(startup.restore)
    }
  }

  countryName(code: string) {
    return this.countries().find(([id]) => id === code)?.[1] ?? code
  }

  private replaceSession(session: Session | null) {
    this.session.set(session)
    this.queries.clear()
    if (session?.warning) {
      this.notice.set(saveWarning)
    }
  }

  private async refreshAccounts() {
    // The picker outlives sign-out. Only a newer read or frontend supersedes it.
    const frontend = this.frontend
    const read = ++this.accountRead
    const sequence = this.sequence
    try {
      const accounts = await command<Account[]>('saved_accounts')
      if (this.frontend === frontend && this.accountRead === read)
        this.accounts.set(accounts)
    } catch {
      if (
        this.frontend === frontend &&
        this.accountRead === read &&
        this.sequence === sequence
      )
        this.notice.set('Could not refresh saved accounts.')
    }
  }

  private nextAttempt(): Attempt {
    return { frontend: this.frontend, sequence: ++this.sequence }
  }

  private begin() {
    const attempt = this.nextAttempt()
    this.active.set(attempt)
    this.prompt.set(null)
    this.notice.set('')
    this.lastPrompt = 0
    this.retry.set(null)
    this.restoring.set(null)
    return attempt
  }

  login(credentials: {
    email: string
    password: string
    country: string
    remember: boolean
  }) {
    const attempt = this.begin()
    // The native command owns this channel until it returns. No global
    // listener and no mutation cache containing login credentials.
    const prompts = new Channel<Prompt>((prompt) => {
      if (
        this.active() !== attempt ||
        prompt.attempt.frontend !== attempt.frontend ||
        prompt.attempt.sequence !== attempt.sequence ||
        prompt.id <= this.lastPrompt
      )
        return
      this.lastPrompt = prompt.id
      this.prompt.set(prompt)
    })
    return this.signIn(
      attempt,
      command<Session>('login', { ...credentials, attempt, prompts })
    )
  }

  restore(accountId: string) {
    const attempt = this.begin()
    this.restoring.set(accountId)
    return this.signIn(
      attempt,
      command<Session>('restore_account', { attempt, accountId })
    )
  }

  private async signIn(attempt: Attempt, result: Promise<Session>) {
    let session: Session
    try {
      session = await result
    } catch (error) {
      if (this.active() !== attempt) return
      const accountId = this.restoring()
      this.resetAttempt()
      if (!(error instanceof CommandError) || error.kind === 'Cancelled') return
      this.notice.set(error.message)
      if (accountId && error.kind === 'SessionExpired') {
        this.markExpired(accountId)
      } else if (accountId) {
        this.retry.set(accountId)
      }
      return
    }
    if (this.active() !== attempt) {
      // Cancel may have reconciled a published session before cleanup finished.
      if (
        this.frontend === attempt.frontend &&
        this.sequence === attempt.sequence &&
        this.session()?.id === session.id
      ) {
        this.session.set(session)
        if (session.warning) this.notice.set(saveWarning)
        if (session.account || session.warning) await this.refreshAccounts()
      }
      return
    }
    this.resetAttempt()
    this.replaceSession(session)
    if (session.account || session.warning) await this.refreshAccounts()
    if (this.sequence === attempt.sequence && this.session() === session)
      await this.router.navigateByUrl('/devices')
  }

  async forget(accountId: string) {
    if (this.forgetting() || this.loading()) return
    const attempt = this.nextAttempt()
    this.forgetting.set(accountId)
    this.notice.set('')
    this.retry.set(null)
    try {
      const accounts = await command<Account[]>('forget_account', { attempt, accountId })
      if (this.frontend !== attempt.frontend) return
      if (this.sequence === attempt.sequence) {
        this.accountRead++
        this.accounts.set(accounts)
      } else {
        await this.refreshAccounts()
      }
    } catch {
      if (this.frontend !== attempt.frontend) return
      if (this.sequence === attempt.sequence) {
        this.notice.set(
          'Could not forget this account. Unlock your system credential store and try again.'
        )
      }
      await this.refreshAccounts()
    } finally {
      this.forgetting.set(null)
    }
  }

  private markExpired(accountId: string) {
    this.accountRead++
    this.accounts.update((accounts) =>
      accounts.map((a) =>
        a.id === accountId && a.status === 'Ready' ? { ...a, status: 'Expired' } : a
      )
    )
    if (this.session()?.account === accountId) this.replaceSession(null)
  }

  private resetAttempt() {
    this.active.set(null)
    this.restoring.set(null)
    this.prompt.set(null)
  }

  cancel(prompt?: Prompt) {
    const attempt = this.active()
    if (!attempt || (prompt && this.prompt() !== prompt)) return
    const previous = this.session()
    this.resetAttempt()
    return command<Session | null>('cancel_login', {
      attempt,
      promptId: prompt?.id,
    }).then(
      async (completed) => {
        if (this.sequence !== attempt.sequence || this.session() !== previous) return
        if (completed && completed.id !== previous?.id) {
          this.notice.set('Sign-in finished before it could be cancelled.')
          this.replaceSession(completed)
          if (completed.account || completed.warning) await this.refreshAccounts()
        }
      },
      (error: CommandError) => {
        if (this.sequence === attempt.sequence && error.kind !== 'Cancelled') {
          this.notice.set(error.message)
        }
      }
    )
  }

  answer(prompt: Prompt, answer: Answer) {
    const attempt = this.active()
    if (!attempt || this.prompt() !== prompt) return
    if (answer.kind === 'Submit' && !answer.code.trim()) return
    this.prompt.set(null)
    return command('answer_challenge', { attempt, promptId: prompt.id, answer }).catch(
      (error: CommandError) => {
        // A later prompt may already be visible when this IPC resolves.
        if (this.active() !== attempt || this.lastPrompt !== prompt.id) return
        // A timeout can close the reply channel before the login result arrives.
        // Let login report its outcome. Only cancel if delivery itself failed.
        if (error.kind === 'Cancelled' || error.kind === 'StaleChallenge') return
        this.notice.set(error.message)
        void this.cancel()
      }
    )
  }

  async logout() {
    const attempt = this.nextAttempt()
    this.resetAttempt()
    this.replaceSession(null)
    this.notice.set('')
    this.retry.set(null)
    void this.router.navigateByUrl('/login')
    try {
      await command('logout', { attempt })
    } catch {
      if (this.sequence === attempt.sequence) {
        this.notice.set(
          'Sign-out could not be confirmed. Automatic sign-in may still be enabled.'
        )
      }
    }
  }

  async setCountry(sessionId: number, country: string) {
    const session = await command<Session>('set_country', { sessionId, country })
    if (this.session()?.id !== sessionId) return
    this.replaceSession(session)
    if (session.account || session.warning) await this.refreshAccounts()
  }

  expire(sessionId: number, error: CommandError) {
    if (this.session()?.id !== sessionId) return
    const account = this.session()?.account
    if (account) this.markExpired(account)
    else this.replaceSession(null)
    this.notice.set(error.message)
    if (!this.loading()) void this.router.navigateByUrl('/login')
  }
}
