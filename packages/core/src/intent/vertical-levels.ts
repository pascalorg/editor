import { wallSupportForNodes, wallSupportsForNodes } from '../lib/opening-floor-datum'
import { spatialAncestry } from '../registry/element-host'
import { canFollowTop, surfaceHostOf } from '../registry/surface-host'
import { queryNodes } from '../runtime/node-queries'
import { ELEMENT_BASE_KINDS, isNativeConstruction } from '../schema/element-base-kinds'
import { isElementIn } from '../schema/element-classes'
import type { Binding } from '../schema/intent'
import type { FloorOpeningNode } from '../schema/nodes/floor-opening'
import type { WallNode } from '../schema/nodes/wall'
import type { AnyNode } from '../schema/types'
import { getLevelElevations, getWallTopRange, wallEndingLevels } from '../services/storey'
import { circulationMembership, ownsVerticalExtent } from '../systems/circulation'
import { wallFollowsStorey } from '../systems/wall/wall-top'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import type { IntentFields } from './bindings'
import { isFinishEdit } from './finish-edit'

/** The storeys a node reaches, whatever floor it stands on. */
type LevelReach = {
  baseLevel: string
  buildingId: string | null
  crossed: string[]
  bounding: string[]
  top: string[]
}
export type LevelMembership = LevelReach & {
  /** Resolved building-relative envelope, including support and the high end of a slope. */
  baseY: number
  topY: number
}

export function isShaft(
  node: AnyNode | undefined,
): node is FloorOpeningNode & { base: Binding; top: Binding } {
  return node?.type === 'floor-opening' && !!node.base && !!node.top
}

