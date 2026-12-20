import type { MiService } from '../mi.service'

// Start renewal while a visible card can still respond. Keep lifetime
// aligned with CONTROL_TTL and the classic LAN LIFETIME.
// See [limits](../../../docs/limits.md#freshness-and-gestures).
export const renewBefore = 30_000
const lifetime = 5 * 60_000

// Stamp before dispatch. Sleep, clock rollback and session renewal must never
// extend a grant's five-minute lifetime. A rotated ticket keeps the same age.
export class GrantStamp {
  private wall = Date.now()
  private monotonic = performance.now()
  readonly revision = this.mi.auth.session()?.revision

  constructor(private mi: MiService) {}

  current() {
    const session = this.mi.auth.session()
    return session?.id === this.mi.sessionId && session?.revision === this.revision
  }

  // Infinite after a session change or a clock rollback.
  age() {
    const wall = Date.now() - this.wall
    const elapsed = performance.now() - this.monotonic
    return !this.current() || wall < 0 || elapsed < 0 ? Infinity : Math.max(wall, elapsed)
  }

  remaining() {
    return Math.max(0, lifetime - this.age())
  }
}
