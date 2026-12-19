import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Layouts, type Scope } from './layouts'

const scope: Scope = {
  profile: 'profile-a',
  country: 'de',
  did: 'did-sample-42',
  model: 'yeelink.light.color5',
  spec: 'urn:sample:1',
  group: false,
}
const layout = [{ key: '2-2', full: true }, { key: 'Rgb' }]
const name = 'card-layouts-v1:profile-a'

describe('saved card layouts', () => {
  let layouts: Layouts
  beforeEach(() => {
    localStorage.clear()
    layouts = new Layouts()
    layouts.keep(['profile-a', 'profile-b'])
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('restores only the same account, server, device, group and spec after a restart', () => {
    layouts.set(scope, layout)
    layouts.set({ ...scope, did: 'other' }, [])
    const restarted = new Layouts()
    expect(restarted.get(scope)).toBeNull()
    restarted.keep(['profile-a'])
    expect(restarted.get(scope)).toEqual(layout)
    expect(restarted.get({ ...scope, did: 'other' })).toEqual([])
    for (const other of [
      { profile: 'profile-b' },
      { profile: null },
      { country: 'us' },
      { did: 'did-sample-43' },
      { group: true },
      { model: 'yeelink.light.color6' },
      { spec: undefined },
    ])
      expect(restarted.get({ ...scope, ...other })).toBeNull()
    expect(localStorage.length).toBe(1)
  })

  it('keeps unsaved and unknown accounts in memory until the next sign-in', () => {
    for (const profile of [null, 'forgotten']) layouts.set({ ...scope, profile }, layout)
    expect(localStorage.length).toBe(0)
    expect(layouts.get({ ...scope, profile: null })).toEqual(layout)
    expect(layouts.lifetime({ ...scope, profile: null })).toBe('session')
    expect(layouts.lifetime({ ...scope, profile: 'forgotten' })).toBe('session')
    expect(layouts.lifetime(scope)).toBe('saved')
    layouts.begin(null)
    expect(layouts.get({ ...scope, profile: null })).toBeNull()
  })

  it('never calls a session choice saved because the account list arrived later', () => {
    const late = new Layouts()
    late.begin('profile-a')
    late.set(scope, layout)
    expect([late.savable(scope), late.lifetime(scope)]).toEqual([false, 'session'])
    late.keep(['profile-a'])
    expect([late.savable(scope), late.lifetime(scope)]).toEqual([true, 'session'])
    expect(late.lifetime({ ...scope, did: 'other' })).toBe('saved')
    expect(localStorage.length).toBe(0)
    late.set(scope, layout)
    expect(late.lifetime(scope)).toBe('saved')
    expect(localStorage.length).toBe(1)
  })

  it('parses a profile once for all cards and again after it changes', () => {
    const dids = Array.from({ length: 50 }, (_, i) => 'did-' + i)
    for (const did of dids) layouts.set({ ...scope, did }, layout)
    const restarted = new Layouts()
    restarted.keep(['profile-a'])
    const parse = vi.spyOn(JSON, 'parse')
    for (const did of dids) expect(restarted.get({ ...scope, did })).toEqual(layout)
    expect(parse).toHaveBeenCalledTimes(1)
    layouts.set({ ...scope, did: 'did-1' }, [])
    expect(restarted.get({ ...scope, did: 'did-1' })).toEqual([])
  })

  it('clears an override on reset and prunes only absent accounts', () => {
    layouts.set(scope, layout)
    layouts.set({ ...scope, profile: 'profile-b' }, layout)
    localStorage.setItem('unrelated', 'kept')
    layouts.set(scope, null)
    expect(localStorage.getItem(name)).toBeNull()
    expect(layouts.get(scope)).toBeNull()
    layouts.set(scope, layout)
    layouts.keep(['profile-b'])
    expect(localStorage.getItem(name)).toBeNull()
    expect(localStorage.getItem('card-layouts-v1:profile-b')).not.toBeNull()
    expect(localStorage.getItem('unrelated')).toBe('kept')
    layouts.set(scope, [{ key: '2-2' }])
    expect(localStorage.getItem(name)).toBeNull()
  })

  it('ignores damaged entries without hiding valid ones and repairs them on the next save', () => {
    layouts.set(scope, layout)
    const stored = JSON.parse(localStorage.getItem(name)!)
    const [card] = Object.keys(stored)
    const entry = stored[card]
    for (const bad of [
      'not json',
      '[]',
      'null',
      JSON.stringify({ [card]: { ...entry, layout: [{ key: '2-2' }, { key: '2-2' }] } }),
      JSON.stringify({ [card]: { ...entry, layout: [{ key: '2-2', full: 'yes' }] } }),
      JSON.stringify({ [card]: { ...entry, layout: [{ key: '<img>' }] } }),
      JSON.stringify({ [card]: { ...entry, layout: [{ key: '2-2', token: 'x' }] } }),
      JSON.stringify({ [card]: { spec: 'Not a hash', layout: [] } }),
    ]) {
      localStorage.setItem(name, bad)
      expect(new Layouts().get(scope)).toBeNull()
    }
    localStorage.setItem(name, JSON.stringify({ broken: 1, [card]: entry }))
    const restarted = new Layouts()
    restarted.keep(['profile-a'])
    expect(restarted.get(scope)).toEqual(layout)
    restarted.set({ ...scope, did: 'other' }, [])
    expect(Object.keys(JSON.parse(localStorage.getItem(name)!))).toHaveLength(2)
  })

  it('stays usable for the session when storage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined)
    layouts.set(scope, layout)
    expect(layouts.get(scope)).toEqual(layout)
    expect(layouts.lifetime(scope)).toBe('failed')
    layouts.set(scope, null)
    expect(layouts.get(scope)).toBeNull()
    layouts.begin('profile-a')
    expect(layouts.lifetime(scope)).toBe('saved')
    vi.unstubAllGlobals()

    const denied = () => {
      throw new DOMException('Denied', 'SecurityError')
    }
    vi.stubGlobal('localStorage', { length: 1, key: denied, getItem: denied, setItem: denied })
    expect(() => layouts.keep(['profile-a'])).not.toThrow()
    expect(layouts.get(scope)).toBeNull()
    layouts.set(scope, layout)
    expect(layouts.lifetime(scope)).toBe('failed')
    expect(layouts.get(scope)).toEqual(layout)
  })

  it('reports a failed save only for that card, and only while the session is saved', () => {
    const other = { ...scope, did: 'did-sample-43' }
    const data = new Map<string, string>()
    let full = true
    vi.stubGlobal('localStorage', {
      get length() {
        return data.size
      },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (full) throw new DOMException('Full', 'QuotaExceededError')
        data.set(key, value)
      },
      removeItem: (key: string) => data.delete(key),
    })
    layouts.begin('profile-a')
    layouts.set(scope, layout)
    expect([layouts.lifetime(scope), layouts.lifetime(other)]).toEqual(['failed', 'saved'])
    // The same card after a renewal could not keep the account saved.
    expect(layouts.lifetime({ ...scope, profile: null })).toBe('session')
    full = false
    layouts.set(other, layout)
    expect([layouts.lifetime(scope), layouts.lifetime(other)]).toEqual(['failed', 'saved'])
    expect(layouts.get(scope)).toEqual(layout)
    expect(Object.keys(JSON.parse(data.get(name)!))).toHaveLength(1)
    layouts.set(scope, layout)
    expect(layouts.lifetime(scope)).toBe('saved')
    expect(Object.keys(JSON.parse(data.get(name)!))).toHaveLength(2)
  })

  it('prunes every absent profile even when removal reorders the keys', () => {
    let order = [
      'card-layouts-v1:gone-1',
      'card-layouts-v1:gone-2',
      'unrelated',
      'card-layouts-v1:profile-a',
    ]
    vi.stubGlobal('localStorage', {
      get length() {
        return order.length
      },
      key: (i: number) => order[i] ?? null,
      getItem: () => '{}',
      // Like a hashed store, a removal can move a remaining key to a visited index.
      removeItem: (key: string) => {
        order = order.filter((k) => k !== key)
        order.push(order.shift()!)
      },
    })
    layouts.keep(['profile-a'])
    expect(order.sort()).toEqual(['card-layouts-v1:profile-a', 'unrelated'])
  })

  it("keeps a sign-in's layouts after its account stops being saved, never across sign-ins", () => {
    layouts.begin('profile-a')
    layouts.set(scope, layout)
    const stored = localStorage.getItem(name)
    // A renewal could not save the account again. The session continues.
    const lost = { ...scope, profile: null }
    expect(layouts.get(lost)).toEqual(layout)
    expect(layouts.lifetime(lost)).toBe('session')
    layouts.set(lost, [{ key: 'Rgb' }])
    expect(layouts.get(lost)).toEqual([{ key: 'Rgb' }])
    expect(layouts.get({ ...lost, country: 'us' })).toBeNull()
    expect(localStorage.getItem(name)).toBe(stored)
    for (const next of [null, 'profile-b']) {
      layouts.begin(next)
      expect(layouts.get(lost)).toBeNull()
    }
    layouts.begin('profile-a')
    expect(layouts.get(scope)).toEqual(layout)
    expect(localStorage.length).toBe(1)
  })
})
