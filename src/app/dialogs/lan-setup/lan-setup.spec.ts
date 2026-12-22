import { signal } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReadQueue } from '../../card/read-queue'
import type { MiService } from '../../mi.service'
import type { Device, WriteResult } from '../../types'
import { LanSetup } from './lan-setup'

function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const lamp = (did: string, changes: Partial<Device> = {}) =>
  ({
    did,
    model: 'yeelink.light.color4',
    name: 'Lamp ' + did,
    lanControl: true,
    isOnline: true,
    ...changes,
  }) as Device
const off = { kind: 'Available', enabled: false, ticket: 'off' }
const on = { ...off, enabled: true, ticket: 'on' }
const matched = {
  kind: 'Acknowledged',
  pending: false,
  check: { kind: 'Matched', state: { kind: 'Value', value: true, choice: null } },
} as const

describe('LAN setup', () => {
  const session = signal({ id: 1, revision: 0 })
  const read = vi.fn()
  const write = vi.fn()
  const mi = {
    sessionId: 1,
    auth: { session },
    readLanControl: read,
    setLight: write,
  } as unknown as MiService
  let setup: LanSetup
  let queue: ReadQueue

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [ReadQueue] })
    queue = TestBed.inject(ReadQueue)
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    session.set({ id: 1, revision: 0 })
    read.mockResolvedValue(off)
    write.mockResolvedValue(matched)
  })

  afterEach(() => {
    setup.dispose()
    vi.useRealTimers()
    vi.resetAllMocks()
    TestBed.resetTestingModule()
  })

  const settle = () => vi.advanceTimersByTimeAsync(1)
  function open(devices: Device[], active = () => true) {
    setup = new LanSetup(devices, mi, queue, active)
  }

  it('excludes ambiguous targets, groups, offline and unsupported devices, and fails closed on missing status or ticket', async () => {
    read
      .mockResolvedValueOnce({ ...off, ticket: '' })
      .mockResolvedValueOnce({ ...off, enabled: undefined })
      .mockRejectedValueOnce(new Error('private'))
    open([
      lamp('1', { lanControl: false }),
      lamp('group.2'),
      lamp('8', { pid: '17', token: '', extra: {}, lanControl: undefined }),
      lamp('3', { isOnline: false }),
      lamp('4'),
      lamp('4'),
      lamp('5'),
      lamp('6'),
      lamp('7'),
    ])
    await settle()
    expect(read.mock.calls.map(([device]) => device.did)).toEqual(['5', '6', '7'])
    expect(setup.unknown()).toHaveLength(3)
    setup.select(setup.lights, true)
    setup.start()
    expect(write).not.toHaveBeenCalled()
  })

  it('offers only confirmed Off lights across unfamiliar models and silent firmware', async () => {
    read.mockResolvedValueOnce({ kind: 'Unavailable' }).mockResolvedValueOnce(on)
    const future = lamp('3', { model: 'yeelink.light.future' })
    const silent = lamp('1', { model: 'yeelink.light.ceiling22' })
    queue.rememberLan(future, { kind: 'Unavailable' })
    open([silent, lamp('2'), future])
    await settle()
    expect(queue.missedLan(silent)).toBe(true)
    expect(queue.missedLan(future)).toBe(false)
    expect(setup.unknown()).toHaveLength(1)
    expect(setup.selected().map((light) => light.device)).toEqual([future])
    setup.start()
    await settle()
    expect(write).toHaveBeenCalledExactlyOnceWith(future, 'Lan', 'off', true)
  })

  it('checks two at a time, honors edits during slow checks, and retries only busy reads', async () => {
    const delayed = deferred<unknown>()
    read
      .mockResolvedValueOnce(off)
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce({ kind: 'Busy' })
      .mockResolvedValueOnce(on)
    open(['1', '2', '3', '4'].map((id) => lamp(id)))
    expect(read).toHaveBeenCalledTimes(2)
    await settle()
    expect(read).toHaveBeenCalledTimes(3)
    expect(setup.selected()).toHaveLength(1)
    setup.select(setup.off(), false)
    delayed.resolve(off)
    await vi.advanceTimersByTimeAsync(400)
    expect(setup.off()).toHaveLength(3)
    expect(setup.on()).toHaveLength(1)
    expect(setup.selected()).toHaveLength(0)
    expect(read).toHaveBeenCalledTimes(5)
    setup.select(setup.off(), true)
    setup.select([setup.off()[1]], false)
    setup.start()
    setup.start()
    await settle()
    expect(write.mock.calls.map(([device, ...args]) => [device.did, ...args])).toEqual([
      ['1', 'Lan', 'off', true],
      ['3', 'Lan', 'off', true],
    ])
    expect(setup.confirmed()).toBe(2)
  })

  it('never applies a changed set using the previous button count', async () => {
    const delayed = deferred<unknown>()
    read.mockResolvedValueOnce(off).mockReturnValueOnce(delayed.promise)
    open([lamp('1'), lamp('2')])
    await settle()
    const displayed = setup.selected()
    delayed.resolve(off)
    await settle()
    setup.start(displayed)
    expect(setup.selected()).toHaveLength(2)
    expect(write).not.toHaveBeenCalled()
  })

  it('distinguishes a verified true reply from rejection, nothing sent and uncertain delivery, and never retries writes', async () => {
    const outcomes: WriteResult[] = [
      matched,
      { ...matched, pending: true },
      { ...matched, check: { kind: 'Unavailable' } },
      { ...matched, check: { ...matched.check, state: { ...matched.check.state, value: false } } },
      { kind: 'Busy' },
      { kind: 'Rejected' },
      { kind: 'Invalid' },
      { kind: 'Stale' },
    ]
    for (const result of outcomes) write.mockResolvedValueOnce(result)
    write.mockRejectedValueOnce(new Error('private'))
    open(Array.from({ length: 9 }, (_, i) => lamp(String(i))))
    await settle()
    setup.start()
    await settle()
    expect(setup.run().map((light) => light.status())).toEqual([
      'confirmed',
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
      'unsent',
      'rejected',
      'unsent',
      'unsent',
      'unconfirmed',
    ])
    expect(
      setup
        .run()
        .map((light) => light.description)
        .join(' ')
    ).not.toContain('private')
    setup.recheck()
    setup.recheck()
    await settle()
    expect(read).toHaveBeenCalledTimes(17)
    expect(setup.selected()).toHaveLength(0)
    setup.start()
    expect(write).toHaveBeenCalledTimes(9)
  })

  for (const reason of ['stop', 'renew', 'revision', 'expiry', 'account', 'close', 'dispose']) {
    it('skips unsent lights on ' + reason + ' and isolates late replies', async () => {
      const pending = deferred<unknown>()
      write.mockReturnValue(pending.promise)
      let active = true
      open(
        ['1', '2', '3', '4'].map((id) => lamp(id)),
        () => active
      )
      await settle()
      setup.start()
      setup.start()
      expect(write).toHaveBeenCalledTimes(2)
      if (reason === 'stop') setup.stop()
      if (reason === 'revision' || reason === 'renew') session.set({ id: 1, revision: 1 })
      if (reason === 'expiry') vi.setSystemTime(Date.now() + 300_000)
      if (reason === 'account') session.set({ id: 2, revision: 0 })
      if (reason === 'close') active = false
      if (reason === 'dispose') setup.dispose()
      pending.resolve(reason === 'renew' ? { ...matched, check: { kind: 'Renewed' } } : matched)
      await settle()
      expect(write).toHaveBeenCalledTimes(2)
      if (['account', 'close', 'dispose'].includes(reason)) {
        expect(setup.confirmed()).toBe(0)
      } else {
        expect(setup.working()).toBe(false)
        expect(setup.confirmed()).toBe(reason === 'renew' ? 0 : 2)
        expect(setup.run()[2].status()).toBe('unsent')
      }
    })
  }

  it('keeps edited selections locked across renewal and sends only with the new ticket', async () => {
    open([lamp('1'), lamp('2')])
    await settle()
    setup.select([setup.off()[1]], false)
    const delayed = deferred<unknown>()
    read.mockReturnValueOnce(delayed.promise)
    session.set({ id: 1, revision: 1 })
    setup.refreshStale()
    setup.start()
    await settle()
    expect(setup.selected()).toHaveLength(1)
    expect(setup.updating()).toBe(true)
    expect(write).not.toHaveBeenCalled()
    delayed.resolve({ ...off, ticket: 'fresh' })
    await settle()
    expect(setup.selected()).toHaveLength(1)
    setup.start()
    expect(write).toHaveBeenCalledExactlyOnceWith(lamp('1'), 'Lan', 'fresh', true)
  })

  it('does not poll an already enabled light when the write grant expires', async () => {
    read.mockResolvedValue(on)
    open([lamp('1')])
    await vi.advanceTimersByTimeAsync(310_000)
    setup.refreshStale()
    expect(read).toHaveBeenCalledOnce()
    expect(setup.on()).toHaveLength(1)
  })

  it('renews grants before expiry and drops a light that was turned on elsewhere', async () => {
    open([lamp('1'), lamp('2')])
    await settle()
    read.mockResolvedValueOnce(on).mockResolvedValueOnce({ ...off, ticket: 'fresh' })
    await vi.advanceTimersByTimeAsync(270_000)
    expect(setup.selected()).toHaveLength(1)
    expect(setup.note()).toContain('Lamp 1')
    setup.start()
    expect(write).toHaveBeenCalledExactlyOnceWith(lamp('2'), 'Lan', 'fresh', true)
  })

  it('guards an expired selection even when the renewal timer was suspended', async () => {
    open([lamp('1')])
    await settle()
    vi.setSystemTime(Date.now() - 1000)
    setup.start()
    expect(setup.run()[0].status()).toBe('unsent')
    expect(write).not.toHaveBeenCalled()
  })

  it('waits for an active card and discards a detached read before reopening on the same light', async () => {
    const card = deferred<void>()
    const old = deferred<unknown>()
    void queue.run('1', () => card.promise)
    read.mockReturnValueOnce(old.promise)
    open([lamp('1')])
    expect(read).not.toHaveBeenCalled()
    card.resolve()
    await settle()
    expect(read).toHaveBeenCalledTimes(1)
    setup.dispose()
    open([lamp('1')])
    expect(read).toHaveBeenCalledTimes(1)
    old.resolve(on)
    await settle()
    expect(read).toHaveBeenCalledTimes(2)
    expect(setup.selected()).toHaveLength(1)
    expect(write).not.toHaveBeenCalled()
  })
})
