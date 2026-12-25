import type { PORT_NODE_KINDS } from '../services/ports'

type RecordData = Record<string, unknown>
export type ServiceKind = (typeof PORT_NODE_KINDS)[number]

// These are the defaults of the last inch-based writers. Never infer a
// document's units from a value (a liquid line can be smaller than one inch).
const profiles = {
  'pipe-segment': { diameter: 2 },
  'pipe-fitting': { diameter: 2, diameter2: 2 },
  'pipe-trap': { diameter: 2 },
  'duct-segment': { diameter: 6, width: 14, height: 8 },
  'duct-fitting': { diameter: 6, width: 14, height: 8, diameter2: 6, width2: 14, height2: 8 },
  'duct-terminal': { collarDiameter: 6, collarWidth: 10, collarHeight: 6 },
  'hvac-equipment': {
    supplyDiameter: 8,
    supplyWidth: 12,
    supplyHeight: 8,
    returnDiameter: 8,
    returnWidth: 14,
    returnHeight: 8,
  },
  lineset: { suctionDiameter: 0.875, liquidDiameter: 0.375 },
  'liquid-line': { diameter: 0.375 },
} satisfies Record<ServiceKind, Record<string, number>>

function record(value: unknown): value is RecordData {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function upgradeServiceProfile(kind: ServiceKind, node: RecordData) {
  function scale(source: RecordData, defaults = false) {
    const target = { ...source }
    for (const [key, fallback] of Object.entries(profiles[kind])) {
      const value = source[key] == null && defaults ? fallback : source[key]
      if (typeof value === 'number') target[key] = value * 0.0254
    }
    return target
  }
  const result = scale(node, true)
  if (record(node.params)) result.params = scale(node.params)
  const convertRow = (row: unknown) =>
    record(row) && record(row.paramOverrides)
      ? { ...row, paramOverrides: scale(row.paramOverrides) }
      : row
  if (record(node.placements)) {
    const placements = { ...node.placements }
    if (Array.isArray(placements.rows)) placements.rows = placements.rows.map(convertRow)
    if (record(placements.retainedOverrides)) {
      placements.retainedOverrides = Object.fromEntries(
        Object.entries(placements.retainedOverrides).map(([key, row]) => [key, convertRow(row)]),
      )
    }
    result.placements = placements
  }
  return result
}

function convert(record: RecordData, key: string, destination: string, factor: number) {
  if (!Object.hasOwn(record, key)) return record
  const { [key]: value, ...rest } = record
  if (value == null)
    return value === null && rest[destination] == null ? { ...rest, [destination]: null } : rest
  if (
    typeof value !== 'number' ||
    (rest[destination] != null && rest[destination] !== value * factor)
  )
    throw new Error(`Invalid or contradictory ${key}`)
  return { ...rest, [destination]: value * factor }
}

export function upgradeSiteUnits(node: RecordData) {
  let site = convert(node, 'sightTriangleFt', 'sightTriangle', 0.3048)
  site = convert(site, 'contourIntervalIn', 'contourInterval', 0.0254)
  if (record(node.parcel))
    site = { ...site, parcel: convert(node.parcel, 'lotAreaSqFt', 'lotArea', 0.09290304) }
  if (record(node.terrainContours)) {
    const contours = convert(node.terrainContours, 'intervalFt', 'interval', 0.3048)
    const lines = Array.isArray(contours.lines)
      ? contours.lines.map((line) =>
          record(line) ? convert(line, 'elevationFt', 'elevation', 0.3048) : line,
        )
      : contours.lines
    site = { ...site, terrainContours: { ...contours, lines } }
  }
  return site
}
