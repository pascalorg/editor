import {
  type AnyNode,
  containsPoint,
  type LevelNode,
  resolveLinkedLevelPrototype,
} from '@pascal-app/core'
import type { InteriorCullViewerState } from './interior-cull/cull-view'
import type { LevelCullMetadata } from './interior-cull/level-metadata'

/** Everything the cover answer reads from the viewer. The camera is not part of it. */
export type CutawayView = Pick<
  InteriorCullViewerState,
  'hideLevelsAboveSelection' | 'showCeilingTops' | 'selection'
>

type Nodes = Readonly<Record<string, AnyNode>>

export function inverseTransformLinkedLevelPoint(
  x: number,
  z: number,
  rotationDeg: number,
  mirrorAxis: 'none' | 'x' | 'z',
): [number, number] {
  let rx = x
  let rz = z
  if (rotationDeg) {
    const rad = (-rotationDeg * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    rx = x * cos + z * sin
    rz = -x * sin + z * cos
  }
  return [mirrorAxis === 'x' ? -rx : rx, mirrorAxis === 'z' ? -rz : rz]
}

export function isPointInsideSlabHoleOnly(
  levelId: string,
  pt: [number, number],
  meta: LevelCullMetadata,
): boolean {
  const holes = meta.slabHolesByLevelId.get(levelId)
  if (!holes || holes.length === 0) return false
  const solid = meta.upperSlabCoverByLevelId.get(levelId)
  if (solid && containsPoint(solid, pt)) return false
  for (let i = 0; i < holes.length; i++) {
    if (containsPoint([{ outer: holes[i]!, holes: [] }], pt)) return true
  }
  return false
}

function isUpperLevelOpaqueCoveringXZ(
  upper: LevelNode,
  pt: [number, number],
  nodes: Nodes,
  meta: LevelCullMetadata,
  showCeilingTops: boolean,
): boolean {
  if (showCeilingTops) {
    const upperCeilings = meta.ceilingEnclosures.get(upper.id)
    if (upperCeilings && containsPoint(upperCeilings, pt)) return true
  }
  const cover = meta.opaqueUpperSlabCoverByLevelId.get(upper.id)
  if (cover && containsPoint(cover, pt) && !isPointInsideSlabHoleOnly(upper.id, pt, meta)) {
    return true
  }
  if (upper.instanceOf) {
    const resolved = resolveLinkedLevelPrototype(nodes, upper)
    if (resolved) {
      const protoPt = inverseTransformLinkedLevelPoint(
        pt[0],
        pt[1],
        resolved.rotationDeg,
        resolved.mirrorAxis,
      )
      if (showCeilingTops) {
        const protoCeilings = meta.ceilingEnclosures.get(resolved.prototype.id)
        if (protoCeilings && containsPoint(protoCeilings, protoPt)) return true
      }
      const protoCover = meta.opaqueUpperSlabCoverByLevelId.get(resolved.prototype.id)
      if (
        protoCover &&
        containsPoint(protoCover, protoPt) &&
        !isPointInsideSlabHoleOnly(resolved.prototype.id, protoPt, meta)
      ) {
        return true
      }
    }
  }
  return false
}

/** Whether an opaque floor slab, ceiling or roof covers the point under the cut. */
export function computeCoveredUnderCut(
  levelId: string,
  x: number,
  z: number,
  nodes: Nodes,
  viewer: CutawayView,
  meta: LevelCullMetadata,
): boolean {
  const level = nodes[levelId] as LevelNode | undefined
  if (level?.type !== 'level') return false
  if (!viewer.hideLevelsAboveSelection || !viewer.selection?.levelId) return false
  const selected = nodes[viewer.selection.levelId]
  if (
    selected?.type !== 'level' ||
    level.level >= selected.level ||
    (level.parentId ?? null) !== (selected.parentId ?? null)
  ) {
    return false
  }

  const pt: [number, number] = [x, z]
  const ceilings = meta.ceilingEnclosures.get(levelId)
  if (viewer.showCeilingTops && ceilings && ceilings.length > 0 && containsPoint(ceilings, pt)) {
    return true
  }

  const buildingId = meta.buildingByLevelId.get(levelId) ?? null
  const scopeKey = buildingId ? `b:${buildingId}` : `p:${level.parentId ?? ''}`
  const siblings = meta.siblingsByScope.get(scopeKey) ?? []
  for (let i = 0; i < siblings.length; i++) {
    const upper = siblings[i]!
    if (upper.level <= level.level || upper.level > selected.level) continue
    if (isUpperLevelOpaqueCoveringXZ(upper, pt, nodes, meta, Boolean(viewer.showCeilingTops))) {
      return true
    }
  }

  const roofSources = meta.roofSourcesByScope.get(scopeKey)
  if (roofSources) {
    for (let i = 0; i < roofSources.length; i++) {
      const roof = roofSources[i]!
      if (roof.levelId !== null && roof.levelNumber > selected.level) continue
      if (buildingId !== null) {
        if (roof.levelNumber < level.level) continue
      } else {
        const coversStandalone =
          roof.levelId === null || roof.levelId === levelId || roof.levelNumber > level.level
        if (!coversStandalone) continue
      }
      if (roof.unbounded || (roof.polygons.length > 0 && containsPoint(roof.polygons, pt))) {
        return true
      }
    }
  }

  return false
}

/** Points are resting cluster centres. Only a level in motion makes new ones, so drop them all. */
export const MAX_COVER_POINTS_PER_LEVEL = 16_384

type LevelAnswers = { size: number; byX: Map<number, Map<number, boolean>> }
type Slots<K, V> = { get(key: K): V | undefined; set(key: K, value: V): unknown }

function slot<K, V>(slots: Slots<K, V>, key: K, create: () => V): V {
  const found = slots.get(key)
  if (found) return found
  const made = create()
  slots.set(key, made)
  return made
}

const newMap = () => new Map()
const newLevel = (): LevelAnswers => ({ size: 0, byX: new Map() })

/**
 * Keyed by the cull metadata, not by `nodes`: a document edit makes new metadata, and so does an
 * authored geometry revision on the same `nodes`.
 */
const answers = new WeakMap<LevelCullMetadata, Map<string, Map<string, LevelAnswers>>>()

/** `computeCoveredUnderCut`, answered once per point: the camera never changes the result. */
export function isCoveredUnderCut(
  levelId: string,
  x: number,
  z: number,
  nodes: Nodes,
  viewer: CutawayView,
  meta: LevelCullMetadata,
): boolean {
  const selectedId = viewer.selection?.levelId
  if (!viewer.hideLevelsAboveSelection || !selectedId) return false
  const view = viewer.showCeilingTops ? `ceilings:${selectedId}` : selectedId
  const level = slot(slot(slot(answers, meta, newMap), view, newMap), levelId, newLevel)
  const known = level.byX.get(x)?.get(z)
  if (known !== undefined) return known
  const covered = computeCoveredUnderCut(levelId, x, z, nodes, viewer, meta)
  if (level.size >= MAX_COVER_POINTS_PER_LEVEL) {
    level.byX.clear()
    level.size = 0
  }
  slot(level.byX, x, newMap).set(z, covered)
  level.size++
  return covered
}
