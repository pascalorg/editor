import type { FreeElementClass } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'

export type BuiltInKind = Exclude<AnyNode['type'], FreeElementClass>

/** Frozen at the versioned-ingress baseline. Upgraders start above this table. */
export const BASELINE_FAMILY_VERSIONS: Readonly<Record<BuiltInKind, number>> = Object.freeze({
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
  'ridge-vent': 1,
  robot: 1,
  rock: 1,
  roof: 4,
  'roof-segment': 7,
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
  tree: 1,
  'turbine-vent': 3,
  unit: 1,
  wall: 10,
  window: 4,
  zone: 2,
})

export const FAMILY_VERSIONS: Readonly<Record<BuiltInKind, number>> = Object.freeze({
  ...BASELINE_FAMILY_VERSIONS,
  wall: 12,
  column: 2,
  'structural-grid': 2,
  element: 5,
  'element-type': 3,
})

/** Missing entries are the frozen baseline, on disk and on the wire. */
export function sparseFamilyVersions(
  versions: Readonly<Record<string, number>> = FAMILY_VERSIONS,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(versions).filter(
      ([kind, version]) => version > (BASELINE_FAMILY_VERSIONS[kind as BuiltInKind] ?? 0),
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
      versions![kind]! > (current[kind] ?? BASELINE_FAMILY_VERSIONS[kind as BuiltInKind] ?? 0),
  )
}
