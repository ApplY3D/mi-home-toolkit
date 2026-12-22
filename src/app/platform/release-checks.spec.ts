import { DestroyRef } from '@angular/core'
import { TestBed } from '@angular/core/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { version } from '../../../package.json'
import { platform } from './platform'
import { ReleaseChecks } from './release-checks'

const key = 'release-check-v1'
const day = 86_400_000
const newer = 'v99.0.0'
const reply = (tag_name: string) =>
  Response.json({ tag_name, draft: false, prerelease: false, published_at: '2026-12-01T12:00:00Z' })

function dashboard() {
  const checks = TestBed.inject(ReleaseChecks)
  checks.watch(TestBed.inject(DestroyRef))
  return checks
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply(newer))
})

afterEach(() => {
  TestBed.resetTestingModule()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.removeItem(key)
})

it('restores the validated tag after restart and refreshes once at the 24-hour boundary', async () => {
  const checks = dashboard()
  await vi.advanceTimersByTimeAsync(0)
  expect(checks.available()?.tag).toBe(newer)
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ at: Date.now(), tag: newer })
  TestBed.resetTestingModule()
  await vi.advanceTimersByTimeAsync(day - 1)
  const restarted = dashboard()
  expect(restarted.available()?.url).toBe(
    'https://github.com/ApplY3D/mi-home-toolkit/releases/tag/' + newer
  )
  expect(fetch).toHaveBeenCalledTimes(1)
  vi.mocked(fetch).mockResolvedValueOnce(reply('v' + version))
  await vi.advanceTimersByTimeAsync(1)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(restarted.available()).toBeNull()
  TestBed.resetTestingModule()
  await vi.advanceTimersByTimeAsync(day)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('records a due attempt before a response and shares it across navigation', async () => {
  vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {}))
  const checks = dashboard()
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ at: Date.now() })
  expect(dashboard()).toBe(checks)
  TestBed.resetTestingModule()
  dashboard()
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('limits a failed request, but allows an immediate manual retry', async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'))
  dashboard()
  await vi.advanceTimersByTimeAsync(0)
  TestBed.resetTestingModule()
  const checks = dashboard()
  expect(checks.available()).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1000)
  await checks.check()
  expect(checks.available()?.tag).toBe(newer)
  vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'))
  await checks.check()
  expect(checks.feedback()).toBe('unavailable')
  await vi.advanceTimersByTimeAsync(day - 1)
  expect(fetch).toHaveBeenCalledTimes(3)
  vi.mocked(fetch).mockResolvedValueOnce(reply('invalid'))
  await vi.advanceTimersByTimeAsync(1)
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(checks.available()).toBeNull()
  expect(checks.feedback()).toBeNull()
})

it.each([false, true])('counts a failed manual check crossing the deadline=%s', async (crosses) => {
  const checks = dashboard()
  await vi.advanceTimersByTimeAsync(day - 500)
  let fail!: () => void
  vi.mocked(fetch).mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
  const request = checks.check()
  if (crosses) await vi.advanceTimersByTimeAsync(1000)
  fail()
  await request
  await vi.advanceTimersByTimeAsync(1)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(checks.feedback()).toBe('unavailable')
  expect(checks.available()?.tag).toBe(crosses ? undefined : newer)
  await vi.advanceTimersByTimeAsync(crosses ? day : 500)
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(checks.available()?.tag).toBe(newer)
})

it('keeps the release link until the daily check settles', async () => {
  const checks = dashboard()
  await vi.advanceTimersByTimeAsync(0)
  const previous = checks.available()
  expect(previous?.tag).toBe(newer)
  let finish!: (value: Response) => void
  vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
  await vi.advanceTimersByTimeAsync(day)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(checks.available()).toBe(previous)
  finish(reply('invalid'))
  await vi.advanceTimersByTimeAsync(0)
  expect(checks.available()).toBeNull()
})

it('keeps a known update through one interrupted daily check, but not a second', async () => {
  const found = Date.now()
  const interrupt = () => vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {}))
  dashboard()
  await vi.advanceTimersByTimeAsync(0)
  interrupt()
  await vi.advanceTimersByTimeAsync(day)
  TestBed.resetTestingModule()
  const restarted = dashboard()
  expect(restarted.available()?.tag).toBe(newer)
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ at: found + day, tag: newer, found })
  await vi.advanceTimersByTimeAsync(day - 1)
  expect(fetch).toHaveBeenCalledTimes(2)
  interrupt()
  await vi.advanceTimersByTimeAsync(1)
  expect(fetch).toHaveBeenCalledTimes(3)
  TestBed.resetTestingModule()
  expect(dashboard().available()).toBeNull()
  await vi.advanceTimersByTimeAsync(day - 1)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('drops a carried update after a failed daily check', async () => {
  const at = Date.now()
  localStorage.setItem(key, JSON.stringify({ at, tag: newer, found: at - day }))
  const checks = dashboard()
  expect(checks.available()?.tag).toBe(newer)
  vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'))
  await vi.advanceTimersByTimeAsync(day)
  expect(checks.available()).toBeNull()
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ at: at + day })
})

