import { afterEach, expect, it, vi } from 'vitest'
import { checkRelease, releaseUrl } from './release'

const stable = {
  draft: false,
  prerelease: false,
  published_at: '2026-12-01T12:00:00Z',
  tag_name: 'v1.10.0',
  html_url: 'https://example.invalid/elsewhere',
}

afterEach(() => vi.restoreAllMocks())

it.each(['1.9.9', '1.2.10', '0.99.0'])('finds a stable release newer than %s', async (version) => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(stable))
  expect(await checkRelease(version)).toEqual({
    tag: 'v1.10.0',
    url: 'https://github.com/ApplY3D/mi-home-toolkit/releases/tag/v1.10.0',
  })
  expect(request).toHaveBeenCalledExactlyOnceWith(
    'https://api.github.com/repos/ApplY3D/mi-home-toolkit/releases/latest',
    {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    }
  )
})

it.each([
  ['1.10.0', 'current'],
  ['1.10.1', 'ahead'],
  ['2.0.0', 'ahead'],
  ['2.0.0-rc.1', 'unavailable'],
])('compares the installed version %s with the stable tag', async (version, result) => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(stable))
  expect(await checkRelease(version)).toBe(result)
})

it.each([
  { draft: true },
  { prerelease: true },
  { prerelease: null },
  { published_at: null },
  { published_at: 'unknown' },
  { published_at: '7' },
  { tag_name: 2 },
  { tag_name: 'v2.0.0-rc.1' },
  { tag_name: 'v2.0.0/../../path' },
  { tag_name: 'v2.00.0' },
  { tag_name: 'v2.0' },
])('ignores unpublished or invalid metadata %j', async (change) => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ...stable, ...change }))
  expect(await checkRelease('1.0.0')).toBe('unavailable')
})

it('treats bad JSON, HTTP errors and network failures as inconclusive', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('<html>'))
    .mockResolvedValueOnce(Response.json(stable, { status: 403 }))
    .mockRejectedValueOnce(new Error('offline'))
  for (let i = 0; i < 3; i++) expect(await checkRelease('1.0.0')).toBe('unavailable')
})

it('rejects arbitrary destinations at the link boundary', () => {
  for (const tag of [
    'javascript:alert(1)',
    '//example.invalid',
    'v2.0.0?x',
    'v2.0.0#x',
    'v2.0.0\n',
  ])
    expect(releaseUrl(tag)).toBeNull()
})
