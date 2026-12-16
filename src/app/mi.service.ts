import { inject, Injectable } from '@angular/core'
import { AuthService } from './auth.service'
import { command, CommandError } from './command'
import { GetDevicesResponse } from './types'

// Provided by the device list. A detached card, dialog or queued query must
// never acquire a newer account or region when its work finally starts.
@Injectable()
export class MiService {
  auth = inject(AuthService)
  readonly sessionId = this.auth.session()!.id

  private async request<T>(name: string, args: Record<string, unknown> = {}) {
    const sessionId = this.sessionId
    if (this.auth.session()?.id !== sessionId) throw new CommandError('StaleSession')
    try {
      const result = await command<T>(name, { ...args, sessionId })
      if (this.auth.session()?.id !== sessionId) throw new CommandError('StaleSession')
      return result
    } catch (error) {
      if (error instanceof CommandError && error.kind === 'SessionExpired') {
        this.auth.expire(sessionId, error)
      }
      throw error
    }
  }

  getDevices() {
    return this.request<GetDevicesResponse>('get_devices')
  }

  async getDevice(did: string) {
    const devices = await this.request<GetDevicesResponse>('get_device', { did })
    return devices.at(0) ?? null
  }

  callDevice(data: { did: string; method: string; params?: string | null }) {
    const { did, method, params } = data
    return this.request<unknown>('call_device', {
      did,
      method,
      params: params || undefined,
    })
  }

  getProp({ did, name }: { did: string; name: string | string[] }) {
    const params = JSON.stringify(Array.isArray(name) ? name : [name])
    return this.callDevice({ did, method: 'get_prop', params })
  }

  setProp({ did, name, value }: { did: string; name: string; value: string }) {
    const params = JSON.stringify([name, value])
    return this.callDevice({ did, method: 'set_ps', params })
  }
}
