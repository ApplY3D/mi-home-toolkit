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

export const lamp = {
  did: 'd1', model: 'dummy.light.demo', name: 'Lamp', isOnline: true,
  spec_type: 'urn:miot-spec-v2:device:light:0000A001:dummy-demo:1',
  adminFlag: 1, bssid: '', desc: '', extra: {}, family_id: 0, latitude: '', longitude: '',
  localip: '', mac: '', p2p_id: '', parent_id: '', parent_model: '', pd_id: 0, permitLevel: 0,
  pid: '0', reset_flag: 0, rssi: 0, shareFlag: 0, show_mode: 0, ssid: '', token: 'dummy-token', uid: 42,
}
