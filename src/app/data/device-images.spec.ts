import { describe, expect, it } from 'vitest'
import { deviceImageUrl } from './device-images'
import images from './device-images.json'

describe('device image lookup', () => {
  it('matches exact models and distinguishes blank entries from missing keys', () => {
    expect(deviceImageUrl('quhwa.switch.0101')).toBe('')
    expect(deviceImageUrl('xiaomi.watch.band1A')).toBeTruthy()
    for (const model of ['xiaomi.watch.band1a', 'constructor', '__proto__', 'toString']) {
      expect(deviceImageUrl(model)).toBeUndefined()
    }
  })

  it('never requests an image over plain HTTP', () => {
    const urls = Object.keys(images).map(deviceImageUrl)
    expect(urls.filter((url) => url && !url.startsWith('https://'))).toEqual([])
    expect(deviceImageUrl('lumi.motion.agl02')).toBe(
      images['lumi.motion.agl02'].replace('http:', 'https:')
    )
  })

  it('keeps the last duplicate and leaves URL text untouched', () => {
    const image = deviceImageUrl('lumi.switch.n0acn2')
    expect(image?.endsWith('.png')).toBe(true)
    expect(image?.includes('?')).toBe(false)
    expect(deviceImageUrl('jya.light.sla1')?.includes('&amp;')).toBe(true)
    expect(deviceImageUrl('roborock.vacuum.a14')?.includes('拟物图')).toBe(true)
  })
})
