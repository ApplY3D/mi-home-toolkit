import { DestroyRef, Injectable, inject } from '@angular/core'

// Scoped to one device list. A replacement card for the same DID must also
// wait for the old card's in-flight request to release the device.
@Injectable()
export class ReadQueue {
  private pending = new Map<string, () => Promise<void>>()
  private active = new Set<string>()
  private destroy = inject(DestroyRef)

  enqueue(did: string, read: () => Promise<void>) {
    this.pending.set(did, read)
    this.drain()
    if (this.pending.get(did) !== read) return
    return () => {
      if (this.pending.get(did) === read) this.pending.delete(did)
    }
  }

  // Card gestures never wait. Setup batches use enqueue and check their
  // confirmation, dialog lifetime and grant again when a slot opens.
  run(did: string, work: () => Promise<void>) {
    if (this.active.has(did) || this.destroy.destroyed) return false
    this.active.add(did)
    void work().finally(() => {
      this.active.delete(did)
      this.drain()
    })
    return true
  }

  private drain() {
    if (this.destroy.destroyed) return
    for (const [did, read] of this.pending) {
      if (this.active.size >= 2) break
      if (this.active.has(did)) continue
      this.pending.delete(did)
      this.run(did, read)
    }
  }
}
