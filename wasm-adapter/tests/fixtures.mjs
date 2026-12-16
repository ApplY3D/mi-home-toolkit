export const sts = 'https://sts.api.io.mi.com/sts?userId=42&ticket=a%2Bb'
export const key = 'dGVzdC1zZWNyZXQta2V5IQ=='

export function response(body, cookies = [], headers = {}) {
  return new Response(
    typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
    {
      headers: { ...headers, 'x-uproxy-set-cookies': JSON.stringify(cookies) },
    }
  )
}

export const sign = () => response('&&&START&&&{"_sign":"a +&b"}')
export const direct = () => response({ code: 0, userId: 42, ssecurity: key, location: sts })
export const token = (value = 'sample-token') =>
  response({}, ['serviceToken=' + value + '; Domain=.mi.com; Path=/'])
export const inventory = (...list) => response({ result: { list } })
export const image = (ick, byte) =>
  response(Uint8Array.of(255, 216, 255, byte), ['ick=' + ick + '; Path=/pass'], {
    'content-type': 'application/octet-stream',
  })
