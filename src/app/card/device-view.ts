import type { ActionControl, Control, Device, LightReading, Reading, Readings } from '../types'

export type Field = {
  key: string
  // The published key of a setting whose own key is the same on every route.
  published?: string
  label: string
  // The row to paint, which can carry a pending choice.
  row: Reading | LightReading
  // The row as reported. Layout and grants follow this one.
  reported: Reading | LightReading
  unit: string
  hint?: Reading['hint']
  channel?: string
  service?: number
  // Painted as off.
  off?: boolean
  // Its light is off or changing to or from off, so it has no live control.
  passive?: boolean
  // A stored color the light is not showing, e.g. in white light mode.
  idle?: boolean
  // Explain a cloud preset that cannot recall white at this same value.
  storedWarmth?: boolean
  pairedMode?: boolean
  scene?: boolean
  // A Yeelight setting that is granted again once its light is on.
  asleep?: boolean
  sleepRange?: { min: number; max: number }
  text?: string
  panelOnly?: boolean
  // Preserve a display hint's card caption when a setting gains an editor.
  factLabel?: string
}

const names = {
  Power: 'Power',
  Brightness: 'Brightness',
  Temperature: 'Warmth',
  Rgb: 'Color',
  Mode: 'Mode',
  Speed: 'Speed',
  TemperatureUnit: 'Temperature unit',
  TargetHumidity: 'Target humidity',
  Light: 'Light',
  Indicator: 'Indicator light',
  IndicatorBrightness: 'Indicator brightness',
  Display: 'Display',
  DisplayBrightness: 'Display brightness',
  AirTemperature: 'Temperature',
  Humidity: 'Humidity',
  Battery: 'Battery',
  Status: 'Status',
  Volume: 'Volume',
}

const lights = {
  Power: 'Power',
  Brightness: 'Brightness',
  Temperature: 'Temperature',
  Rgb: 'Rgb',
  BackgroundPower: 'Power',
  BackgroundBrightness: 'Brightness',
  BackgroundTemperature: 'Temperature',
  BackgroundRgb: 'Rgb',
} as const

const units = new Map([
  ['percentage', '%'],
  ['celsius', ' °C'],
  ['fahrenheit', ' °F'],
  ['kelvin', ' K'],
  ['watt', ' W'],
  ['volt', ' V'],
  ['ampere', ' A'],
  ['lux', ' lx'],
  ['second', ' s'],
  ['seconds', ' s'],
  ['arcdegrees', '°'],
  ['arcdegress', '°'],
  ['mg/m3', ' mg/m³'],
  ['minute', ' min'],
  ['minutes', ' min'],
  ['hour', ' h'],
  ['hours', ' h'],
  ['pascal', ' Pa'],
  ['μg/m3', ' μg/m³'],
])

function suffix(unit: string | null) {
  return !unit || unit === 'none' ? '' : (units.get(unit) ?? (unit === '%' ? '%' : ' ' + unit))
}

export function rgbHex(value: string | number | boolean) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffff)
    return ''
  return '#' + value.toString(16).padStart(6, '0').toUpperCase()
}

export function format(row: Reading | LightReading, raw = false) {
  const { state } = row
  if (state.kind !== 'Value') return state.kind
  const { value, choice } = state
  const domain = row.control?.domain ?? ('piid' in row ? row.sleepDomain : undefined)
  // A choice code is not a quantity. Capabilities shows the declared unit.
  if (raw && typeof value === 'number' && !('field' in row)) {
    if (choice?.trim()) return `${choice} (code ${value})`
    if (row.detail === 'Choice' || domain?.kind === 'Choice') return `Code ${value}`
  }
  // Some vendors call a 1..65535 integer a percentage. Only attach a %
  // to fields whose scale is understood, even in the diagnostic list.
  const unit =
    'field' in row
      ? lightUnit(row)
      : raw && !row.hint && (row.unit === 'percentage' || row.unit === '%')
        ? ''
        : suffix(row.unit)
  if (!raw && ('field' in row ? lights[row.field] === 'Rgb' : row.hint === 'Rgb'))
    return rgbHex(value) || 'Unavailable'
  if (!raw && domain?.kind === 'Rgb') return rgbHex(value) || 'Unavailable'
  if (!raw && domain?.kind === 'Choice') {
    const option = domain.options.find((option) => option.value === value)
    if (option) return option.label
  }
  if (choice?.trim() && !raw) return choice
  if (!raw && 'detail' in row && row.detail && typeof value === 'boolean') return String(value)
  const text = typeof value === 'boolean' ? (value ? 'On' : 'Off') : value === '' ? '“”' : value
  return (choice?.trim() ? choice + ' (' + text + ')' : text) + unit
}

