import { computed, DestroyRef, inject, Injectable, signal, type WritableSignal } from '@angular/core'
import { Router } from '@angular/router'
import { QueryClient } from '@tanstack/angular-query-experimental'
import type { Device } from './types'
import { identity } from './card/read-queue'
import { Layouts } from './card/layouts'
import { command, CommandError } from './command'
import { platform } from './platform/platform'
import type { Answer, Attempt, Prompt, QrProgress } from './platform/types'

export type { Prompt } from './platform/types'

const saveWarning =
  'Signed in, but saved accounts could not be updated. Check the saved account list and system credential store.'

export type Session = {
  id: number
  revision: number
  country: string
  account: string | null
  profile: string | null
  warning: boolean
}
type Account = {
  id: string
  // For display only. Use the ID to tell accounts apart.
  mask: string
  country: string
  status: 'Ready' | 'Expired' | 'Removing'
  profile: string
}
type Startup = {
  frontend: number
  session: Session | null
  accounts: Account[]
  restore: string | null
  warning: boolean
  // Desktop only.
  lanOnly?: boolean
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  router = inject(Router)
  queries = inject(QueryClient)
  layouts = inject(Layouts)

  private frontend = 0
  private sequence = 0
  private accountRead = 0
  // False after startup could not read the saved account index.
  private listed = true
  private lastPrompt = 0
  submittedImage = false
  private setupSession?: number
  private active = signal<Attempt | null>(null)

  session = signal<Session | null>(null)
  supportsSavedAccounts = platform.supportsSavedAccounts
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
  qr = signal<QrProgress | { kind: 'Ready' | 'Loading' | 'Stopped' } | null>(null)
  notice = signal('')
  // A lost reply belongs to the signed-in device, even across navigation
  // and replacement inventory rows. Never retain the command or its payload.
  private warnings = new Map<string, WritableSignal<boolean>>()

  commandWarning(device: Device) {
    const key = JSON.stringify([identity(device), device.uid, device.mac])
    let warning = this.warnings.get(key)
    if (!warning) {
      warning = signal(false)
      this.warnings.set(key, warning)
    }
    return warning
  }

  // One choice for every account: devices are never reached by the cloud. The
  // backend enforces it. The app starts with it, before it reads any device.
  lanOnly = signal(false)

  constructor() {
    // The Rust catalog applies its TTL, shared request and retry backoff.
    const timer = setInterval(() => {
      if (this.session() && !document.hidden) this.prepareCatalog()
    }, 60 * 60_000)
    inject(DestroyRef).onDestroy(() => clearInterval(timer))
  }

  async init() {
    const sequence = this.sequence
    const startup = await command<Startup>('frontend_ready')
    if (startup.frontend >= this.frontend) this.lanOnly.set(!!startup.lanOnly)
    if (sequence !== this.sequence || startup.frontend < this.frontend) return
    this.resetAttempt()
    this.frontend = startup.frontend
    // An unreadable index stays unreadable until the app restarts. Its empty
    // list is unknown, so it never replaces the picker or limits saved layouts.
    this.listed = !startup.warning
    if (startup.warning) this.accounts.set(startup.accounts)
    else this.setAccounts(startup.accounts)
    this.replaceSession(startup.session)
    if (startup.session) this.prepareCatalog()
    if (startup.warning) {
      this.notice.set(
        'Could not load saved accounts. Check the account list file and its permissions, then restart. You can still sign in without saving.'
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

  /** Applies at once. False if the choice is lost when the app closes. */
  async setLanOnly(only: boolean) {
    const saved = await command<boolean>('set_lan_only', { only })
    this.lanOnly.set(only)
    return saved
  }

  // Check the public device catalog while sign-in and the device list are still
  // loading. A failure only means that the first card checks it instead.
  private prepareCatalog() {
    // Local bulb commands need no catalog. Device info can fetch it on demand.
    if (this.lanOnly()) return
    command('prepare_catalog').catch(() => {})
  }

  countryName(code: string) {
    return this.countries().find(([id]) => id === code)?.[1] ?? code
  }

  takeLanSetup(sessionId: number) {
    if (sessionId !== this.setupSession || this.session()?.id !== sessionId)
      return false
    this.setupSession = undefined
    return true
  }

  // Only a complete, current list can limit saved layouts.
  private setAccounts(accounts: Account[]) {
    this.accounts.set(accounts)
    if (this.supportsSavedAccounts) this.layouts.keep(accounts.map((a) => a.profile))
  }

  // Publishing a single card marks the query successful. Keep a list error
  // visible until an accepted inventory verifies all rows.
  listRefreshFailed = signal(false)
  private inventory?: { revision: number; version: number }

  // A late reply from a detached card can still update the list, but only
  // within its original session and in the order the signed client accepted it.
  publishInventory(
    session: Session,
    { version, devices }: { version: number; devices: Device[] },
    single: boolean
  ) {
    const active = this.session()
    if (!active || active.id !== session.id || active.revision > session.revision) return
    const last = this.inventory
    if (last && last.revision === session.revision && last.version >= version) {
      // A card may have published this same snapshot before the full reply.
      if (!single && last.version === version) this.listRefreshFailed.set(false)
      return
    }
    this.inventory = { revision: session.revision, version }
    const key = ['devices', session.id]
    // A single-card refresh says nothing about the age of sibling rows.
    // A renewal, even from a card, verifies the complete inventory.
    const partial = single && session.revision === active.revision
    const state = this.queries.getQueryState(key)
    if (!partial) this.listRefreshFailed.set(false)
    else if (state?.status === 'error') this.listRefreshFailed.set(true)
    const updatedAt = partial ? (state?.dataUpdatedAt ?? 0) : undefined
    this.queries.setQueryData<Device[]>(
      key,
      (previous) => {
        if (!previous) return devices
        const rows = new Map(previous.map((device) => [device.did, device]))
        return devices.map((device) => {
          const row = rows.get(device.did)
          return row?.rowRef && row.rowRef === device.rowRef && row.localControl === device.localControl
            ? row
            : device
        })
      },
      { updatedAt }
    )
  }

  private replaceSession(session: Session | null, sameSignIn = false) {
    this.setupSession = undefined
    if (!sameSignIn) this.layouts.begin(session?.profile ?? null)
    this.session.set(session)
    this.warnings.clear()
    this.inventory = undefined
    this.listRefreshFailed.set(false)
    this.queries.clear()
    if (session?.warning) {
      this.notice.set(saveWarning)
    }
  }

  private async switchSession(
    session: Session | null,
    setupLan = false,
    sameSignIn = false
  ) {
    const previous = this.session()
    this.replaceSession(session, sameSignIn)
    if (setupLan) this.setupSession = session?.id
    // An outgoing saved session may have rotated before its last reply arrived.
    if (previous?.account || previous?.warning || session?.account || session?.warning)
      await this.refreshAccounts()
  }

  private async refreshAccounts() {
    if (!this.supportsSavedAccounts || !this.listed) return
    // The picker outlives sign-out. Only a newer read or frontend supersedes it.
    const frontend = this.frontend
    const read = ++this.accountRead
    const sequence = this.sequence
    try {
      const accounts = await command<Account[]>('saved_accounts')
      if (this.frontend === frontend && this.accountRead === read)
        this.setAccounts(accounts)
    } catch {
      if (
        this.frontend === frontend &&
        this.accountRead === read &&
        this.sequence === sequence &&
        !this.notice()
      )
        this.notice.set('Could not refresh saved accounts.')
    }
  }

  private nextAttempt(): Attempt {
    return { frontend: this.frontend, sequence: ++this.sequence }
  }

  private begin() {
    this.setupSession = undefined
    const attempt = this.nextAttempt()
    this.active.set(attempt)
    this.prompt.set(null)
    this.qr.set(null)
    this.notice.set('')
    this.lastPrompt = 0
    this.submittedImage = false
    this.retry.set(null)
    this.restoring.set(null)
    return attempt
  }

  login(
    credentials: {
      email: string
      password: string
      country: string
      remember: boolean
    },
    setupLan?: () => boolean,
    rejected?: () => void
  ) {
    const attempt = this.begin()
    // Keep credentials out of the mutation cache and scope prompts to this login.
    const prompts = (prompt: Prompt) => {
      if (
        this.active() !== attempt ||
        prompt.attempt.frontend !== attempt.frontend ||
        prompt.attempt.sequence !== attempt.sequence ||
        prompt.id <= this.lastPrompt
      )
        return
      this.lastPrompt = prompt.id
      this.prompt.set(prompt)
    }
    return this.signIn(
      attempt,
      command<Session>('login', { ...credentials, attempt }, prompts),
      setupLan,
      rejected
    )
  }

  loginQr(country: string, remember: boolean, setupLan?: () => boolean) {
    const attempt = this.begin()
    this.qr.set({ kind: 'Loading' })
    // Each command owns its channel. Never accept a late image from an old ticket.
    const progress = (event: QrProgress) => {
      if (this.active() === attempt && this.qr()?.kind !== 'Verifying')
        this.qr.set(event)
    }
    return this.signIn(
      attempt,
      command<Session, QrProgress>(
        'login_qr',
        { attempt, country, remember },
        progress
      ),
      setupLan
    )
  }

  restore(accountId: string) {
    const attempt = this.begin()
    this.restoring.set(accountId)
    const result = command<Session>('restore_account', { attempt, accountId })
    this.prepareCatalog()
    return this.signIn(attempt, result)
  }

  private async signIn(
    attempt: Attempt,
    result: Promise<Session>,
    setupLan?: () => boolean,
    rejected?: () => void
  ) {
    let session: Session
    try {
      session = await result
    } catch (error) {
      if (this.active() !== attempt) return
      const accountId = this.restoring()
      const qr = this.qr()
      this.resetAttempt()
      if (!(error instanceof CommandError)) return
      if (error.kind === 'Cancelled') {
        if (qr) this.notice.set('QR sign-in was interrupted. Request a new code to try again.')
        return
      }
      if (qr) this.qr.set({ kind: 'Stopped' })
      this.notice.set(
        qr && error.kind === 'LoginFailed'
          ? 'Could not verify QR sign-in. Check your connection or use your password.'
          : error.message
      )
      if (error.kind === 'InvalidCredentials') rejected?.()
      if (accountId && error.kind === 'SessionExpired') {
        this.markExpired(accountId)
      } else if (accountId) {
        this.retry.set(accountId)
      }
      return
    }
    if (this.active() !== attempt) {
      // Cancel may have reconciled a published session before cleanup finished.
      if (this.frontend === attempt.frontend && this.sequence === attempt.sequence)
        await this.syncAccount(session.id, session)
      return
    }
    // QR preferences may change during scanning. Only the winning attempt
    // can hand setup to the next device list, never a restore or late approval.
    const restored = this.restoring() !== null
    this.resetAttempt()
    if (!restored) this.prepareCatalog()
    await this.switchSession(session, setupLan?.())
    if (this.sequence === attempt.sequence && this.session()?.id === session.id)
      await this.router.navigateByUrl('/devices')
  }

  async forget(accountId: string) {
    if (this.forgetting() || this.loading()) return
    const attempt = this.nextAttempt()
    this.forgetting.set(accountId)
    this.notice.set('')
    this.retry.set(null)
    try {
      const accounts = await command<Account[]>('forget_account', {
        attempt,
        accountId,
      })
      if (this.frontend !== attempt.frontend) return
      if (this.sequence === attempt.sequence) {
        this.accountRead++
        this.setAccounts(accounts)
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
    this.qr.set(null)
  }

  cancel(prompt?: Prompt) {
    if (!prompt && (this.qr()?.kind === 'Stopped' || this.qr()?.kind === 'Ready')) {
      this.qr.set(null)
      this.notice.set('')
      return
    }
    const attempt = this.active()
    if (!attempt || (prompt && this.prompt() !== prompt)) return
    const previous = this.session()
    this.resetAttempt()
    return command<Session | null>('cancel_login', {
      attempt,
      promptId: prompt?.id,
    }).then(
      async (completed) => {
        if (
          this.frontend !== attempt.frontend ||
          this.sequence !== attempt.sequence ||
          this.session()?.id !== previous?.id
        )
          return
        if (completed && completed.id !== previous?.id) {
          this.notice.set('Sign-in finished before it could be cancelled.')
          await this.switchSession(completed)
        }
      },
      (error: CommandError) => {
        if (
          this.frontend === attempt.frontend &&
          this.sequence === attempt.sequence &&
          error.kind !== 'Cancelled'
        ) {
          this.notice.set(error.message)
        }
      }
    )
  }

  answer(prompt: Prompt, answer: Answer) {
    const attempt = this.active()
    if (!attempt || this.prompt() !== prompt) return
    if (answer.kind === 'Submit' && !answer.code.trim()) return
    this.submittedImage = prompt.challenge.kind === 'Captcha' && answer.kind === 'Submit'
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
    const previous = this.session()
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
    } finally {
      if (
        previous &&
        this.sequence === attempt.sequence &&
        (previous.account || previous.warning || this.accounts().length)
      )
        await this.refreshAccounts()
    }
  }

  async setCountry(sessionId: number, country: string) {
    const current = this.session()
    if (current?.id !== sessionId || current.country === country || this.qr()) return
    const session = await command<Session>('set_country', { sessionId, country })
    if (this.session()?.id !== sessionId) return
    await this.switchSession(session, false, true)
  }

  async syncAccount(sessionId: number, current: Session) {
    const active = this.session()
    if (
      active?.id !== sessionId ||
      current.id !== sessionId ||
      current.revision <= active.revision
    )
      return
    // Account metadata can also advance during protected-key cleanup.
    this.session.set(current)
    if (current.warning) this.notice.set(saveWarning)
    if (active.account || current.account) await this.refreshAccounts()
  }

  expire(sessionId: number, error: CommandError) {
    if (this.session()?.id !== sessionId) return
    this.notice.set(error.message)
    const refreshed = this.switchSession(null)
    if (!this.loading()) void this.router.navigateByUrl('/login')
    return refreshed
  }
}
