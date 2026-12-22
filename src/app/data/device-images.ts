import images from './device-images.json'

// This catalog comes from the snapshot imported in 702da7d. The last duplicate
// wins (the unsigned URL for lumi.switch.n0acn2). Keep exact model keys sorted
// case-sensitively and historical URLs verbatim, including nested HTML escaping.
// An empty string means no image is available.
//
// For new entries, URL-encode the exact model in Xiaomi's public Mijia lookup
// https://home.mi.com/cgi-op/api/v1/baike/v2/product?model=<model>
// Copy a nonempty data.realIcon only if the response body reports success and
// data.model matches the key exactly. Keep old entries on misses or blank icons.
const imagesByModel: Readonly<Record<string, string>> = images

export function deviceImageUrl(model: string): string | undefined {
  if (!Object.hasOwn(imagesByModel, model)) return undefined
  // A few old entries use plain HTTP. A failed upgrade falls back to the icon.
  return imagesByModel[model].replace(/^http:/, 'https:')
}