function lightUnit(row: LightReading) {
  const hint = lights[row.field]
  return hint === 'Brightness' ? '%' : hint === 'Temperature' ? ' K' : ''
}

export function immediate(action: ActionControl) {
  return !action.inputs.length && (action.kind === 'Identify' || action.kind === 'Playback')
}

export function isGroup(device: Device) {
  return device.did.startsWith('group.') || String(device.pid) === '17'
}

export function supportsLan(device: Device) {
  return device.lanControl === true && !isGroup(device)
}

function switchValue(field: Field, row = field.row) {
  const state = row.state
  return state?.kind === 'Value' && typeof state.value === 'boolean' ? state.value : undefined
}

// The native inventory decides which devices can be tried locally.
export const answersAtHome = (device: Device) => device.localControl === true && !isGroup(device)

// Only the classic protocol names rows instead of using published IIDs.
const classic = new Set(['yeelink.light.color3', 'yeelink.light.color4', 'yeelink.light.color5'])
export const localBulb = (device: Device) => answersAtHome(device) && classic.has(device.model)

// Such a bulb reports its settings through MIoT in the cloud and by name at
// home. The spec hints verify which is which, so one key serves both. An
// ambiguous or unknown setting keeps its published key.
const named = new Set(['Power', 'Brightness', 'Temperature', 'Rgb'])
// LAN reports count omitted text separately. Those rows cannot hide a switch.
function mayOmitControls(snapshot: Snapshot) {
  return (
    snapshot.truncated &&
    !(snapshot.local === 'Active' && snapshot.omitted && snapshot.omittedText === snapshot.omitted)
  )
}

export function rowKey(device: Device, snapshot: Snapshot, siid: number, { piid, hint }: Reading) {
  return !isGroup(device) &&
    classic.has(device.model) &&
    !mayOmitControls(snapshot) &&
    hint &&
    named.has(hint) &&
    !snapshot.lights?.some((light) => light.field === hint) &&
    snapshot.services.flatMap((s) => s.properties).filter((p) => p.hint === hint).length === 1
    ? hint
    : siid + '-' + piid
}

// A layout saved under published keys moves to the shared ones once the cloud
// report proves which settings they are. Unknown keys stay for later.
export function shareKeys(layout: Layout, fields: Field[]): Layout {
  const shared = new Map(fields.flatMap((f) => (f.published ? [[f.published, f.key]] : [])))
  if (!layout.some(({ key }) => shared.has(key))) return layout
  const seen = new Set<string>()
  return layout.flatMap((item) => {
    const key = shared.get(item.key) ?? item.key
    if (seen.has(key)) return []
    seen.add(key)
    return [{ ...item, key }]
  })
}

// The bulb itself says that it stores this value but shows another mode.
export function remembered({ reported }: Field) {
  return 'field' in reported && !!reported.inactive
}

export function granted(field: Field) {
  const { control, state } = field.row
  const domain = control?.domain
  // Mirror the setting policy for whole uint32 words, including nonzero words.
  if (
    control?.setting &&
    !field.unit &&
    domain?.kind === 'Range' &&
    (domain.min === 0 || domain.min === 1) &&
    domain.max === 0xffff_ffff &&
    domain.step === 1
  )
    return false
  return (
    !!control?.ticket &&
    state.kind === 'Value' &&
    (control.domain.kind !== 'Toggle' || typeof state.value === 'boolean')
  )
}

