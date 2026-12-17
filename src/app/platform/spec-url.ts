export function specUrl(model: string) {
  return /^[a-z0-9]+(?:\.[a-z0-9_-]+){2,}$/i.test(model)
    ? 'https://home.miot-spec.com/spec/' + encodeURIComponent(model)
    : null
}
