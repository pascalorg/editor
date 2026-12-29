import { ELEMENT_BASE_KINDS, type ElementBaseKinds } from '../schema/element-base-kinds'
import type { FreeElementClass } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'

export type BuiltInKind = Exclude<AnyNode['type'], FreeElementClass>
type HistoricalKind = BuiltInKind | keyof typeof RETIRED_VENT_VERSIONS

/** Frozen at the versioned-ingress baseline. Upgraders start above this table. */
export const BASELINE_FAMILY_VERSIONS: Readonly<Record<HistoricalKind, number>> = Object.freeze({
  beam: 1,
  block: 5,
  'box-vent': 3,
  building: 3,
  cabinet: 8,
  'cabinet-module': 5,
  ceiling: 1,
  chimney: 1,
  column: 1,
  'construction-dimension': 7,
  cupola: 4,
  door: 2,
  dormer: 4,
  downspout: 3,
  'duct-fitting': 3,
  'duct-segment': 2,
  'duct-terminal': 1,
  element: 2,
  'element-type': 2,
  elevator: 1,
  'eyebrow-vent': 3,
  fence: 3,
  'fence-gate': 1,
  'fence-opening': 1,
  'floor-opening': 1,
  guide: 1,
  gutter: 4,
  hedge: 1,
  'hvac-equipment': 1,
  'imported-mesh': 1,
  item: 2,
  lawn: 1,
  'lean-to-extension': 13,
  level: 2,
  lineset: 1,
  'liquid-line': 1,
  measurement: 2,
  'pipe-fitting': 2,
  'pipe-segment': 2,
  'pipe-trap': 1,
  planting: 1,
  'procedural-item': 1,
  ramp: 1,
  'ridge-vent': 1,
  robot: 1,
  rock: 1,
  roof: 4,
  'roof-segment': 7,
  'roof-vent': 0,
  scan: 4,
  separator: 1,
  shelf: 2,
  site: 1,
  skylight: 1,
  slab: 1,
  'solar-panel': 1,
  spawn: 1,
  stair: 2,
  'stair-segment': 2,
  'structural-grid': 1,
  'terrain-break': 1,
  'terrain-tile': 1,
  tree: 1,
  'turbine-vent': 3,
  unit: 1,
  wall: 10,
  window: 4,
  zone: 2,
})

const PRE_ACTIVATION_VERSIONS: Readonly<Record<HistoricalKind, number>> = Object.freeze({
  ...BASELINE_FAMILY_VERSIONS,
  'procedural-item': 2,
  elevator: 2,
  block: BASELINE_FAMILY_VERSIONS['block'] + 1,
  item: BASELINE_FAMILY_VERSIONS['item'] + 1,
  robot: BASELINE_FAMILY_VERSIONS['robot'] + 1,
  spawn: BASELINE_FAMILY_VERSIONS['spawn'] + 1,
  'box-vent': BASELINE_FAMILY_VERSIONS['box-vent'] + 1,
  'eyebrow-vent': BASELINE_FAMILY_VERSIONS['eyebrow-vent'] + 1,
  'turbine-vent': BASELINE_FAMILY_VERSIONS['turbine-vent'] + 1,
  'ridge-vent': BASELINE_FAMILY_VERSIONS['ridge-vent'] + 1,
  cupola: BASELINE_FAMILY_VERSIONS['cupola'] + 1,
  'solar-panel': BASELINE_FAMILY_VERSIONS['solar-panel'] + 1,
  chimney: BASELINE_FAMILY_VERSIONS['chimney'] + 1,
  dormer: BASELINE_FAMILY_VERSIONS['dormer'] + 1,
  gutter: BASELINE_FAMILY_VERSIONS['gutter'] + 1,
  skylight: BASELINE_FAMILY_VERSIONS['skylight'] + 1,

  'pipe-segment': BASELINE_FAMILY_VERSIONS['pipe-segment'] + 1,
  'duct-segment': BASELINE_FAMILY_VERSIONS['duct-segment'] + 1,
  'pipe-fitting': BASELINE_FAMILY_VERSIONS['pipe-fitting'] + 1,
  'duct-fitting': BASELINE_FAMILY_VERSIONS['duct-fitting'] + 1,
  lineset: BASELINE_FAMILY_VERSIONS['lineset'] + 1,
  'liquid-line': BASELINE_FAMILY_VERSIONS['liquid-line'] + 1,
  'duct-terminal': BASELINE_FAMILY_VERSIONS['duct-terminal'] + 2,
  'hvac-equipment': BASELINE_FAMILY_VERSIONS['hvac-equipment'] + 2,
  'pipe-trap': BASELINE_FAMILY_VERSIONS['pipe-trap'] + 2,

  wall: 12,
  column: 3,
  'structural-grid': 2,
  element: 6,
  shelf: 3,
  'element-type': 3,
})

