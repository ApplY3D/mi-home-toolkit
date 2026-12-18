import type { MiService } from '../mi.service'

export const renewBefore = 30_000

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

  remaining() {
    if (!this.current()) return 0
    const wall = Date.now() - this.wall
    const elapsed = performance.now() - this.monotonic
    return wall < 0 || elapsed < 0 ? 0 : 5 * 60_000 - Math.max(wall, elapsed)
  }
}
