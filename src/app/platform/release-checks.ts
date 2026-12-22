import { DestroyRef, Injectable, signal } from '@angular/core'
import { version } from '../../../package.json'
import { platform } from './platform'
import { checkRelease, compareRelease, type Release, type ReleaseResult } from './release'

const hour = 60 * 60 * 1000
const day = 24 * hour
const key = 'release-check-v1'

// Release information is shared across accounts and dashboard visits.
@Injectable({ providedIn: 'root' })
export class ReleaseChecks {
  private latest = signal<Release | null>(null)
  readonly available = this.latest.asReadonly()
  readonly feedback = signal<'current' | 'ahead' | 'unavailable' | 'checking' | null>(null)
  private attempted?: number
  // When GitHub last confirmed the known update, unlike an unanswered attempt.
  private found?: number
  private pending?: Promise<ReleaseResult>

  constructor() {
    if (!platform.automaticUpdateChecks) return
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
      if (!Number.isSafeInteger(saved?.at) || saved.at > Date.now() || saved.at <= 0) return
      this.attempted = saved.at
      // A restart can interrupt the daily check. Keep the known update until the
      // next one, but never carry it further through repeated interruptions.
      const found = saved.found ?? saved.at
      if (
        this.remaining() &&
        typeof saved.tag === 'string' &&
        Number.isSafeInteger(found) &&
        found <= saved.at &&
        Date.now() - found < 2 * day
      ) {
        const result = compareRelease(version, saved.tag)
        if (typeof result === 'object') {
          this.latest.set(result)
          this.found = found
        }
      }
    } catch {
      // Invalid or disabled storage leaves this launch with an empty cache.
    }
  }

  private remaining() {
    if (this.attempted === undefined) return 0
    const age = Date.now() - this.attempted
    return age >= 0 && age < day ? day - age : 0
  }

  // Run only while the dashboard is mounted. A manual check can move the deadline.
  watch(destroy: DestroyRef) {
    if (!platform.automaticUpdateChecks) return
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      if (!this.remaining()) {
        if (!this.pending) this.feedback.set(null)
        await this.request()
      }
      // Timers can pause during sleep. Recheck the wall clock at least hourly.
      if (!destroy.destroyed) timer = setTimeout(tick, Math.min(this.remaining(), hour))
    }
    void tick()
    destroy.onDestroy(() => clearTimeout(timer))
  }

  // Only explicit checks show progress, a negative result or an error in Settings.
  async check() {
    this.feedback.set('checking')
    const result = await this.request()
    this.feedback.set(typeof result === 'string' ? result : null)
    return result
  }

  private request(): Promise<ReleaseResult> {
    if (this.pending) return this.pending
    // Record a due attempt before fetching so a failure or restart can't trigger a loop.
    // An early manual retry leaves a fresh positive intact unless it gets a valid reply.
    const at = Date.now()
    const due = platform.automaticUpdateChecks && !this.remaining()
    if (due) this.record(at, this.latest(), this.found)
    this.pending = checkRelease(version).then((result) => {
      this.pending = undefined
      // Keep the badge while checking. A manual request that crossed the
      // deadline also counts as the daily attempt, even if it failed.
      const crossed = platform.automaticUpdateChecks && !this.remaining()
      if (result !== 'unavailable' || due || crossed) {
        const release = typeof result === 'object' ? result : null
        this.latest.set(release)
        // The clock can step back meanwhile. A future attempt would look due again.
        this.record(Math.min(at, Date.now()), release)
      }
      return result
    })
    return this.pending
  }

  private record(at: number, release: Release | null, found = at) {
    if (!platform.automaticUpdateChecks) return
    this.attempted = at
    this.found = found
    const earlier = release && found !== at ? found : undefined
    try {
      localStorage.setItem(key, JSON.stringify({ at, tag: release?.tag, found: earlier }))
    } catch {
      // Still rate-limited in memory.
    }
  }
}
