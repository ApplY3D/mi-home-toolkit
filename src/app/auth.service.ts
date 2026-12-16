import { computed, inject, Injectable, signal } from '@angular/core'
import { Router } from '@angular/router'
import { QueryClient } from '@tanstack/angular-query-experimental'
import { Channel } from '@tauri-apps/api/core'
import { command, CommandError } from './command'

type Session = { id: number; country: string }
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
  private lastPrompt = 0
  private active = signal<Attempt | null>(null)

  session = signal<Session | null>(null)
  countries = signal<[string, string][]>([])
  loading = computed(() => !!this.active())
  prompt = signal<Prompt | null>(null)
  notice = signal('')

  async init() {
    const startup = await command<{ frontend: number; session: Session | null }>(
      'frontend_ready'
    )
    this.resetAttempt()
    this.frontend = startup.frontend
    this.replaceSession(startup.session)
    this.countries.set(await command<[string, string][]>('get_countries'))
  }

  private replaceSession(session: Session | null) {
    this.session.set(session)
    this.queries.clear()
  }

  private nextAttempt(): Attempt {
    return { frontend: this.frontend, sequence: ++this.sequence }
  }

  login(credentials: { email: string; password: string; country: string }) {
    const attempt = this.nextAttempt()
    this.active.set(attempt)
    this.prompt.set(null)
    this.notice.set('')
    this.lastPrompt = 0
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
    return command<Session>('login', { ...credentials, attempt, prompts }).then(
      (session) => {
        if (this.active() !== attempt) return
        this.resetAttempt()
        this.replaceSession(session)
        void this.router.navigateByUrl('/devices')
      },
      (error: CommandError) => {
        if (this.active() !== attempt) return
        this.resetAttempt()
        if (error.kind !== 'Cancelled') this.notice.set(error.message)
      }
    )
  }

  private resetAttempt() {
    this.active.set(null)
    this.prompt.set(null)
  }

  cancel(prompt?: Prompt) {
    const attempt = this.active()
    if (!attempt || (prompt && this.prompt() !== prompt)) return
    const previous = this.session()
    this.resetAttempt()
    return command<Session | null>('cancel_login', { attempt, promptId: prompt?.id }).then(
      (completed) => {
        if (this.sequence !== attempt.sequence || this.session() !== previous) return
        if (completed && completed.id !== previous?.id) {
          this.replaceSession(completed)
          this.notice.set('Sign-in finished before it could be cancelled.')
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
    void this.router.navigateByUrl('/login')
    try {
      await command('logout', { attempt })
    } catch {
      if (this.sequence === attempt.sequence) {
        this.notice.set('Sign-out could not be confirmed. Close the app before leaving.')
      }
    }
  }

  async setCountry(sessionId: number, country: string) {
    const session = await command<Session>('set_country', { sessionId, country })
    if (this.session()?.id === sessionId) this.replaceSession(session)
  }

  expire(sessionId: number, error: CommandError) {
    if (this.session()?.id !== sessionId) return
    this.replaceSession(null)
    this.notice.set(error.message)
    if (!this.loading()) void this.router.navigateByUrl('/login')
  }
}