export function sleeping(field: Field) {
  return !!field.asleep
}

export function decimalRange({ min, max, step }: Extract<Control['domain'], { kind: 'Range' }>) {
  return ![min, max, step].every(Number.isInteger)
}

// Use a precise editor above the HA auto-mode slider threshold.
// https://github.com/home-assistant/frontend/blob/5226d145023210d2ddc772f568b1e5b971123a32/src/data/number.ts#L8-L19
export function numberMode({ row: { control } }: Field) {
  if (!control?.setting || control.domain.kind !== 'Range') return
  const { min, max, step } = control.domain
  // A decimal keypad may omit the minus key.
  if (min < 0) return 'text'
  if (decimalRange(control.domain)) return 'decimal'
  return (max - min) / step > 256 ? 'numeric' : undefined
}

export function fixedWidth(field: Field) {
  if (numberMode(field)) return true
  const kind = sleeping(field) && field.hint === 'Rgb' ? 'Rgb' : field.row.control?.domain.kind
  return (
    kind === 'Rgb' ||
    kind === 'Choice' ||
    ('piid' in field.row && field.row.sleepDomain?.kind === 'Choice')
  )
}

export function shortcutLabel(field: Field) {
  if (!field.channel) return field.label
  if (field.hint === 'Power')
    return field.channel === 'Ambient' || field.channel === 'Main'
      ? field.channel + ' light'
      : field.channel + ' power'
  if (field.hint === 'Measurement') return field.channel + ' · ' + field.label
  return field.channel + ' ' + field.label.toLowerCase()
}

export type Layout = { key: string; full?: boolean }[]

// Order and widths only. Equal arrangements are the same choice.
export const arrangement = (layout: Layout | null) =>
  layout && JSON.stringify(layout.map(({ key, full }) => [key, !!full]))

// A saved light or other specialized shortcut must never select a generic
// editor automatically, even if the published property has the same address.
export function layoutKey(field: Field) {
  return field.reported.control?.setting ? 'setting-' + (field.published ?? field.key) : field.key
}

export function resolveLayout(layout: Layout, candidates: Field[]) {
  const choices = new Map(candidates.map((field) => [layoutKey(field), field]))
  return layout.flatMap(({ key, full }) => {
    const field = choices.get(key)
    return field ? [{ field, full }] : []
  })
}

type Snapshot = Extract<Readings, { kind: 'Available' }>

// Mode labels with recorded evidence, per model. Extend only with evidence.
const modeModels = new Set(['yeelink.light.color5'])
const lightModes = new Map([
  ['Day', 'white'],
  ['Color', 'color'],
])

// Keep group views independent of the presence of any stray grants or private rows.
function groupReport(data: Snapshot): Snapshot {
  return {
    ...data,
    lights: [],
    services: data.services
      .map(({ siid, label, properties }) => ({
        siid,
        label,
        properties: properties
          .filter((p) => p.hint && (p.state.kind !== 'Value' || typeof p.state.value !== 'string'))
          .map((p) => ({ ...p, control: undefined })),
      }))
      .filter((s) => s.properties.length),
  }
}

// These rows remain settings even when the current report is read-only.
export const settings: Reading['hint'][] = [
  'Power',
  'Brightness',
  'Temperature',
  'Rgb',
  'Speed',
  'Mode',
  'Relay',
  'TemperatureUnit',
  'TargetHumidity',
  'Light',
  'Indicator',
  'IndicatorBrightness',
  'Display',
  'DisplayBrightness',
]
function rank(field: Field) {
  const i = settings.indexOf(field.hint)
  return i < 0 ? settings.length : i
}

