import { wallSupportForNodes } from '../lib/opening-floor-datum'
import { queryNodes } from '../runtime/node-queries'
import { ELEMENT_BASE_KINDS, isNativeConstruction } from '../schema/element-base-kinds'
import { isElementIn, isElementNode } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import { getLevelElevations, getWallTop, wallEndingLevels } from '../services/storey'
import { circulationMembership, ownsVerticalExtent } from '../systems/circulation'
import { wallFollowsStorey } from '../systems/wall/wall-top'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { isFinishEdit } from './finish-edit'

export type LevelMembership = {
  baseLevel: string
  /** Resolved building-relative envelope, including support and the high end of a slope. */
  baseY: number
  topY: number
  buildingId: string | null
  crossed: string[]
  bounding: string[]
  top: string[]
}
export function hasVerticalExtent(node: AnyNode | undefined): boolean {
  return hasExtentIn(node, ELEMENT_BASE_KINDS)
}
function hasExtentIn(node: AnyNode | undefined, kinds: typeof ELEMENT_BASE_KINDS): boolean {
  if (ownsVerticalExtent(node) && isElementIn(node, kinds)) return true
  return node?.type === 'wall' && (!isElementIn(node, kinds) || isNativeConstruction(node))
    ? !!node.top || node.height != null || !!node.endHeightOffset
    : isElementIn(node, kinds) && !isNativeConstruction(node) && !!node.top
}

/** Binding values are in the containing level's frame, never the target's frame. */
export function verticalMembership(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  elevations = getLevelElevations(nodes),
  kinds = ELEMENT_BASE_KINDS,
): LevelMembership | undefined {
  if (!hasExtentIn(node, kinds)) return undefined
  const general = isElementIn(node, kinds) && !isNativeConstruction(node)
  const span = ownsVerticalExtent(node) ? circulationMembership(node, nodes) : undefined
  const baseLevel = span?.level ?? (general ? node.containedIn : node.parentId) ?? ''
  const datum = elevations.get(baseLevel)
  if (!datum) return undefined
  let base: number
  let top: number
  if (span) {
    const origin = span.origin ?? datum.baseY
    base = origin + span.base
    top = origin + span.top
  } else if (node.type === 'wall' && !general) {
    if (!node.start || !node.end) return undefined
    const level = nodes[baseLevel]
    if (
      !node.endHeightOffset &&
      wallFollowsStorey(node, level?.type === 'level' ? (level.height ?? null) : null)
    )
      return undefined
    const support = wallSupportForNodes(node, nodes).elevation
    base = datum.baseY + support
    const start = getWallTop(node, baseLevel, nodes, support, 0)
    top =
      datum.baseY +
      (node.endHeightOffset
        ? Math.max(start, getWallTop(node, baseLevel, nodes, support, 1))
        : start)
  } else {
    if (!general || node.top?.value === undefined) return undefined
    base = datum.baseY + (node.base?.value ?? node.position?.[1] ?? 0)
    top = datum.baseY + node.top.value
  }
  const crossed: string[] = [],
    bounding: string[] = [],
    topLevels: string[] = []
  const levels = [...elevations]
    .filter(([, level]) => level.buildingId === datum.buildingId)
    .sort((a, b) => a[1].baseY - b[1].baseY)
  for (const [id, level] of levels) {
    if (id !== baseLevel && level.baseY > base + 0.001 && level.baseY < top - 0.001) {
      crossed.push(id)
      // A physical crossing alone must not change legacy room detection or author openings.
      if (!span && 'top' in node && node.top && top - level.baseY >= 0.35 - 1e-9) bounding.push(id)
    }
  }
  if (node.type === 'wall' && node.top && !general)
    topLevels.push(...wallEndingLevels(top, datum.buildingId, elevations))
  return {
    baseLevel,
    baseY: base,
    topY: top,
    buildingId: datum.buildingId,
    crossed,
    bounding,
    top: topLevels,
  }
}

