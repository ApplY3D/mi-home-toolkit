import type { ActionControl, Device, LightReading, Reading, Readings } from '../types'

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
  // A Yeelight setting that is granted again once its light is on.
  asleep?: boolean
  sleepRange?: { min: number; max: number }
  text?: string
  panelOnly?: boolean
}

const names = {
  Power: 'Power',
  Brightness: 'Brightness',
  Temperature: 'Warmth',
  Rgb: 'Color',
  Mode: 'Mode',
  Speed: 'Speed',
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
  ['minute', ' min'],
  ['minutes', ' min'],
  ['hour', ' h'],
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
  // Some vendors call a 1..65535 integer a percentage. Only attach a %
  // to fields whose scale is understood, even in the diagnostic list.
  const unit =
    'field' in row
      ? lightUnit(row)
      : raw && !row.hint && row.unit === 'percentage'
        ? ''
        : suffix(row.unit)
  if (!raw && ('field' in row ? lights[row.field] === 'Rgb' : row.hint === 'Rgb'))
    return rgbHex(value) || 'Unavailable'
  if (choice?.trim() && !raw) return choice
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
export function rowKey(device: Device, snapshot: Snapshot, siid: number, { piid, hint }: Reading) {
  return (localBulb(device) || device.model === 'yeelink.light.color5') &&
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
  return (
    !!control?.ticket &&
    state.kind === 'Value' &&
    (control.domain.kind !== 'Toggle' || typeof state.value === 'boolean')
  )
}

export function sleeping(field: Field) {
  return !!field.asleep
}

export function fixedWidth(field: Field) {
  const kind = sleeping(field) && field.hint === 'Rgb' ? 'Rgb' : field.row.control?.domain.kind
  return kind === 'Rgb' || kind === 'Choice'
}

export function shortcutLabel(field: Field) {
  if (!field.channel) return field.label
  if (field.hint === 'Power')
    return field.channel === 'Ambient' || field.channel === 'Main'
      ? field.channel + ' light'
      : field.channel + ' power'
  return field.channel + ' ' + field.label.toLowerCase()
}

export type Layout = { key: string; full?: boolean }[]

// Order and widths only. Equal arrangements are the same choice.
export const arrangement = (layout: Layout | null) =>
  layout && JSON.stringify(layout.map(({ key, full }) => [key, !!full]))

export function resolveLayout(layout: Layout, candidates: Field[]) {
  const choices = new Map(candidates.map((field) => [field.key, field]))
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

const order: Reading['hint'][] = ['Power', 'Brightness', 'Temperature', 'Rgb', 'Speed', 'Mode']
function rank(field: Field) {
  const i = order.indexOf(field.hint)
  return i < 0 ? order.length : i
}

function channelName(snapshot: Snapshot, service: Snapshot['services'][number]) {
  const label = service.label?.trim()
  if (label && !snapshot.services.some((s) => s !== service && s.label?.trim() === label))
    return label
  return (label || 'Service') + ' ' + service.siid
}

function switchSummary(switches: Field[]) {
  return switches
    .map((field) => {
      const label = field.channel || (switches.length > 1 ? field.label : '')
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
  const multiple =
    active.filter((s) => s.properties.some((p) => order.includes(p.hint) || p.control)).length > 1
  const labeled = active.length > 1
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
      fields.push({
        key,
        ...(key !== published && { published }),
        label:
          hint && !service.properties.some((p) => p !== row && p.hint === hint)
            ? names[hint]
            : row.label,
        service: service.siid,
        channel:
          multiple || active.some((s) => s !== service && s.properties.some((p) => p.hint === hint))
            ? label
            : ambient
              ? 'Main'
              : undefined,
        unit: suffix(row.unit),
        hint,
        row: painted.get(row) ?? row,
        reported: row,
      })
    }
    if (fields.length)
      sections.push({
        id: service.siid,
        name: labeled ? label : ambient ? 'Main light' : '',
        fields,
      })
  }
  // Merge main light values only with a single service, regardless of its label.
  const main = active.length === 1 ? active[0].siid : 'main'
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
    // Only the same service (or the same explicit Yeelight channel) can
    // put an adjustment to sleep. An aggregate switch is not evidence.
    // A main Yeelight field shares a sole MIoT switch.
    const power = section.fields.filter((f) => f.hint === 'Power')
    if (power.length !== 1) continue
    const off = switchValue(power[0]) === false
    const asleep = switchValue(power[0], power[0].reported) === false
    if (!off && !asleep) continue
    for (const field of section.fields) {
      const main = 'field' in field.reported && !field.key.startsWith('Background') && !lamp
      if (
        (field.service === power[0].service || (main && field.service === undefined)) &&
        (field.hint === 'Brightness' || field.hint === 'Temperature' || field.hint === 'Rgb')
      ) {
        field.off = off
        field.passive = true
        field.asleep =
          asleep &&
          'field' in field.reported &&
          !field.reported.control &&
          field.reported.state.kind === 'Value' &&
          !snapshot.verifySpec &&
          granted(power[0])
        // Sleeping Yeelight rows keep the value but have no write grant.
        // Mirror LightField::domain for display while power is pending.
        if (field.asleep && field.hint === 'Brightness') field.sleepRange = { min: 1, max: 100 }
        if (field.asleep && field.hint === 'Temperature')
          field.sleepRange = { min: lamp ? 2700 : 1700, max: 6500 }
      }
    }
  }
  return { sections, multiple }
}

type Painted = Map<Reading | LightReading, Reading | LightReading>

export function present(device: Device, data: Snapshot, painted: Painted = new Map()) {
  const group = isGroup(device)
  const snapshot = group ? groupReport(data) : data
  const { sections, multiple } = sectionsFor(device, snapshot, painted)
  const fields = sections.flatMap((section) => section.fields)
  const switches = fields.filter(
    (f) => f.hint === 'Power' || f.row.control?.domain.kind === 'Toggle'
  )
  // Only a single, unambiguous switch or lamp15's distinct main channel
  // belongs in the header. Never count just the *writable* switches.
  const primary = switches.filter((f) => f.key !== 'BackgroundPower')
  const power =
    !multiple &&
    primary.length === 1 &&
    granted(primary[0]) &&
    primary[0].row.control?.domain.kind === 'Toggle'
      ? primary[0]
      : undefined
  const shortcuts = fields.filter((f) => f !== power && (granted(f) || (!group && sleeping(f))))
  const paired = shortcuts.filter((f) => f.hint === 'Brightness' || f.hint === 'Power')
  const defaults: Layout = (
    (multiple || switches.length > 1) && paired.length
      ? paired
      : [...shortcuts].sort((a, b) => Number(b.hint === 'Rgb') - Number(a.hint === 'Rgb'))
  ).map(({ key }) => ({ key }))
  const facts = fields.filter(
    (f) => !shortcuts.includes(f) && f !== power && !switches.includes(f) && !f.panelOnly
  )
  const actions = snapshot.services.filter((s) => s.actions?.some((a) => a.ticket))
  const direct = actions.filter((s) => s.actions?.every(immediate))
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
    : switches.length && switches.every((f) => switchValue(f) === false)
      ? false
      : undefined
  return { sections, power, shortcuts, defaults, facts, actions, snapshot, direct, summary, lit }
}
