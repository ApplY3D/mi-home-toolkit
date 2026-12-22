export type Device = {
  adminFlag: number
  desc: string
  did: string
  extra: { fw_version?: unknown }
  family_id: number
  isOnline: boolean
  // Eligible for a Yeelight check. Only the reply can grant a switch.
  lanControl?: boolean
  localControl?: boolean
  localip: string
  mac: string
  model: string
  spec_type?: string
  name: string
  parent_id: string
  parent_model: string
  pd_id: number
  permitLevel: number
  pid: string
  reset_flag: number
  rssi?: number
  shareFlag: number
  show_mode: number
  token: string
  rowRef?: string
  tokenRef?: string
  uid: number
}

export type GetDevicesResponse = Device[]

type SpecItem = { iid: number; urn: string; label: string }

// Large integer bounds are decimal strings to preserve their exact values.
type SpecNumber = number | string

export type Specification = {
  stale: boolean
  urn: string
  label: string
  services: (SpecItem & {
    properties: (SpecItem & {
      format: string
      access: string[]
      unit: string | null
      range: [SpecNumber, SpecNumber, SpecNumber] | null
      values: { value: boolean | number | string; label: string }[]
    })[]
    actions: (SpecItem & {
      inputs: number[] | null
      outputs: number[] | null
    })[]
  })[]
}

type ReadingState =
  | { kind: 'Value'; value: boolean | number | string; choice: string | null }
  | { kind: 'Unavailable' | 'Unsupported' | 'Offline' }

export type Control = {
  // Panel-only setting from the specification.
  setting?: boolean
  vendor?: boolean
  ticket: string
  domain:
    | { kind: 'Toggle' }
    | { kind: 'Rgb'; allowBlack?: boolean }
    | { kind: 'Range'; min: number; max: number; step: number }
    | { kind: 'Choice'; options: { value: number; label: string }[] }
}

export type Reading = {
  sleepDomain?: Control['domain']
  // A display candidate only. Controls still require a separate live ticket.
  detail?: 'ReadOnly' | 'Toggle' | 'Range' | 'Choice'
  hint?:
    | 'Power'
    | 'Brightness'
    | 'Temperature'
    | 'Rgb'
    | 'Speed'
    | 'Mode'
    | 'Relay'
    | 'TemperatureUnit'
    | 'Measurement'
    | 'TargetHumidity'
    | 'Light'
    | 'Indicator'
    | 'IndicatorBrightness'
    | 'Display'
    | 'DisplayBrightness'
    | 'AirTemperature'
    | 'Humidity'
    | 'Battery'
    | 'Status'
    | 'Volume'
  piid: number
  label: string
  format: string
  unit: string | null
  state: ReadingState
  control?: Control
}

export type WriteResult =
  // Unsent means the bulb's own connection failed before anything was sent.
  | { kind: 'Busy' | 'Stale' | 'Invalid' | 'Rejected' | 'Unknown' | 'Renewed' | 'Unsent' }
  | {
      kind: 'Acknowledged'
      pending: boolean
      check:
        | { kind: 'Matched'; state: ReadingState; ticket?: string }
        | { kind: 'Different'; state: ReadingState }
        | { kind: 'Unavailable' | 'Renewed' }
      // The next complete view after a change on the bulb's own connection.
      view?: Readings
    }

export type LanControl =
  | { kind: 'Available'; enabled: boolean; ticket: string }
  | { kind: 'Busy' | 'Unavailable' | 'Renewed' | 'Stale' }

export type LightReading = {
  field:
    | 'Power'
    | 'Brightness'
    | 'Temperature'
    | 'Rgb'
    | 'BackgroundPower'
    | 'BackgroundBrightness'
    | 'BackgroundTemperature'
    | 'BackgroundRgb'
  state: ReadingState
  control?: Control
  // A remembered value the light does not currently show.
  inactive?: boolean
}

export type LocalSkip =
  | 'NoSpec'
  | 'SpecUnavailable'
  | 'Unverified'
  | 'CloudActions'
  | 'CloudLight'
  | 'NoProperties'
  | 'TooManyProperties'
  | 'Text'

type LocalFallback = 'Standby' | 'Cooldown' | { Skipped: LocalSkip }

export type Readings =
  | {
      local?: LocalFallback
      kind:
        | 'ReadFailed'
        | 'Busy'
        | 'NoSpec'
        | 'Unsupported'
        | 'Stale'
        | 'SpecUnavailable'
        | 'Renewed'
    }
  // All-offline reports keep counts but no property rows or grants.
  | { kind: 'Offline'; local?: LocalFallback; omitted?: number; unavailableActions?: number }
  // Only local control is allowed, and this device did not answer that way.
  | { kind: 'LanOnly'; local?: LocalFallback }
  | {
      kind: 'Available'
      truncated: boolean
      verifySpec: boolean
      omitted?: number
      omittedText?: number
      batchFailed?: boolean
      unavailableActions?: number
      local?: 'Active' | LocalFallback
      services: ReadingService[]
      lights?: LightReading[]
    }

export type ActionControl = {
  kind: 'Identify' | 'Playback' | 'Adjust' | 'Transition' | 'Generic'
  playback?: 'previous' | 'play' | 'pause' | 'next'
  aiid: number
  label: string
  ticket: string
  inputs: {
    piid: number
    label: string
    unit: string
    domain: Extract<Control['domain'], { kind: 'Range' }>
  }[]
}

export type ReadingService = {
  siid: number
  label: string
  properties: Reading[]
  actions?: ActionControl[]
}

export type ActionRequest = {
  action: ActionControl
  inputs: { piid: number; value: number }[]
}

export type ActionResult = {
  kind: WriteResult['kind'] | 'Pending'
}
