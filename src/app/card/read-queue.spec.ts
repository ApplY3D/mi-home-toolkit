import { TestBed } from '@angular/core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Device, Readings } from '../types'
import { type Priority, ReadQueue } from './read-queue'

describe('read queue', () => {
  let queue: ReadQueue
  let order: string[]
  beforeEach(() => {
    vi.useFakeTimers()
    TestBed.configureTestingModule({ providers: [ReadQueue] })
    queue = TestBed.inject(ReadQueue)
    order = []
  })
  afterEach(() => {
    vi.useRealTimers()
    TestBed.resetTestingModule()
  })

  const task = (name: string, ms: number) => () => {
    order.push(name)
    return new Promise<void>((resolve) => setTimeout(resolve, ms))
  }
  const read = (name: string, priority: Priority = 'visible', ms = 1000) =>
    queue.enqueue(name, task(name, ms), { priority })

  it('retains a failed Yeelight check only for the same listed light', () => {
    const light = { did: '1', model: 'yeelink.light.future', pid: '8' } as Device
    queue.rememberLan(light, { kind: 'Unavailable' })
    queue.prune([{ ...light, rowRef: 'fresh' }])
    expect(queue.missedLan(light)).toBe(true)
    expect(queue.missedLan({ ...light, did: '2' })).toBe(false)
    queue.replace(light.did, { ...light, model: 'yeelink.light.other' })
    expect(queue.missedLan(light)).toBe(false)
    queue.rememberLan(light, { kind: 'Unavailable' })
    queue.prune([])
    expect(queue.missedLan(light)).toBe(false)
  })

  it('lets a visible local bulb finish beside a slow catalog read on startup', async () => {
    queue.prune([
      { did: 'cloud1', model: 'example.fan.wifi', localControl: true } as Device,
      { did: 'bulb', model: 'yeelink.light.color5', localControl: true } as Device,
    ])
    read('cloud1', 'visible', 11_000)
    read('cloud2', 'visible', 11_000)
    const ready = vi.fn()
    queue.enqueue('bulb', async () => {
      await task('bulb', 100)()
      ready()
    })
    read('confirm', 'interactive', 500)
    await vi.advanceTimersByTimeAsync(250)
    expect(ready).toHaveBeenCalledOnce()
    expect(order).toEqual(['cloud1', 'bulb', 'confirm'])
    await vi.advanceTimersByTimeAsync(250)
    expect(order.at(-1)).toBe('cloud2')
  })

  it('serves both visible local bulbs beside a slow catalog read', async () => {
    queue.prune(
      ['bulb1', 'bulb2'].map(
        (did) => ({ did, model: 'yeelink.light.color5', localControl: true }) as Device
      )
    )
    read('cloud1', 'visible', 11_000)
    read('cloud2', 'visible', 11_000)
    read('bulb1', 'visible', 100)
    read('bulb2', 'visible', 100)
    await vi.advanceTimersByTimeAsync(250)
    expect(order).toContain('bulb2')
  })

  it.each([true, false])(
    'prioritizes a previously verified local MIoT device, online=%s',
    async (isOnline) => {
      const fan = {
        did: 'fan',
        model: 'example.fan.wifi',
        localControl: true,
        isOnline,
      } as Device
      queue.remember(fan, 's', {
        kind: 'Available',
        local: 'Active',
        truncated: false,
        verifySpec: false,
        services: [],
      })
      queue.prune([fan])
      read('cloud1', 'visible', 11_000)
      read('cloud2', 'visible', 11_000)
      read('fan', 'visible', 100)
      await vi.advanceTimersByTimeAsync(250)
      expect(order).toContain('fan')
    }
  )

  it('leaves no slot idle for an offscreen bulb', async () => {
    queue.prune([{ did: 'bulb', model: 'yeelink.light.color5', localControl: true } as Device])
    read('cloud1')
    read('cloud2')
    read('gone')?.()
    await vi.advanceTimersByTimeAsync(16)
    expect(order).toEqual(['cloud1', 'cloud2'])
    await vi.advanceTimersByTimeAsync(1100)
    expect(order).not.toContain('gone')
  })

  // Modeled, not measured: six cards with the slow status shape seen on a cold start.
  it('starts a confirmation at once beside two slow reads, but only one extra', async () => {
    for (let i = 1; i <= 6; i++) read('card' + i, 'visible', 4700)
    expect(order).toEqual(['card1', 'card2'])
    queue.run('light', task('write', 500))
    expect(order.at(-1)).toBe('write')
    await vi.advanceTimersByTimeAsync(500)
    read('light', 'interactive', 500)
    expect(order.at(-1)).toBe('light')
    read('other', 'interactive', 500)
    expect(order.at(-1)).toBe('light')
    await vi.advanceTimersByTimeAsync(500)
    expect(order.slice(2)).toEqual(['write', 'light', 'other'])
    await vi.advanceTimersByTimeAsync(4700 * 3)
    expect(order.slice(5)).toEqual(['card3', 'card4', 'card5', 'card6'])
  })

  it('orders by priority, yet the oldest background read waits for at most four others', async () => {
    read('a')
    read('b')
    read('lan', 'background')
    for (let i = 1; i <= 8; i++) read('visible' + i)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(order.slice(2)).toEqual([
      'visible1',
      'visible2',
      'visible3',
      'visible4',
      'lan',
      'visible5',
      'visible6',
      'visible7',
      'visible8',
    ])
  })

  it('never lets optional work replace a read the user waits for', async () => {
    read('a')
    read('b')
    const dropped = vi.fn()
    read('light', 'interactive', 100)
    read('lamp', 'interactive', 100)
    queue.enqueue('lamp', task('late', 100), { priority: 'background', dropped })
    expect(dropped).toHaveBeenCalledTimes(1)
    const replaced = vi.fn()
    queue.enqueue('c', task('old', 100), { priority: 'background', dropped: replaced })
    const cancel = read('c')
    expect(replaced).toHaveBeenCalledTimes(1)
    cancel?.()
    await vi.advanceTimersByTimeAsync(5000)
    expect(order).toEqual(['a', 'b', 'light', 'lamp'])
  })

  it('gives a free device to its own next choice before a queued read', async () => {
    queue.run('light', task('write', 100), () => void queue.run('light', task('next', 100)))
    expect(queue.run('light', task('never', 100))).toBe(false)
    read('light')
    expect(order).toEqual(['write'])
    await vi.advanceTimersByTimeAsync(100)
    expect(order).toEqual(['write', 'next'])
    await vi.advanceTimersByTimeAsync(100)
    expect(order).toEqual(['write', 'next', 'light'])
  })

  describe('placeholder views', () => {
    const device = {
      did: '1',
      model: 'm',
      name: 'Lamp',
      isOnline: true,
      spec_type: 'urn:1',
      pid: '2',
    } as unknown as Device
    const view = {
      kind: 'Available',
      truncated: false,
      verifySpec: false,
      services: [{ siid: 2, label: '', properties: [{ control: { ticket: 'secret' } }] }],
    } as unknown as Readings
    const kept = (next: object = {}, scope = 's') => queue.recall({ ...device, ...next }, scope)
    beforeEach(() => queue.remember(device, 's', view))

    it('carry no usable ticket and fit only the same device, spec, group and session', () => {
      expect(JSON.stringify(kept())).toContain('held')
      expect(JSON.stringify(kept())).not.toContain('secret')
      expect(kept({ name: 'Renamed' })).toBeDefined()
      for (const next of [
        { did: '2' },
        { model: 'n' },
        { spec_type: undefined },
        { pid: '17' },
        { parent_id: '9' },
      ])
        expect(kept(next)).toBeUndefined()
      expect(kept({}, 'other account, server or client')).toBeUndefined()
    })

    for (const [name, list] of [
      ['removed', []],
      ['offline', [{ ...device, isOnline: false }]],
      ['repeated', [device, { ...device }]],
      ['changed', [{ ...device, model: 'n' }]],
    ] as [string, Device[]][])
      it('end when the device is ' + name + ', even if it comes back unchanged', () => {
        queue.prune(list)
        queue.prune([device])
        expect(kept()).toBeUndefined()
      })

    it('survive an unchanged list, but not a failed or offline read', () => {
      queue.prune([{ ...device }])
      expect(kept()).toBeDefined()
      for (const data of [null, { kind: 'Offline' }, { kind: 'Renewed' }] as (Readings | null)[]) {
        queue.remember(device, 's', view)
        queue.remember(device, 's', data)
        expect(kept()).toBeUndefined()
      }
    })
  })
})
