import { inject, Injectable } from '@angular/core'
import { AuthService, type Session } from './auth.service'
import { command, CommandError } from './command'
import { answersAtHome } from './card/device-view'
import { platform } from './platform/platform'
import {
  ActionRequest,
  ActionResult,
  Device,
  GetDevicesResponse,
  LanControl,
  LightReading,
  ReadingService,
  Readings,
  Specification,
  WriteResult,
} from './types'

export type RawRoute = 'AutoLan' | 'LanOnly' | 'Cloud'

type DeviceReply<T> = {
  session: Session
  inventory?: { version: number; devices: Device[] }
  result: { Ok: T } | { Err: { kind: 'CommandInterrupted' } }
}

// Provided by the device list. A detached card, dialog or queued query must
// never acquire a newer account or region when its work finally starts.
@Injectable()
export class MiService {
  auth = inject(AuthService)
  readonly sessionId = this.auth.session()!.id

  // miIO is request/response. The card defers refresh while hidden or editing.
  watch(device: Device, changed: () => void) {
    if (!platform.supportsLocalLights || !answersAtHome(device)) return () => {}
    const timer = setInterval(changed, 30_000)
    return () => clearInterval(timer)
  }

  private async request<T>(name: string, args: Record<string, unknown> = {}, active = () => true) {
    const sessionId = this.sessionId
    if (this.auth.session()?.id !== sessionId) throw new CommandError('StaleSession')
    const request = { ...args, sessionId }
    try {
      const reply = await command<DeviceReply<T>>(name, request)
      if (reply.session.id !== sessionId) throw new CommandError('StaleSession')
      if (reply.inventory)
        this.auth.publishInventory(reply.session, reply.inventory, name === 'get_device')
      void this.auth.syncAccount(sessionId, reply.session)
      if (!active()) throw new CommandError('Cancelled')
      if ('Err' in reply.result) throw new CommandError('CommandInterrupted')
      if (this.auth.session()?.id !== sessionId) throw new CommandError('StaleSession')
      return reply.result.Ok
    } catch (error) {
      if (error instanceof CommandError && error.kind === 'SessionExpired') {
        await this.auth.expire(sessionId, error)
      }
      throw error
    }
  }

  // Public catalog replies never carry session updates or trigger renewal.
  getSpec({ model, spec_type }: Device, refresh: boolean) {
    return command<Specification | null>('get_spec', {
      sessionId: this.sessionId,
      model,
      specType: spec_type,
      refresh,
    })
  }

  getReadings({ did, model, spec_type }: Device, refreshSpec: boolean) {
    return this.request<Readings>('get_readings', {
      target: { did, model, specType: spec_type },
      refreshSpec,
    })
  }

  async readOmitted(device: Device, page: number) {
    const session = this.auth.session()
    if (
      !platform.supportsLocalLights ||
      !this.auth.lanOnly() ||
      session?.id !== this.sessionId ||
      !this.sameRow(device)
    )
      return null
    const { did, model, spec_type, rowRef } = device
    const rows = await command<ReadingService[]>('read_omitted', {
      sessionId: this.sessionId,
      listed: { target: { did, model, specType: spec_type }, rowRef, revision: session.revision },
      page,
    })
    return this.auth.session() === session && this.auth.lanOnly() && this.sameRow(device)
      ? rows
      : null
  }

  invokeAction(
    { did, model, spec_type }: Device,
    siid: number,
    { action: { aiid, ticket }, inputs }: ActionRequest
  ) {
    return this.request<ActionResult>('invoke_action', {
      invocation: { target: { did, model, specType: spec_type }, siid, aiid, ticket, inputs },
    })
  }

  setProperty(
    { did, model, spec_type }: Device,
    siid: number,
    piid: number,
    ticket: string,
    value: boolean | number
  ) {
    return this.request<WriteResult>('set_property', {
      change: { target: { did, model, specType: spec_type }, siid, piid, ticket, value },
    })
  }

  private devices() {
    return this.auth.queries.getQueryData<GetDevicesResponse>(['devices', this.sessionId]) ?? []
  }

  async getDevices() {
    await this.request<void>('get_devices')
    return this.devices()
  }

  // Never put the revealed value in device data or the query cache.
  revealToken({ did, model, spec_type, tokenRef }: Device) {
    if (!tokenRef || this.auth.session()?.id !== this.sessionId) return null
    return command<string | null>('reveal_token', {
      sessionId: this.sessionId,
      target: { did, model, specType: spec_type },
      tokenRef,
    })
  }

  async getDevice(did: string) {
    await this.request<void>('get_device', { did })
    // An absent or repeated identity must never replace a card with another device.
    const matches = this.devices().filter((device) => device.did === did)
    return matches.length === 1 ? matches[0] : null
  }

  currentRow(device: Device) {
    return device.isOnline && this.sameRow(device)
  }

  private sameRow(device: Device) {
    const rows = this.devices().filter((row) => row.did === device.did)
    return rows.length === 1 && rows[0] === device && !!device.rowRef
  }

  commandId() {
    return crypto.getRandomValues(new Uint32Array(4)).join('-')
  }

  stopCommand(commandId: string) {
    return command<void>('stop_command', { sessionId: this.sessionId, commandId }).catch(() => {})
  }

  callDevice(data: {
    route?: RawRoute
    commandId?: string
    active?: () => boolean
    device: Pick<Device, 'did' | 'model' | 'spec_type' | 'rowRef'>
    revision: number
    method: string
    params?: string | null
  }) {
    const {
      device: { did, model, spec_type, rowRef },
      revision,
      method,
      params,
    } = data
    return this.request<unknown>(
      'call_device',
      {
        route: data.route ?? 'Cloud',
        commandId: data.commandId ?? this.commandId(),
        raw: { target: { did, model, specType: spec_type }, rowRef, revision },
        method,
        params: params || undefined,
      },
      data.active
    )
  }

  readLanControl({ did, model, spec_type }: Device, setup = false) {
    return this.request<LanControl>('read_lan_control', {
      ...(setup && { setup }),
      target: { did, model, specType: spec_type },
    })
  }

  setLight(
    { did, model, spec_type }: Device,
    field: 'Lan' | LightReading['field'],
    ticket: string,
    value: boolean | number
  ) {
    return this.request<WriteResult>('set_light', {
      change: { target: { did, model, specType: spec_type }, field, ticket, value },
    })
  }
}
