import { queryNodes } from '../runtime/node-queries'
import { isElementNode } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import { getLevelElevations, wallEndingLevels } from '../services/storey'

export type LevelMembership = {
  baseLevel: string
  buildingId: string | null
  crossed: string[]
  bounding: string[]
  top: string[]
}
export function hasVerticalExtent(node: AnyNode | undefined): boolean {
  return !!node && (node.type === 'wall' || isElementNode(node)) && !!node.top
}

/** Binding values are in the containing level's frame, never the target's frame. */
export function verticalMembership(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  elevations = getLevelElevations(nodes),
): LevelMembership | undefined {
  if (!(node.type === 'wall' || isElementNode(node)) || !node.top) return undefined
  const baseLevel = (isElementNode(node) ? node.containedIn : node.parentId) ?? ''
  const datum = elevations.get(baseLevel)
  if (!datum || node.top.value === undefined) return undefined
  const top = datum.baseY + node.top.value
  const base =
    datum.baseY + (node.type === 'wall' ? node.top.value - (node.height ?? 0) : node.position[1])
  const crossed: string[] = [],
    bounding: string[] = [],
    topLevels: string[] = []
  const levels = [...elevations]
    .filter(([, level]) => level.buildingId === datum.buildingId)
    .sort((a, b) => a[1].baseY - b[1].baseY)
  for (const [id, level] of levels) {
    if (id !== baseLevel && level.baseY > base + 0.001 && level.baseY < top - 0.001) {
      crossed.push(id)
      if (top - level.baseY >= 0.35 - 1e-9) bounding.push(id)
    }
  }
  if (node.type === 'wall') topLevels.push(...wallEndingLevels(top, datum.buildingId, elevations))
  return { baseLevel, buildingId: datum.buildingId, crossed, bounding, top: topLevels }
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
    if (!node) return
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
      if (JSON.stringify(before) === JSON.stringify(after)) continue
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