function channelName(snapshot: Snapshot, service: Snapshot['services'][number]) {
  const normalize = (text = '') => text.trim().replace(/\s+/g, ' ').toLowerCase()
  const label = service.label?.trim()
  const used = (name: string) =>
    snapshot.services.some((s) => s !== service && normalize(s.label) === normalize(name))
  if (label && !used(label)) return label
  let name = (label || 'Service') + ' ' + service.siid
  // A published name can itself be “Switch 3”.
  while (used(name)) name += ' · ' + service.siid
  return name
}

// Match the parser's word breaks for machine names. Keep the original
// snapshot for Device info, comparisons and writes.
function settingCaption(label: string) {
  return /^[a-z]+(?:[- ][a-z]+)+$/.test(label)
    ? label[0].toUpperCase() + label.slice(1).replaceAll('-', ' ')
    : label
}

function switchSummary(switches: Field[]) {
  return switches
    .map((field) => {
      const label =
        field.channel || (switches.length > 1 || field.hint === 'Relay' ? field.label : '')
      const value = switchValue(field)
      const text = value === undefined ? 'State unavailable' : value ? 'On' : 'Off'
      return label ? label + ' ' + text.toLowerCase() : text
    })
    .join(', ')
}

function sectionsFor(device: Device, snapshot: Snapshot, painted: Painted) {
  const lamp = device.model === 'yeelink.light.lamp15'
  const ambient = snapshot.lights?.some((row) => row.field.startsWith('Background'))
  const sections: { id: number | 'main' | 'ambient'; name: string; fields: Field[] }[] = []
  const active = snapshot.services
    .filter((s) => s.properties.some((p) => p.hint || p.control))
    .sort((a, b) => a.siid - b.siid)
  // An indicator or screen service isn't a second lighting channel.
  const channels = active.filter((s) => s.properties.some((p) => p.hint && named.has(p.hint)))
  const multiple = channels.length > 1
  // A truncated report can omit the other channel entirely.
  const labeled = active.length > 1 || mayOmitControls(snapshot)
  for (const service of active) {
    const fields: Field[] = []
    const label = channelName(snapshot, service)
    for (const row of service.properties) {
      const hint = row.hint
      if (!hint && !row.control) continue
      // Lamp15's aggregate switch is not the front channel. Keep it in
      // the report. Retain independent MIoT readings on a partial outage.
      const duplicate = snapshot.lights?.some(
        (l) =>
          lights[l.field] === hint && !l.field.startsWith('Background') && l.state.kind === 'Value'
      )
      if (
        !row.control &&
        ((lamp && snapshot.lights?.length && hint === 'Power') || (!multiple && duplicate))
      )
        continue
      const published = service.siid + '-' + row.piid
      const key = rowKey(device, snapshot, service.siid, row)
      const sameRole = (p: Reading) =>
        p.hint === hint && (hint !== 'Measurement' || p.label === row.label)
      const duplicateRole = service.properties.some((p) => p !== row && sameRole(p))
      let caption = row.label
      if (hint === 'Relay') caption = label
      else if (hint === 'Measurement') {
        if (duplicateRole) caption += ' ' + row.piid
      } else if (hint && !duplicateRole) caption = names[hint]
      const qualified =
        hint !== 'Relay' &&
        ((hint &&
          named.has(hint) &&
          (mayOmitControls(snapshot) || (multiple && hint !== 'Power'))) ||
          active.some((s) => s !== service && s.properties.some(sameRole)))
      const setting = row.control?.setting
      const origin = row.control?.vendor ? 'Vendor · ' : ''
      const channel = qualified ? label : ambient && channels.includes(service) ? 'Main' : undefined
      fields.push({
        key,
        ...(key !== published && { published }),
        label: setting
          ? `${origin}${settingCaption(label)} · ${settingCaption(row.label)} #${service.siid}.${row.piid}`
          : caption,
        ...(setting && { panelOnly: true }),
        ...(setting &&
          hint &&
          hint !== 'Measurement' && {
            factLabel: channel ? channel + ' ' + caption.toLowerCase() : caption,
          }),
        service: service.siid,
        channel: setting ? undefined : channel,
        unit: suffix(row.unit),
        hint: setting ? undefined : hint,
        row: painted.get(row) ?? row,
        reported: row,
      })
    }
    if (fields.length)
      sections.push({
        id: service.siid,
        name:
          ambient && channels.includes(service) && !multiple ? 'Main light' : labeled ? label : '',
        fields,
      })
  }
  // Merge main light values only with a single service, regardless of its label.
  const main = channels.length === 1 ? channels[0].siid : 'main'
  for (const row of snapshot.lights ?? []) {
    const hint = lights[row.field]
    const id = row.field.startsWith('Background') ? 'ambient' : main
    const channel = id === 'ambient' ? 'Ambient' : ambient ? 'Main' : undefined
    const name = channel ? channel + ' light' : ''
    let section = sections.find((s) => s.id === id)
    if (!section) {
      section = { id, name, fields: [] }
      sections.push(section)
    }
    if (
      row.state.kind !== 'Value' &&
      section.fields.some((f) => f.hint === hint && f.row.state.kind === 'Value')
    )
      continue
    section.fields.push({
      key: row.field,
      label: names[hint],
      hint,
      row: painted.get(row) ?? row,
      reported: row,
      unit: lightUnit(row),
      channel,
    })
  }
  for (const section of sections) {
    section.fields.sort((a, b) => rank(a) - rank(b))
    // Verified Yeelight color bulbs report a white (spec "Day") or color
    // light mode beside both of its controls. The controls already show it.
    // Any other model or mode value, e.g. Night, stays visible verbatim.
    const mode = section.fields.find((f) => f.hint === 'Mode' && !f.reported.control)
    const state = mode?.reported.state
    const choice = state?.kind === 'Value' ? lightModes.get(state.choice?.trim() ?? '') : undefined
    const one = (hint: Field['hint']) => section.fields.filter((f) => f.hint === hint).length === 1
    if (mode && choice && modeModels.has(device.model) && one('Rgb') && one('Temperature')) {
      // Without controls, the mode is the only explanation left.
      mode.panelOnly = !snapshot.verifySpec
      if (choice === 'white') mode.text = 'White'
    }
    if (one('Rgb') && one('Temperature'))
      for (const field of section.fields)
        if (field.hint === 'Rgb' || field.hint === 'Temperature') field.pairedMode = true
    if (snapshot.local === 'Active' && section.fields.filter(remembered).length > 1)
      for (const field of section.fields) if (remembered(field)) field.scene = true
    // Either report says which of the two the light shows.
    const modal =
      mode?.panelOnly !== undefined || (snapshot.local === 'Active' && localBulb(device))
    // The last pending color or warmth decides what the light will show.
    const last = [...painted.keys()]
      .map((row) => section.fields.find((f) => f.reported === row)?.hint)
      .filter((hint) => hint === 'Rgb' || hint === 'Temperature')
      .at(-1)
    for (const field of modal ? section.fields : [])
      if (field.hint === 'Rgb')
        field.idle = last ? last !== 'Rgb' : choice === 'white' || remembered(field)
      else if (field.hint === 'Temperature' && mode?.panelOnly !== undefined && one('Mode'))
        field.storedWarmth = choice === 'color' && !last
    // Only the same service (or the same explicit Yeelight channel) can
    // put an adjustment to sleep. An aggregate switch is not evidence.
    // A main Yeelight field shares a sole MIoT switch.
    const power = section.fields.filter((f) => f.hint === 'Power')
    if (power.length !== 1) continue
    const off = switchValue(power[0]) === false
    const asleep = switchValue(power[0], power[0].reported) === false
    if (!off && !asleep) continue
    for (const field of section.fields) {
      const sleepingDomain = 'piid' in field.reported && field.reported.sleepDomain
      const main = 'field' in field.reported && !field.key.startsWith('Background') && !lamp
      if (
        (field.service === power[0].service || (main && field.service === undefined)) &&
        (sleepingDomain ||
          field.hint === 'Brightness' ||
          field.hint === 'Temperature' ||
          field.hint === 'Rgb')
      ) {
        field.off = off
        field.passive = true
        field.asleep =
          asleep &&
          ('field' in field.reported || !!sleepingDomain) &&
          !field.reported.control &&
          field.reported.state.kind === 'Value' &&
          !snapshot.verifySpec &&
          granted(power[0])
        if (sleepingDomain) {
          if (sleepingDomain.kind === 'Range') field.sleepRange = sleepingDomain
          continue
        }
        // Sleeping Yeelight rows keep the value but have no write grant.
        // Mirror LightField::domain for display while power is pending.
        if (field.asleep && field.hint === 'Brightness') field.sleepRange = { min: 1, max: 100 }
        if (field.asleep && field.hint === 'Temperature')
          field.sleepRange = { min: lamp ? 2700 : 1700, max: 6500 }
      }
    }
  }
  return sections
}

