const project = 'ApplY3D/mi-home-toolkit'

// scripts/check-version.mjs publishes v followed by the package version.
// Never open a URL or display release text supplied by the response.
const stableTag = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

export function releaseUrl(tag: string) {
  return stableTag.test(tag) ? `https://github.com/${project}/releases/tag/${tag}` : null
}

export type ReleaseResult = { tag: string; url: string } | 'current' | 'ahead' | 'unavailable'

export async function checkRelease(installed: string): Promise<ReleaseResult> {
  if (!stableTag.test('v' + installed)) return 'unavailable'
  try {
    const response = await fetch(`https://api.github.com/repos/${project}/releases/latest`, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return 'unavailable'
    const { tag_name: tag, draft, prerelease, published_at: published } = await response.json()
    if (
      draft !== false ||
      prerelease !== false ||
      typeof published !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(published) ||
      !Number.isFinite(Date.parse(published)) ||
      typeof tag !== 'string'
    )
      return 'unavailable'
    const url = releaseUrl(tag)
    if (!url) return 'unavailable'
    const current = installed.split('.').map(Number)
    const latest = tag.slice(1).split('.').map(Number)
    const i = latest.findIndex((n, index) => n !== current[index])
    if (i < 0) return 'current'
    return latest[i] > current[i] ? { tag, url } : 'ahead'
  } catch {
    return 'unavailable'
  }
}