/** Copy-on-write buckets let retained document boundaries keep their memberships. */
export class VerticalLevelIndexes {
  readonly shownLevels: Map<string, ReadonlySet<string>>
  readonly crossedLevels: Map<string, ReadonlySet<string>>
  readonly boundingLevels: Map<string, ReadonlySet<string>>
  readonly topLevel: Map<string, ReadonlySet<string>>
  readonly members: Map<string, LevelMembership>
  private readonly candidates: Set<string>
  private readonly dirty: Set<string>
  private readonly spatialChanges: Map<string, AnyNode>
  get active() {
    return this.candidates.size > 0 || this.members.size > 0
  }
  get pending() {
    return this.dirty.size > 0 || this.spatialChanges.size > 0
  }
  constructor(source?: VerticalLevelIndexes) {
    this.shownLevels = new Map(source?.shownLevels)
    this.crossedLevels = new Map(source?.crossedLevels)
    this.boundingLevels = new Map(source?.boundingLevels)
    this.topLevel = new Map(source?.topLevel)
    this.members = new Map(source?.members)
    this.candidates = new Set(source?.candidates)
    this.dirty = new Set(source?.dirty)
    this.spatialChanges = new Map(source?.spatialChanges)
  }
  node(before: AnyNode | undefined, after: AnyNode | undefined) {
    const node = after ?? before
    if (!node || isFinishEdit(before, after)) return
    const id = node.id
    for (const [entry, add] of [
      [before, false],
      [after, true],
    ] as const) {
      if (!entry || !(entry.type === 'wall' || isElementNode(entry))) continue
      for (const levelId of entry.showOnLevels ?? []) {
        const members = new Set(this.shownLevels.get(levelId))
        if (add) members.add(id)
        else members.delete(id)
        if (members.size) this.shownLevels.set(levelId, members)
        else this.shownLevels.delete(levelId)
      }
    }
    if (hasVerticalExtent(before) || hasVerticalExtent(after)) this.dirty.add(id)
    if (hasVerticalExtent(after)) this.candidates.add(id)
    else this.candidates.delete(id)
    if (!this.active) {
      this.dirty.clear()
      this.spatialChanges.clear()
      return
    }
    for (const [phase, node] of [
      ['before', before],
      ['after', after],
    ] as const)
      if (node && ['level', 'building', 'slab', 'site'].includes(node.type))
        this.spatialChanges.set(`${phase}:${node.id}`, node)
  }
  flush(nodes: Readonly<Record<string, AnyNode>>) {
    if (!this.active) {
      this.dirty.clear()
      this.spatialChanges.clear()
      return
    }
    if (!this.dirty.size && !this.spatialChanges.size) return
    const elevations = getLevelElevations(nodes)
    const buildings = new Set<string | null>()
    for (const changed of this.spatialChanges.values()) {
      if (changed.type === 'site') {
        for (const id of this.candidates) this.dirty.add(id)
        continue
      }
      if (changed.type === 'level') {
        buildings.add(elevations.get(changed.id)?.buildingId ?? null)
      }
      let node: AnyNode | undefined = changed
      const seen = new Set<string>()
      while (node && !seen.has(node.id)) {
        seen.add(node.id)
        if (node.type === 'building') {
          buildings.add(node.id)
          break
        }
        node = node.parentId ? nodes[node.parentId] : undefined
      }
      if (!node) buildings.add(null)
    }
    if (buildings.size)
      for (const id of this.candidates)
        if (!this.members.has(id) || buildings.has(this.members.get(id)!.buildingId))
          this.dirty.add(id)
    this.spatialChanges.clear()
    if (!this.dirty.size) return
    const update = (
      index: Map<string, ReadonlySet<string>>,
      levels: string[],
      id: string,
      add: boolean,
    ) => {
      for (const level of levels) {
        const bucket = new Set(index.get(level))
        if (add) bucket.add(id)
        else bucket.delete(id)
        if (bucket.size) index.set(level, bucket)
        else index.delete(level)
      }
    }
    for (const id of this.dirty) {
      const before = this.members.get(id)
      const after = nodes[id] ? verticalMembership(nodes[id]!, nodes, elevations) : undefined
      if (areSemanticValuesEqual(before, after)) continue
      for (const [member, add] of [
        [before, false],
        [after, true],
      ] as const) {
        if (!member) continue
        update(this.crossedLevels, member.crossed, id, add)
        update(this.boundingLevels, member.bounding, id, add)
        update(this.topLevel, member.top, id, add)
      }
      if (after) this.members.set(id, after)
      else this.members.delete(id)
    }
    this.dirty.clear()
  }
}

export function boundaryChildren(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
  indexes: VerticalLevelIndexes,
): AnyNode[] {
  return [
    ...queryNodes(nodes, { parentId: levelId }),
    ...[...(indexes.boundingLevels.get(levelId) ?? [])].map((id) => nodes[id]!),
  ]
}