export function hasVerticalExtent(node: AnyNode | undefined): boolean {
  return hasExtentIn(node, ELEMENT_BASE_KINDS)
}
function hasExtentIn(node: AnyNode | undefined, kinds: typeof ELEMENT_BASE_KINDS): boolean {
  if (isShaft(node)) return true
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
  standsAt = (wall: WallNode) => wallSupportForNodes(wall, nodes).elevation,
): LevelMembership | undefined {
  if (!hasExtentIn(node, kinds)) return undefined
  const general = isElementIn(node, kinds) && !isNativeConstruction(node)
  const span = ownsVerticalExtent(node) ? circulationMembership(node, nodes) : undefined
  const baseLevel = span?.level ?? (general ? node.containedIn : node.parentId) ?? ''
  const datum = elevations.get(baseLevel)
  if (!datum) return undefined
  let base: number
  let top: number
  const shaft = isShaft(node)
  if (shaft) {
    const bound = (binding: Binding, feature: string) => {
      const target = elevations.get(binding.target)
      if (!target || target.buildingId !== datum.buildingId) return NaN
      return (
        target.baseY + ((binding.feature ?? feature) === 'top' ? target.height : 0) + binding.offset
      )
    }
    base = bound(node.base, 'elevation')
    top = bound(node.top, 'top')
    if (!(top > base)) return undefined
  } else if (span) {
    const origin = span.origin ?? datum.baseY
    base = origin + span.base
    top = origin + span.top
  } else if (node?.type === 'wall' && !general) {
    if (!node.start || !node.end) return undefined
    const level = nodes[baseLevel]
    if (
      !node.endHeightOffset &&
      wallFollowsStorey(node, level?.type === 'level' ? (level.height ?? null) : null)
    )
      return undefined
    const support = standsAt(node)
    base = datum.baseY + support
    top = datum.baseY + getWallTopRange(node, baseLevel, nodes, support).high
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
    if (shaft) {
      if (level.baseY <= top + 0.001 && level.baseY + level.height >= base - 0.001) crossed.push(id)
      continue
    }
    if (id !== baseLevel && level.baseY > base + 0.001 && level.baseY < top - 0.001) {
      crossed.push(id)
      // A physical crossing alone must not change legacy room detection or author openings.
      if (!span && 'top' in node && node.top && top - level.baseY >= 0.35 - 1e-9) bounding.push(id)
    }
  }
  if (node?.type === 'wall' && node.top && !general)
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

/**
 * The storeys a node reaches. A wall stands on the ground or on one of the floors of its storey, and
 * reaches the same levels from any of them unless a storey begins in between: only then is it worked
 * out which floor lies under it, for which every floor beside the wall has to be outlined.
 */
function levelReach(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  elevations: ReturnType<typeof getLevelElevations>,
): LevelReach | undefined {
  let floors: number[] | undefined
  const reachFrom = (index: number) =>
    verticalMembership(node, nodes, elevations, ELEMENT_BASE_KINDS, (wall) => {
      floors ??= [...wallSupportsForNodes(wall, nodes)]
      return floors[index]!
    })
  const member = reachFrom(0)
  if (!member) return undefined
  const { baseY: _baseY, topY: _topY, ...reach } = member
  for (let i = 1; floors && i < floors.length; i++) {
    const { baseY: _base, topY: _top, ...other } = reachFrom(i)!
    if (areSemanticValuesEqual(reach, other)) continue
    const { baseY: _low, topY: _high, ...exact } = verticalMembership(node, nodes, elevations)!
    return exact
  }
  return reach
}

/**
 * The nodes listed by the storeys they reach, each worked out when it is asked for and a plain value
 * from then on: where one begins and ends hangs on the floor it stands on. Whoever only wants the
 * storeys reads `reach`.
 */
class Memberships implements ReadonlyMap<string, LevelMembership> {
  constructor(
    private readonly reach: ReadonlyMap<string, LevelReach>,
    private readonly scene: () => Readonly<Record<string, AnyNode>>,
  ) {}
  get size() {
    return this.reach.size
  }
  has(id: string) {
    return this.reach.has(id)
  }
  keys() {
    return this.reach.keys()
  }
  get(id: string): LevelMembership | undefined {
    const nodes = this.scene()
    const node = this.reach.has(id) ? nodes[id] : undefined
    return node && verticalMembership(node, nodes)
  }
  private all() {
    return new Map(
      [...this.reach.keys()].flatMap((id) => {
        const member = this.get(id)
        return member ? [[id, member] as const] : []
      }),
    )
  }
  values() {
    return this.all().values()
  }
  entries() {
    return this.all().entries()
  }
  [Symbol.iterator]() {
    return this.entries()
  }
  forEach(run: Parameters<ReadonlyMap<string, LevelMembership>['forEach']>[0]) {
    this.all().forEach(run)
  }
}

/** Copy-on-write buckets let retained document boundaries keep their memberships. */
export class VerticalLevelIndexes {
  // Free elevations and storey offsets have different origins. Each bucket
  // is tallest first, so a floor query stops at the first non-crossing cap.
  readonly tops: Map<string, readonly { id: string; height: number }[]>
  readonly shownLevels: Map<string, ReadonlySet<string>>
  readonly crossedLevels: Map<string, ReadonlySet<string>>
  readonly boundingLevels: Map<string, ReadonlySet<string>>
  readonly topLevel: Map<string, ReadonlySet<string>>
  /** The storeys each node reaches that reaches further than its own. */
  readonly reach: Map<string, LevelReach>
  /** The scene the lists were last brought up to. */
  private nodes: Readonly<Record<string, AnyNode>> = {}
  /** Every node that reaches further than its storey. */
  readonly members: ReadonlyMap<string, LevelMembership>
  private readonly candidates: Set<string>
  private readonly dirty: Set<string>
  private readonly spatialChanges: Map<string, AnyNode>
  get active() {
    return this.candidates.size > 0 || this.reach.size > 0
  }
  get pending() {
    return this.dirty.size > 0 || this.spatialChanges.size > 0
  }
  constructor(source?: VerticalLevelIndexes) {
    this.tops = new Map(source?.tops)
    this.shownLevels = new Map(source?.shownLevels)
    this.crossedLevels = new Map(source?.crossedLevels)
    this.boundingLevels = new Map(source?.boundingLevels)
    this.topLevel = new Map(source?.topLevel)
    this.reach = new Map(source?.reach)
    this.members = new Memberships(this.reach, () => this.nodes)
    this.nodes = source?.nodes ?? {}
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
      const top = (entry as IntentFields | undefined)?.top
      if (top && entry?.parentId && canFollowTop(entry)) {
        const relative = top.target === entry.parentId
        const key = relative ? `top:${entry.parentId}` : entry.parentId
        const bucket = (this.tops.get(key) ?? []).filter((item) => item.id !== id)
        if (add) {
          bucket.push({ id, height: !top.target ? top.value! : relative ? top.offset : Infinity })
          bucket.sort((a, b) => b.height - a.height)
        }
        if (bucket.length) this.tops.set(key, bucket)
        else this.tops.delete(key)
      }
      if (!entry || !('showOnLevels' in entry)) continue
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
      if (node && surfaceHostOf(node)?.supportScope)
        this.spatialChanges.set(`${phase}:${node.id}`, node)
  }
  flush(nodes: Readonly<Record<string, AnyNode>>) {
    this.nodes = nodes
    if (!this.active) {
      this.dirty.clear()
      this.spatialChanges.clear()
      return
    }
    if (!this.dirty.size && !this.spatialChanges.size) return
    const elevations = getLevelElevations(nodes)
    const buildings = new Set<string | null>()
    for (const changed of this.spatialChanges.values()) {
      if (surfaceHostOf(changed)?.supportScope === 'site') {
        for (const id of this.candidates) this.dirty.add(id)
        continue
      }
      if (elevations.has(changed.id)) {
        buildings.add(elevations.get(changed.id)?.buildingId ?? null)
      }
      buildings.add(spatialAncestry((id) => nodes[id], changed).building ?? null)
    }
    if (buildings.size)
      for (const id of this.candidates)
        if (!this.reach.has(id) || buildings.has(this.reach.get(id)!.buildingId)) this.dirty.add(id)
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
      const before = this.reach.get(id)
      const after = nodes[id] ? levelReach(nodes[id]!, nodes, elevations) : undefined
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
      if (after) this.reach.set(id, after)
      else this.reach.delete(id)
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