it.each([-2 * day, 1, 0.5, 'x', false])(
  'restores no update confirmed too long ago or at an invalid time (%s)',
  (offset) => {
    const at = Date.now()
    const found = typeof offset === 'number' ? at + offset : offset
    localStorage.setItem(key, JSON.stringify({ at, tag: newer, found }))
    expect(dashboard().available()).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  }
)

it.each([newer, 'invalid'])(
  'does not repeat a check if the clock steps back before the reply (%s)',
  async (tag) => {
    let finish!: (value: Response) => void
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const checks = dashboard()
    const at = Date.now() - 1000
    vi.setSystemTime(at)
    finish(reply(tag))
    await vi.advanceTimersByTimeAsync(day - 1)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(checks.available()?.tag).toBe(tag === newer ? newer : undefined)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch).toHaveBeenCalledTimes(2)
  }
)

it('checks the wall clock within an hour after sleep without polling GitHub hourly', async () => {
  dashboard()
  await vi.advanceTimersByTimeAsync(day / 2)
  expect(fetch).toHaveBeenCalledTimes(1)
  vi.setSystemTime(Date.now() + day)
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('does not reschedule when the dashboard closes during a check', async () => {
  let finish!: (value: Response) => void
  vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
  dashboard()
  TestBed.resetTestingModule()
  finish(reply(newer))
  await vi.advanceTimersByTimeAsync(day)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('does not restore an expired tag while checking after restart', () => {
  localStorage.setItem(key, JSON.stringify({ at: Date.now() - day, tag: newer }))
  expect(dashboard().available()).toBeNull()
  expect(fetch).toHaveBeenCalledOnce()
})

it('keeps a fresh positive through a failed retry and drops it after a valid older result', async () => {
  const checks = dashboard()
  await vi.advanceTimersByTimeAsync(0)
  vi.mocked(fetch).mockResolvedValueOnce(reply('invalid')).mockResolvedValueOnce(reply('v0.0.0'))
  expect(await checks.check()).toBe('unavailable')
  expect(checks.available()?.tag).toBe(newer)
  expect(await checks.check()).toBe('ahead')
  expect(checks.available()).toBeNull()
  expect(new ReleaseChecks().available()).toBeNull()
})

it.each(['v' + version, 'v0.0.0', '../other', 'v99.0.0-rc.1', [newer]])(
  'never restores a stale or malformed cached tag %j',
  (tag) => {
    localStorage.setItem(
      key,
      JSON.stringify({ at: Date.now(), tag, url: 'https://example.invalid' })
    )
    expect(dashboard().available()).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  }
)

it('ignores invalid timestamps and malformed storage', () => {
  const invalid = [0, -1, Date.now() + day].map((at) => JSON.stringify({ at, tag: newer }))
  for (const value of ['{', ...invalid]) {
    localStorage.setItem(key, value)
    expect(dashboard().available()).toBeNull()
    TestBed.resetTestingModule()
  }
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('keeps the last update in memory if the cache cannot be written', async () => {
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem() {
      throw new Error('quota')
    },
  })
  const checks = dashboard()
  await vi.advanceTimersByTimeAsync(0)
  expect(checks.available()?.tag).toBe(newer)
  dashboard()
  expect(fetch).toHaveBeenCalledOnce()
})

it('still limits requests across dashboard visits with storage disabled', async () => {
  vi.stubGlobal('localStorage', undefined)
  const checks = dashboard()
  await vi.advanceTimersByTimeAsync(0)
  expect(checks.available()?.tag).toBe(newer)
  expect(dashboard()).toBe(checks)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('keeps the browser manual and never uses the desktop cache', async () => {
  const saved = JSON.stringify({ at: Date.now(), tag: newer })
  localStorage.setItem(key, saved)
  platform.automaticUpdateChecks = false
  try {
    const checks = dashboard()
    expect(checks.available()).toBeNull()
    await vi.advanceTimersByTimeAsync(day)
    expect(fetch).not.toHaveBeenCalled()
    await checks.check()
    expect(checks.available()?.tag).toBe(newer)
    expect(localStorage.getItem(key)).toBe(saved)
  } finally {
    platform.automaticUpdateChecks = true
  }
})
