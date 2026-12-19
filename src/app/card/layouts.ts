import { Injectable, signal } from '@angular/core'
import type { Layout } from './device-view'

// The device list's identity for one card. The profile is a random
// preferences namespace for a saved account. It is null for other sessions.
export type Scope = {
  profile: string | null
  country: string
  did: string
  model: string
  spec?: string
  group: boolean
}

type Entry = { spec: string; layout: Layout }
export type Lifetime = 'saved' | 'session' | 'failed'

const prefix = 'card-layouts-v1:'
const shortcut = /^[A-Za-z0-9-]{1,40}$/
const hashed = /^[0-9a-z]{1,12}$/

// Pseudonymous, not encryption: per-profile names keep device IDs and models
// out of storage in clear text. A collision can only offer a default layout.
function hash(...parts: unknown[]) {
  const text = JSON.stringify(parts)
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}

function parseLayout(value: unknown): Layout | null {
  if (!Array.isArray(value)) return null
  const seen = new Set<string>()
  const layout: Layout = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return null
    const { key: k, full, ...rest } = item as Record<string, unknown>
    if (
      typeof k !== 'string' ||
      !shortcut.test(k) ||
      seen.has(k) ||
      (full !== undefined && typeof full !== 'boolean') ||
      Object.keys(rest).length
    )
      return null
    seen.add(k)
    layout.push(full ? { key: k, full } : { key: k })
  }
  return layout
}

// Drop anything unexpected. A damaged card never hides the valid ones.
function parse(raw: string | null) {
  const cards = new Map<string, Entry>()
  let data: unknown
  try {
    data = raw === null ? null : JSON.parse(raw)
  } catch {
    return cards
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return cards
  for (const [card, value] of Object.entries(data)) {
    const { spec, layout } = (value ?? {}) as Record<string, unknown>
    const parsed = parseLayout(layout)
    if (hashed.test(card) && typeof spec === 'string' && hashed.test(spec) && parsed)
      cards.set(card, { spec, layout: parsed })
  }
  return cards
}

/** Shortcut choices only. Never device data, readings, grants or credentials. */
@Injectable({ providedIn: 'root' })
export class Layouts {
  // The active sign-in's choices, including a server switch and back.
  // Explicit resets are kept as null so they also hide a saved choice.
  private memory = new Map<string, Entry | null>()
  private saved = signal(new Set<string>())
  // Choices, including resets, that last for this sign-in only. A later
  // account list never saves them on its own.
  private unsaved = signal(new Map<string, 'session' | 'failed'>())
  // Every card reads the same profile, so parse it again only when it changed.
  private parsed = { raw: null as string | null, cards: new Map<string, Entry>() }
  // The saved account's profile when this sign-in began. A renewal that cannot
  // keep the account saved drops the session's profile, not its layouts.
  private origin: string | null = null

  private storage() {
    try {
      return globalThis.localStorage ?? null
    } catch {
      return null
    }
  }

  private identity(scope: Scope) {
    return scope.profile ?? this.origin
  }

  private card(scope: Scope) {
    const profile = this.identity(scope)
    return [profile ?? '', hash(profile, scope.country, scope.did, scope.group)]
  }

  private spec(scope: Scope) {
    return hash(this.identity(scope), scope.model, scope.spec ?? '')
  }

  private read(profile: string) {
    const raw = this.storage()?.getItem(prefix + profile) ?? null
    if (raw !== this.parsed.raw) this.parsed = { raw, cards: parse(raw) }
    return this.parsed.cards
  }

  private durable(profile: string | null): profile is string {
    return !!profile && this.saved().has(profile)
  }

  // Call only for a new sign-in or sign-out, never a renewal or server switch.
  begin(profile: string | null) {
    this.memory.clear()
    this.unsaved.set(new Map())
    this.origin = profile
  }

  /** Only a complete account list may limit storage. A forgotten profile is never written again. */
  keep(profiles: string[]) {
    const saved = new Set(profiles)
    this.saved.set(saved)
    const storage = this.storage()
    try {
      // Removal can reorder keys, so list them all first.
      const names = Array.from({ length: storage?.length ?? 0 }, (_, i) => storage!.key(i))
      for (const name of names)
        if (name?.startsWith(prefix) && !saved.has(name.slice(prefix.length)))
          storage!.removeItem(name)
    } catch {
      // Leftovers stay unreadable to other profiles and are pruned next time.
    }
  }

  /** Whether stored choices can apply. Tracked, so a late account list can reload a card. */
  stored(scope: Scope) {
    return this.durable(this.identity(scope))
  }

  /** New choices persist only while the session itself is saved. */
  savable(scope: Scope) {
    return this.durable(scope.profile)
  }

  /** What happened to the current choice, not what a new one would do. */
  lifetime(scope: Scope): Lifetime {
    if (!this.savable(scope)) return 'session'
    const [namespace, card] = this.card(scope)
    return this.unsaved().get(namespace + ':' + card) ?? 'saved'
  }

  get(scope: Scope): Layout | null {
    const [namespace, card] = this.card(scope)
    const name = namespace + ':' + card
    let entry = this.memory.has(name) ? this.memory.get(name) : undefined
    const profile = this.identity(scope)
    if (entry === undefined && this.durable(profile)) {
      try {
        entry = this.read(profile).get(card)
      } catch {
        entry = undefined
      }
    }
    return entry && entry.spec === this.spec(scope) ? entry.layout : null
  }

  set(scope: Scope, layout: Layout | null) {
    const [namespace, card] = this.card(scope)
    const name = namespace + ':' + card
    const entry = layout && {
      spec: this.spec(scope),
      layout: layout.map(({ key, full }) => (full ? { key, full } : { key })),
    }
    this.memory.set(name, entry)
    const outcome = this.write(scope.profile, card, entry)
    if (outcome !== (this.unsaved().get(name) ?? 'saved'))
      this.unsaved.update((unsaved) => {
        const next = new Map(unsaved)
        if (outcome === 'saved') next.delete(name)
        else next.set(name, outcome)
        return next
      })
  }

  private write(profile: string | null, card: string, entry: Entry | null): Lifetime {
    if (!this.durable(profile)) return 'session'
    const storage = this.storage()
    try {
      if (!storage) return 'failed'
      const cards = new Map(this.read(profile))
      if (entry) cards.set(card, entry)
      else cards.delete(card)
      if (cards.size) storage.setItem(prefix + profile, JSON.stringify(Object.fromEntries(cards)))
      else storage.removeItem(prefix + profile)
      return 'saved'
    } catch {
      return 'failed'
    }
  }
}