// Spatial sites have their own SI boundary and never become element occurrences.
export const SHARED_ACTIVATION_VERSIONS = Object.freeze({ element: 7, 'element-type': 4, site: 2 })
export const RETIRED_VENT_VERSIONS = Object.freeze({
  'box-vent': 4,
  'eyebrow-vent': 4,
  'ridge-vent': 2,
  'turbine-vent': 4,
})
export function familyBaseline(kind: string): number | undefined {
  return Object.hasOwn(BASELINE_FAMILY_VERSIONS, kind)
    ? BASELINE_FAMILY_VERSIONS[kind as BuiltInKind]
    : undefined
}
export function activationVersions(kinds: ElementBaseKinds): Readonly<Record<string, number>> {
  if (!Object.keys(kinds).length) return PRE_ACTIVATION_VERSIONS
  const current: Record<string, number> = {
    ...PRE_ACTIVATION_VERSIONS,
    site: SHARED_ACTIVATION_VERSIONS.site,
    element: SHARED_ACTIVATION_VERSIONS.element,
    'element-type': SHARED_ACTIVATION_VERSIONS['element-type'],
  }
  for (const [slug, entry] of Object.entries(kinds)) current[slug] = entry.version
  if (kinds['roof-vent'])
    for (const slug of Object.keys(RETIRED_VENT_VERSIONS)) delete current[slug]
  return Object.freeze(current)
}
export const FAMILY_VERSIONS = activationVersions(ELEMENT_BASE_KINDS) as Readonly<
  Record<BuiltInKind, number>
>
export function retiredVent(kind: string, current: Readonly<Record<string, number>>) {
  return !!current['roof-vent'] && Object.hasOwn(RETIRED_VENT_VERSIONS, kind)
}
export function supportedVersion(kind: string, current: Readonly<Record<string, number>>) {
  if (retiredVent(kind, current))
    return RETIRED_VENT_VERSIONS[kind as keyof typeof RETIRED_VENT_VERSIONS]
  return Object.hasOwn(current, kind) ? current[kind] : familyBaseline(kind)
}

/** Missing entries are the frozen baseline, on disk and on the wire. */
export function sparseFamilyVersions(
  versions: Readonly<Record<string, number>> = FAMILY_VERSIONS,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(versions).filter(
      ([kind, version]) => !retiredVent(kind, versions) && version > (familyBaseline(kind) ?? 0),
    ),
  )
}

export function familyVersionFields(versions: Readonly<Record<string, number>> = FAMILY_VERSIONS): {
  familyVersions?: Record<string, number>
} {
  const sparse = sparseFamilyVersions(versions)
  return Object.keys(sparse).length ? { familyVersions: sparse } : {}
}

export function newerFamily(
  versions: Readonly<Record<string, number>> | undefined,
  current: Readonly<Record<string, number>> = FAMILY_VERSIONS,
): string | undefined {
  return Object.keys(versions ?? {}).find(
    (kind) =>
      !Number.isSafeInteger(versions![kind]) ||
      versions![kind]! < 0 ||
      versions![kind]! > (supportedVersion(kind, current) ?? -1),
  )
}
