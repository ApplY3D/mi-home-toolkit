import { DestroyRef, Injectable, inject, signal } from '@angular/core'
import type { Device, LanControl, Readings } from '../types'
import { answersAtHome, localBulb } from './device-view'

// User confirmations first, then first reads of visible cards, then renewals
// and optional LAN status.
export type Priority = 'interactive' | 'visible' | 'background'
const rank: Record<Priority, number> = { interactive: 0, visible: 1, background: 2 }
// Queued reads share two slots. One more is reserved for interactive reads,
// so a confirmation never waits behind unrelated slow reads.
const shared = 2
// After this many overtakes, the oldest waiting read goes next.
const overtakes = 4

type Options = {
  priority?: Priority
  // The task was replaced before it started.
  dropped?: () => void
  // The device is free again, before any queued read can take it.
  after?: () => void
}
type Task = { read: () => Promise<void>; priority: Priority } & Pick<Options, 'dropped' | 'after'>

// The same physical device, model, spec and group membership.
export function identity({ did, model, spec_type, pid, parent_id }: Device) {
  return JSON.stringify([did, model, spec_type ?? null, String(pid), parent_id ?? null])
}

// Scoped to one device list. A replacement card for the same DID must also
// wait for the old card's in-flight request to release the device.
@Injectable()
export class ReadQueue {
  // A batch of card reads can download several specifications. Notify once
  // after the last read, including when a device failed after the download.
  readonly settledReads = signal(0)
  private pending = new Map<string, Task>()
  private active = new Map<string, boolean>()
  private overtaken = 0
  private opening?: { waiting?: boolean }
  private local = new Set<string>()
  private destroy = inject(DestroyRef)
  private last = new Map<string, { device: string; scope: string; readings: Readings }>()

  // A silent light waits for manual refresh, Device info or setup.
  // Never cache a switch value or a ticket here.
  private lanMisses = new Map<string, string>()

  missedLan(device: Device) {
    return this.lanMisses.get(device.did) === identity(device)
  }

  clearLanMiss(device: Device) {
    if (this.missedLan(device)) this.lanMisses.delete(device.did)
  }

  rememberLan(device: Device, reply: LanControl) {
    if (reply.kind === 'Unavailable') this.lanMisses.set(device.did, identity(device))
    if (reply.kind === 'Available') this.clearLanMiss(device)
  }

  // A replacement card keeps the last layout while it reads. Presentation
  // only: its tickets are placeholders that no control or backend accepts.
  // The scope names the account, server and client revision.
  remember(device: Device, scope: string, readings: Readings | null) {
    if (readings?.kind !== 'Available') this.last.delete(device.did)
    else
      this.last.set(device.did, {
        device: identity(device),
        scope,
        readings: JSON.parse(JSON.stringify(readings, (k, v) => (k === 'ticket' ? 'held' : v))),
      })
  }

  recall(device: Device, scope: string) {
    const last = this.last.get(device.did)
    return last?.device === identity(device) && last.scope === scope ? last.readings : undefined
  }

  // Call with each accepted device list. Departed, newly offline, repeated and
  // changed devices lose their placeholder at once, even if they come back.
  prune(devices: Device[]) {
    const current = new Map<string, Device | null>()
    for (const device of devices) current.set(device.did, current.has(device.did) ? null : device)
    for (const did of new Set([...this.last.keys(), ...this.lanMisses.keys()]))
      this.replace(did, current.get(did))
    this.local.clear()
    for (const device of current.values()) {
      if (!device || !answersAtHome(device)) continue
      const view = this.last.get(device.did)?.readings
      if (localBulb(device) || (view?.kind === 'Available' && view.local === 'Active'))
        this.local.add(device.did)
    }
    this.opening = this.local.size ? {} : undefined
  }

  replace(did: string, device?: Device | null) {
    if (!device || !this.missedLan(device)) this.lanMisses.delete(did)
    const last = this.last.get(did)
    if (
      !device ||
      last?.device !== identity(device) ||
      (!device.isOnline && !(answersAtHome(device) && last.readings.local === 'Active'))
    )
      this.last.delete(did)
  }

  forget(did: string) {
    this.last.delete(did)
  }

  // Returns a cancel function while the read waits for a slot. A queued
  // read is never replaced by a lower priority one for the same device.
  enqueue(
    did: string,
    read: () => Promise<void>,
    { priority = 'visible', dropped, after }: Options = {}
  ) {
    const queued = this.pending.get(did)
    if (queued && rank[queued.priority] < rank[priority]) {
      dropped?.()
      return
    }
    const task: Task = { read, priority, dropped, after }
    // A replacement waits at the back of its class.
    this.pending.delete(did)
    this.pending.set(did, task)
    queued?.dropped?.()
    this.drain()
    if (this.pending.get(did) !== task) return
    return () => {
      if (this.pending.get(did) === task) this.pending.delete(did)
    }
  }

  // Card gestures never wait for a slot, only for their own device. Setup
  // batches use enqueue and check their confirmation, dialog lifetime and
  // grant again when a slot opens.
  run(did: string, work: () => Promise<void>, after?: () => void) {
    return this.start(did, work, false, after)
  }

  private start(did: string, work: () => Promise<void>, read: boolean, after?: () => void) {
    if (this.active.has(did) || this.destroy.destroyed) return false
    this.active.set(did, read)
    void work().finally(() => {
      this.active.delete(did)
      if (this.destroy.destroyed) return
      after?.()
      this.drain()
      if (read && ![...this.active.values()].some(Boolean)) this.settledReads.update((n) => n + 1)
    })
    return true
  }

  private drain() {
    while (!this.destroy.destroyed) {
      const reads = [...this.active.values()].filter(Boolean).length
      const ready = [...this.pending].filter(([did]) => !this.active.has(did))
      let next = ready.reduce<(typeof ready)[0] | undefined>(
        (best, task) => (best && rank[best[1].priority] <= rank[task[1].priority] ? best : task),
        undefined
      )
      if (!next) return
      if (next[1].priority === 'visible') {
        next = ready.find(([did, t]) => t.priority === 'visible' && this.local.has(did)) ?? next
      }
      if (reads >= shared) {
        if (reads > shared || next[1].priority !== 'interactive') return
      } else if (next === ready[0] || this.overtaken >= overtakes) {
        next = ready[0]
        this.overtaken = 0
      } else this.overtaken++
      // On a new list, let the first card start immediately. Give the other
      // slot to a visible local candidate before two catalog reads occupy both.
      const opening = this.opening
      if (opening && next[1].priority === 'visible') {
        if (this.local.has(next[0])) this.opening = undefined
        else if (reads) {
          // Intersection observers for the other cards run in this same turn.
          if (!opening.waiting) {
            opening.waiting = true
            setTimeout(() => {
              if (this.opening !== opening) return
              this.opening = undefined
              this.drain()
            }, 0)
          }
          return
        }
      }
      const [did, task] = next
      this.pending.delete(did)
      this.start(did, task.read, true, task.after)
    }
  }
}