type Painted = Map<Reading | LightReading, Reading | LightReading>

export function present(device: Device, data: Snapshot, painted: Painted = new Map()) {
  const group = isGroup(device)
  const snapshot = group ? groupReport(data) : data
  const sections = sectionsFor(device, snapshot, painted)
  const fields = sections.flatMap((section) => section.fields)
  // An indicator can be on while the outlet is off. Only a primary switch
  // describes the device, regardless of which toggles have grants.
  const switches = fields.filter((f) => f.hint === 'Power' || f.hint === 'Relay')
  // Only a single, unambiguous switch or lamp15's distinct main channel
  // belongs in the header. Never count just the *writable* switches.
  const primary = switches.filter((f) => f.key !== 'BackgroundPower')
  const power =
    primary.length === 1 &&
    (!mayOmitControls(snapshot) || 'field' in primary[0].reported) &&
    primary[0].hint === 'Power' &&
    granted(primary[0]) &&
    primary[0].row.control?.domain.kind === 'Toggle'
      ? primary[0]
      : undefined
  const shortcuts = fields.filter((f) => f !== power && (granted(f) || (!group && sleeping(f))))
  const automatic = shortcuts.filter((f) => !f.reported.control?.setting)
  const paired = automatic.filter((f) => f.hint === 'Brightness' || f.hint === 'Power')
  // Loads are operated in the panel unless the user adds a named shortcut.
  const defaults: Layout = (
    switches.some((f) => f.hint === 'Relay')
      ? []
      : switches.length > 1 && paired.length
        ? paired
        : automatic.sort((a, b) => Number(b.hint === 'Rgb') - Number(a.hint === 'Rgb'))
  ).map(({ key }) => ({ key }))
  const facts = fields.flatMap((f) => {
    if (f.factLabel) return [{ ...f, label: f.factLabel, row: f.reported }]
    if (shortcuts.includes(f) || switches.includes(f) || f.panelOnly || f.hint === 'Measurement')
      return []
    return [f]
  })
  const actions = snapshot.services.filter((s) => s.actions?.some((a) => a.ticket))
  const direct = actions.filter((s) =>
    s.actions?.some((action) => action.ticket && immediate(action))
  )
  if (!facts.length && !switches.length && !automatic.length && !actions.length)
    facts.push(
      ...fields.filter((f) => f.hint === 'Measurement' && f.row.state.kind === 'Value').slice(0, 2)
    )
  let summary = switchSummary(switches)
  if (!summary && group) summary = 'State unavailable'
  if (direct.length && facts.length) {
    summary = [
      summary,
      ...facts.map(
        (f) => (f.hint === 'Status' && !f.channel ? '' : shortcutLabel(f) + ' ') + format(f.row)
      ),
    ]
      .filter(Boolean)
      .join(' · ')
  }
  const lit = switches.some((f) => switchValue(f) === true)
    ? true
    : !mayOmitControls(snapshot) &&
        switches.length &&
        switches.every((f) => switchValue(f) === false)
      ? false
      : undefined
  return { sections, power, shortcuts, defaults, facts, actions, snapshot, direct, summary, lit }
}
