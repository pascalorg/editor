/**
 * Shared plan-layout clearance for agent tools.
 *
 * - Door keep-outs (level-scoped)
 * - Item–item AABB overlap (rotation + scale aware)
 * - Placement candidate search when primary pose is blocked
 *
 * See packages/mcp/docs/layout-clearance-error-log.md for regression checklist.
 */

import { floorConstructionLift, liftedManualSlab } from '../lib/floor-construction-lift'
import { floorFinishTopAt } from '../lib/floor-script'
import { selectSlabSupportForItem } from '../lib/item-slab-support'
import { getRenderableSlabPolygon } from '../lib/slab-polygon'
import { levelBaseElevationAt } from '../lib/terrain-support-query'
import { jointReach, partMoves } from '../procedural-items/joints'
import type { ProceduralItemNode } from '../procedural-items/node'
import { proceduralFootprint } from '../procedural-items/node-frames'
import {
  type Evaluation,
  evaluateRecipe,
  shapeBounds,
  shapeBoundsAtYaw,
  shapeReachPoints,
  sweptEvaluationBoundsAtYaw,
} from '../procedural-items/recipe'
import type { Frame } from '../procedural-items/spatial'
import {
  type Bounds,
  boundsOf,
  boxCorners,
  frame,
  rotateVector,
  transformPoint,
} from '../procedural-items/spatial'
import { nodeLevelFrame } from '../procedural-items/world-pose'
import { type AnyNode, getScaledDimensions, type ItemNode } from '../schema'
import { resolveCeilingHeight } from '../services/level-height'
import { CEILING_DRAW_OFFSET } from '../services/storey'
import {
  aabbsOverlap,
  type BlockedDoorIssue,
  clipPolygonToAabb,
  type DoorBlockReading,
  type DoorClearZone,
  type DoorSide,
  findBlockedDoors as findBlockedDoorsByBox,
  findParentByChildren,
  hasNonFloorItemAttachment,
  itemNodePlanAabb,
  itemNodePlanCorners,
  itemPlanAabb,
  PLANAR_ROTATION_EPSILON,
  type PlanAabb,
  proceduralNodePlanAabb,
  resolveNodeLevelId,
} from './door-clearance'
import { designedTogether, isFloorUnderlay, isWallDressing, wallBoundWord } from './furniture-kind'
import { type ItemSolid, manifestSolids, relateSolids } from './item-solids'
import {
  itemLevelHeightRange,
  itemLevelPose,
  itemPlanAabbInLevel,
  proceduralItemLevelPose,
  proceduralPlanAabbInLevel,
  proceduralPlanCornersInLevel,
} from './item-space'
import {
  axisOverlap,
  type ClearMove,
  clearingMoves,
  describeMoves,
  metres,
  roundBox,
  roundMm,
} from './plan-clearance'
import { distanceToSegment, pointInPolygon, type Vec2 } from './plan-geometry'

export {
  aabbsOverlap,
  collectDoorKeepouts,
  inspectProceduralItemPlanFootprint,
  itemNodePlanAabb,
  itemPlanAabb,
  type PlanAabb,
  proceduralNodePlanAabb,
  resolveNodeLevelId,
} from './door-clearance'

import { queryNodes } from './scene-queries'

/** Minimum free space (m) required between item footprints. */
export const DEFAULT_ITEM_GAP = 0.08

export type OccupiedFootprint = {
  id: string
  name?: string
  levelId?: string | null
  aabb: PlanAabb
}

/**
 * How far two items stand in or from each other. Boxes: the depth along the shallower axis and
 * along each, or the gap, with the moves of `a` that leave the clearance. Real shapes (wall
 * panelling): the area they share, or the plan gap between them, and no moves.
 */
export type ItemPairReading =
  | { overlapM: number; overlapAlongM: { x: number; z: number }; clearBy: ClearMove[] }
  | { gapM: number; clearBy: ClearMove[] }
  | { overlapAreaM2: number }
  | { gapM: number }

export type ItemCollision = {
  aId: string
  bId: string
  aName?: string
  bName?: string
  levelId?: string | null
  kind: 'item-aabb'
  violation: 'overlap' | 'clearance'
  minimumClearanceMeters: number
  /** Of a and of b: the boxes the check reads. */
  footprints: [PlanAabb, PlanAabb]
  reading: ItemPairReading
  message: string
}

function boxReading(a: PlanAabb, b: PlanAabb, gap: number): ItemPairReading {
  const shared = axisOverlap(a, b)
  const depth = Math.min(shared.x, shared.z)
  const clearBy = clearingMoves(a, b, gap)
  return depth > 0
    ? {
        overlapM: roundMm(depth),
        overlapAlongM: { x: roundMm(shared.x), z: roundMm(shared.z) },
        clearBy,
      }
    : { gapM: roundMm(-depth), clearBy }
}

function collisionMessage(
  violation: ItemCollision['violation'],
  gap: number,
  [a, b]: [{ id: string; name?: string }, { id: string; name?: string }],
  reading: ItemPairReading,
): string {
  const [first, second] = [a.name ?? a.id, b.name ?? b.id]
  const pair = `${first} (${a.id}) and ${second} (${b.id})`
  const how =
    'overlapAreaM2' in reading
      ? `share ${metres(reading.overlapAreaM2)} m²`
      : 'overlapAlongM' in reading
        ? `by ${metres(reading.overlapAlongM.x)} m along x and ${metres(reading.overlapAlongM.z)} m along z`
        : `are ${metres(reading.gapM)} m apart`
  const lead =
    violation === 'overlap'
      ? `Items overlap: ${pair} ${how}`
      : `Items are closer than ${gap} m: ${pair} ${how}`
  const shapes = 'clearBy' in reading ? 'footprint boxes' : 'real shapes'
  const moves =
    'clearBy' in reading
      ? ` ${first} is ${gap} m clear of ${second}, the gap the check keeps, after ${describeMoves(reading.clearBy)}.`
      : ''
  return `${lead} (${shapes}).${moves}`
}

export function nodeItemAabb(node: AnyNode): PlanAabb | null {
  return node.type === 'procedural-item' ? proceduralNodePlanAabb(node) : itemNodePlanAabb(node)
}

function hasNonFloorHost(node: AnyNode, byId: Map<string, AnyNode>): boolean {
  let current: AnyNode | undefined = node
  const seen = new Set<string>()
  while (current && current.type !== 'level') {
    if (seen.has(current.id)) return true
    seen.add(current.id)
    if (
      current.type === 'ceiling' ||
      current.type === 'wall' ||
      current.type === 'roof' ||
      current.type === 'roof-segment' ||
      current.type === 'block'
    )
      return true
    if (current.type === 'procedural-item') {
      if (current.wallId || current.recipe?.mounting) return true
    } else if (current.type === 'item' && hasNonFloorItemAttachment(current)) {
      return true
    }
    current =
      current.parentId && byId.has(current.parentId)
        ? byId.get(current.parentId)
        : findParentByChildren(current.id, byId)
  }
  return false
}

function cachedEvaluateProcedural(
  node: ProceduralItemNode,
  cache: Map<string, Evaluation | null>,
): Evaluation | null {
  if (cache.has(node.id)) return cache.get(node.id) ?? null
  if (!Array.isArray(node.recipe?.parts)) {
    cache.set(node.id, null)
    return null
  }
  try {
    const evaluated = evaluateRecipe(node.recipe, node.parameters)
    cache.set(node.id, evaluated)
    return evaluated
  } catch {
    cache.set(node.id, null)
    return null
  }
}

function recordFromNodes(nodes: readonly AnyNode[]): Record<string, AnyNode> {
  const presentIds = new Set<string>(nodes.map((n) => n.id))
  const parentOf = new Map<string, string>()
  for (const node of nodes) {
    if (!('children' in node) || !Array.isArray(node.children)) continue
    for (const child of node.children as unknown[]) {
      const childId = typeof child === 'string' ? child : (child as { id?: unknown } | null)?.id
      if (typeof childId === 'string' && !parentOf.has(childId)) parentOf.set(childId, node.id)
    }
  }
  const out: Record<string, AnyNode> = Object.create(null)
  for (const node of nodes) {
    const hasValidParent = Boolean(node.parentId && presentIds.has(node.parentId))
    const inferredParent = parentOf.get(node.id)
    out[node.id] =
      !hasValidParent && inferredParent ? ({ ...node, parentId: inferredParent } as AnyNode) : node
  }
  return out
}

export function collectOccupiedFootprints(
  nodes: Iterable<AnyNode>,
  options?: {
    levelId?: string
    excludeIds?: Set<string>
    floorOnly?: boolean
    includeMotionReach?: boolean
    evalCache?: Map<string, Evaluation | null>
    frameCache?: Map<string, Frame>
    sweptCache?: Map<string, SweptProceduralBounds | null>
    nodesRecord?: Record<string, AnyNode>
  },
): OccupiedFootprint[] {
  const list = [...nodes]
  const nodesRecord = options?.nodesRecord ?? recordFromNodes(list)
  const byId = new Map<string, AnyNode>(list.map((n) => [n.id, ownNode(nodesRecord, n.id) ?? n]))
  const evalCache = options?.evalCache ?? new Map<string, Evaluation | null>()
  const frameCache = options?.frameCache ?? new Map<string, Frame>()
  const sweptCache = options?.sweptCache ?? new Map<string, SweptProceduralBounds | null>()
  const includeMotionReach = options?.includeMotionReach !== false
  const out: OccupiedFootprint[] = []
  for (const rawNode of list) {
    if (rawNode.type !== 'item' && rawNode.type !== 'procedural-item') continue
    const stored = ownNode(nodesRecord, rawNode.id)
    const node =
      stored && stored.type === rawNode.type ? (stored as ItemNode | ProceduralItemNode) : rawNode
    if (options?.excludeIds?.has(node.id)) continue
    if (options?.floorOnly && hasNonFloorHost(node, byId)) continue
    const effectiveParent =
      node.parentId && byId.has(node.parentId)
        ? byId.get(node.parentId)
        : findParentByChildren(node.id, byId)
    if (node.type === 'procedural-item') {
      const levelId = resolveNodeLevelId(node.id, byId)
      if (options?.levelId && levelId !== options.levelId) continue
      if (effectiveParent?.type === 'level' && isFloorUnderlay(node)) continue
      if (node.wallId || effectiveParent?.type === 'wall') continue
      if (!planarRotation(node.rotation)) continue
      const evaluated = cachedEvaluateProcedural(node, evalCache)
      if (!evaluated) continue
      const aabb = proceduralPlanAabbInLevel(node, byId, {
        nodes: nodesRecord,
        frameCache,
        evaluated,
        includeMotionReach,
      })
      if (!aabb) continue
      const name = node.name ?? node.recipe?.name
      out.push({
        id: node.id,
        name: typeof name === 'string' ? name : undefined,
        levelId,
        aabb,
      })
      continue
    }
    const levelId = resolveNodeLevelId(node.id, byId)
    if (options?.levelId && levelId !== options.levelId) continue
    if (effectiveParent?.type === 'level' && isFloorUnderlay(node)) continue
    // A wall's children keep wall-local coordinates and are read by the wall observations.
    if (effectiveParent?.type === 'wall') continue
    const aabb = itemPlanAabbInLevel(node, byId, { nodes: nodesRecord, frameCache })
    if (!aabb) continue
    const name = node.name ?? node.asset?.name
    out.push({
      id: node.id,
      name: typeof name === 'string' ? name : undefined,
      levelId,
      aabb,
    })
  }
  return out
}

type ItemVerticalInterval = { levelId: string; min: number; max: number }

function finiteVec3(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    [value[0], value[1], value[2]].every(Number.isFinite)
  )
}

function planarRotation(value: unknown): value is [number, number, number] {
  return (
    finiteVec3(value) &&
    Math.abs(value[0]) <= PLANAR_ROTATION_EPSILON &&
    Math.abs(value[2]) <= PLANAR_ROTATION_EPSILON
  )
}

function ownNode(
  nodes: Readonly<Record<string, AnyNode>>,
  id: string | null | undefined,
): AnyNode | undefined {
  return typeof id === 'string' && Object.hasOwn(nodes, id) ? nodes[id] : undefined
}

function finiteNumbers(value: unknown, memo = new WeakMap<object, boolean>()): boolean {
  const visiting = new Set<object>()
  const walk = (current: unknown): { ok: boolean; cyclic: boolean } => {
    if (typeof current === 'number') return { ok: Number.isFinite(current), cyclic: false }
    if (current && typeof current === 'object') {
      const cached = memo.get(current)
      if (cached !== undefined) return { ok: cached, cyclic: false }
      if (visiting.has(current)) return { ok: false, cyclic: true }
      visiting.add(current)
      let ok = true
      let cyclic = false
      const entries = Array.isArray(current) ? current : Object.values(current)
      for (const entry of entries) {
        const res = walk(entry)
        if (res.cyclic) cyclic = true
        if (!res.ok) {
          ok = false
          break
        }
      }
      visiting.delete(current)
      if (!cyclic) {
        memo.set(current, ok)
      }
      return { ok, cyclic }
    }
    return { ok: true, cyclic: false }
  }
  return walk(value).ok
}

type LevelSlabSupportCacheEntry = {
  slabs: Extract<AnyNode, { type: 'slab' }>[]
  polygonsBySlabId: Map<string, ReturnType<typeof getRenderableSlabPolygon>>
}

type LevelSlabSupportSceneCache = {
  byLevel: Map<string, LevelSlabSupportCacheEntry>
  slabsByLevel: Map<string, Extract<AnyNode, { type: 'slab' }>[]>
  wallsByLevel: Map<string, Extract<AnyNode, { type: 'wall' }>[]>
}

const levelSlabSupportCache = new WeakMap<Record<string, AnyNode>, LevelSlabSupportSceneCache>()

function getLevelSlabSupportCacheEntry(
  nodes: Record<string, AnyNode>,
  levelId: string,
): LevelSlabSupportCacheEntry {
  let sceneCache = levelSlabSupportCache.get(nodes)
  if (!sceneCache) {
    const slabsByLevel = new Map<string, Extract<AnyNode, { type: 'slab' }>[]>()
    const wallsByLevel = new Map<string, Extract<AnyNode, { type: 'wall' }>[]>()
    for (const item of queryNodes(nodes, { type: ['slab', 'wall'] })) {
      if (item.type === 'slab' && item.parentId) {
        const group = slabsByLevel.get(item.parentId) ?? []
        group.push(liftedManualSlab(nodes, item))
        slabsByLevel.set(item.parentId, group)
      } else if (item.type === 'wall') {
        let parent = ownNode(nodes, item.parentId)
        for (let depth = 0; parent && parent.type !== 'level' && depth < 16; depth++) {
          parent = ownNode(nodes, parent.parentId)
        }
        if (parent?.type === 'level') {
          const group = wallsByLevel.get(parent.id) ?? []
          group.push(item)
          wallsByLevel.set(parent.id, group)
        }
      }
    }
    sceneCache = { byLevel: new Map(), slabsByLevel, wallsByLevel }
    levelSlabSupportCache.set(nodes, sceneCache)
  }
  const existing = sceneCache.byLevel.get(levelId)
  if (existing) return existing
  const slabs = sceneCache.slabsByLevel.get(levelId) ?? []
  const walls = sceneCache.wallsByLevel.get(levelId) ?? []
  const polygonsBySlabId = new Map<string, ReturnType<typeof getRenderableSlabPolygon>>()
  for (const slab of slabs) {
    polygonsBySlabId.set(
      slab.id,
      getRenderableSlabPolygon(slab, {
        walls,
        siblingSlabs: slabs.filter((other) => other.id !== slab.id),
      }),
    )
  }
  const entry: LevelSlabSupportCacheEntry = { slabs, polygonsBySlabId }
  sceneCache.byLevel.set(levelId, entry)
  return entry
}

function electFloorPlacedLift(
  node: (ItemNode | ProceduralItemNode) & { supportSlabId?: string },
  footprint: {
    position: [number, number, number]
    dimensions: [number, number, number]
    rotation: [number, number, number]
  },
  nodes: Record<string, AnyNode>,
): number {
  const levelId = node.parentId!
  // Sample ground at the node's own XZ origin to match floor-placed-elevation.ts.
  const ground = () =>
    levelBaseElevationAt(nodes, levelId, node.position[0], node.position[2]) +
    floorConstructionLift(nodes, node)
  if (node.supportSlabId === 'ground') return ground()
  const { slabs, polygonsBySlabId } = getLevelSlabSupportCacheEntry(nodes, levelId)
  const support = selectSlabSupportForItem(
    slabs,
    footprint,
    (slab) => polygonsBySlabId.get(slab.id) ?? [],
    { preferredSlabId: node.supportSlabId },
  )
  if (!support) return ground()
  return (
    floorFinishTopAt(nodes, levelId, support.id, footprint.position[0], footprint.position[2]) ??
    support.elevation
  )
}

/** Snapshot counterpart of the item floorPlaced support election; never reads the live grid. */
function itemFloorLift(node: ItemNode, nodes: Record<string, AnyNode>): number {
  // The renderer's item floorPlaced.applies skips corrective surface attachments.
  if (node.asset.attachTo) return 0
  return electFloorPlacedLift(
    node,
    { position: node.position, dimensions: getScaledDimensions(node), rotation: node.rotation },
    nodes,
  )
}

function proceduralFloorLift(node: ProceduralItemNode, nodes: Record<string, AnyNode>): number {
  if (node.recipe?.mounting || node.wallId) return 0
  const fp = proceduralFootprint(node)
  return electFloorPlacedLift(node, fp, nodes)
}

function hasItemHostRef(node: ItemNode): boolean {
  return Boolean(node.wallId || node.roofSegmentId || node.roofFace || node.blockFaceId)
}

function resolveHostChainBaseElevation(
  root: ItemNode | ProceduralItemNode,
  nodes: Record<string, AnyNode>,
  evalCache?: Map<string, Evaluation | null>,
): { levelId: string; baseY: number } | undefined {
  const rootParent = ownNode(nodes, root.parentId)
  if (rootParent?.type === 'level' && finiteNumbers(rootParent)) {
    if (root.type === 'procedural-item' && (root.wallId || root.recipe?.mounting)) {
      return undefined
    }
    if (root.type === 'item' && hasItemHostRef(root)) {
      return undefined
    }
    try {
      const baseY =
        root.type === 'procedural-item'
          ? proceduralFloorLift(root, nodes)
          : itemFloorLift(root, nodes)
      return Number.isFinite(baseY) ? { levelId: rootParent.id, baseY } : undefined
    } catch {
      return undefined
    }
  }
  if (
    root.type === 'procedural-item' &&
    !root.wallId &&
    planarRotation(root.rotation) &&
    root.recipe?.mounting?.attachTo === 'ceiling' &&
    rootParent?.type === 'ceiling' &&
    rootParent.parentId
  ) {
    const level = ownNode(nodes, rootParent.parentId)
    if (level?.type !== 'level' || !finiteNumbers(level) || !finiteNumbers(rootParent)) {
      return undefined
    }
    try {
      const evaluated = evalCache
        ? cachedEvaluateProcedural(root, evalCache)
        : evaluateRecipe(root.recipe, root.parameters)
      if (!evaluated?.surfaces.some((s) => s.id === root.recipe?.mounting?.reference)) {
        return undefined
      }
      const baseY = resolveCeilingHeight(rootParent, nodes) - CEILING_DRAW_OFFSET
      return Number.isFinite(baseY) ? { levelId: level.id, baseY } : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function resolveValidHostChainRoot(
  node: ItemNode | ProceduralItemNode,
  nodes: Record<string, AnyNode>,
): ItemNode | ProceduralItemNode | undefined {
  if (node.type === 'item' && hasItemHostRef(node)) return undefined
  const directParent = ownNode(nodes, node.parentId)
  if (
    node.type === 'item' &&
    node.asset?.attachTo &&
    (directParent?.type === 'item' || directParent?.type === 'procedural-item')
  ) {
    return undefined
  }
  let root: ItemNode | ProceduralItemNode = node
  const seen = new Set<string>([node.id])
  while (root.parentId) {
    const parentKey: string = root.parentId
    if (seen.has(parentKey)) return undefined
    seen.add(parentKey)
    const nextParent = ownNode(nodes, parentKey)
    if (nextParent?.type !== 'item' && nextParent?.type !== 'procedural-item') break
    if (!finiteNumbers(nextParent)) return undefined
    if (nextParent.type === 'procedural-item') {
      if (nextParent.wallId) return undefined
      const attach = nextParent.recipe?.mounting?.attachTo
      if (attach === 'wall-side') return undefined
      if (nextParent.recipe?.mounting && attach !== 'ceiling') return undefined
      if (attach === 'ceiling') {
        const grandParent = ownNode(nodes, nextParent.parentId)
        if (grandParent?.type !== 'ceiling' || !Array.isArray(nextParent.recipe?.parts)) {
          return undefined
        }
      }
    } else if (
      hasNonFloorItemAttachment(nextParent) &&
      // A level-parented attachTo root with no host reference keeps a known level-relative
      // height; intermediate or host-referenced mounts stay unresolved.
      !(ownNode(nodes, nextParent.parentId)?.type === 'level' && !hasItemHostRef(nextParent))
    ) {
      return undefined
    }
    root = nextParent
  }
  return root
}

function isPlanarFrame(pose: Frame): boolean {
  const up = pose.axes[1]
  return Math.abs(up[0]) <= 1e-5 && Math.abs(up[1] - 1) <= 1e-5 && Math.abs(up[2]) <= 1e-5
}

function transformScriptManifestPoint(
  node: ItemNode,
  assetScale: [number, number, number],
  pose: Frame,
  point: [number, number, number],
): [number, number, number] {
  // Match the model groups: corrective asset pose is inside the node-scale group.
  const rotated = rotateVector(
    point.map((value, axis) => value * assetScale[axis]!) as [number, number, number],
    node.asset.rotation,
  )
  return transformPoint(
    pose,
    rotated.map((value, axis) => (value + node.asset.offset[axis]!) * node.scale[axis]!) as [
      number,
      number,
      number,
    ],
  )
}

function scriptItemLevelFrame(
  node: AnyNode | undefined,
  nodes: Record<string, AnyNode>,
  frameCache?: Map<string, Frame>,
):
  | {
      node: ItemNode
      levelId: string
      pose: Frame
      bounds: { min: [number, number, number]; max: [number, number, number] }
      assetScale: [number, number, number]
    }
  | undefined {
  if (node?.type !== 'item' || hasItemHostRef(node)) return
  const bounds = node.source?.manifest?.bounds
  const assetScale = node.asset.scale ?? [1, 1, 1]
  if (
    !bounds ||
    node.source?.manifest?.animations?.length ||
    !finiteVec3(bounds.min) ||
    !finiteVec3(bounds.max) ||
    bounds.min.some((min, axis) => min > bounds.max[axis]!) ||
    !finiteVec3(node.position) ||
    !finiteVec3(node.rotation) ||
    !finiteVec3(node.scale) ||
    node.scale.some((scale) => scale <= 0) ||
    !finiteVec3(node.asset.offset) ||
    !finiteVec3(node.asset.rotation) ||
    !finiteVec3(assetScale) ||
    assetScale.some((scale) => scale <= 0) ||
    !finiteVec3(node.asset.dimensions) ||
    node.asset.dimensions.some((size) => size <= 0)
  )
    return
  const parent = ownNode(nodes, node.parentId)
  if (parent?.type === 'level' || (parent?.type === 'ceiling' && parent.parentId)) {
    const level = parent.type === 'level' ? parent : ownNode(nodes, parent.parentId)
    if (level?.type !== 'level' || !finiteNumbers(level) || !finiteNumbers(parent)) return
    try {
      const hostY =
        parent.type === 'ceiling'
          ? resolveCeilingHeight(parent, nodes) - CEILING_DRAW_OFFSET
          : itemFloorLift(node, nodes)
      if (!Number.isFinite(hostY)) return
      const pose = frame(
        [node.position[0], hostY + node.position[1], node.position[2]],
        node.rotation,
      )
      return { node, levelId: level.id, pose, bounds, assetScale }
    } catch {
      // Malformed or unsupported support geometry is not evidence of separation.
      return
    }
  }
  if (parent?.type !== 'item' && parent?.type !== 'procedural-item') return
  const root = resolveValidHostChainRoot(node, nodes)
  if (!root) return
  const resolvedRoot = resolveHostChainBaseElevation(root, nodes)
  if (!resolvedRoot) return
  try {
    const localFrame = nodeLevelFrame(node.id, nodes, new Set(), {
      planOnly: true,
      cache: frameCache,
    })
    if (!finiteVec3(localFrame.position) || !localFrame.axes.every(finiteVec3)) return
    const pose: Frame = {
      position: [
        localFrame.position[0],
        localFrame.position[1] + resolvedRoot.baseY,
        localFrame.position[2],
      ],
      axes: localFrame.axes,
    }
    if (!finiteVec3(pose.position)) return
    return { node, levelId: resolvedRoot.levelId, pose, bounds, assetScale }
  } catch {
    // Malformed or unsupported host-chain geometry is not evidence of separation.
    return
  }
}

/**
 * Only script manifests supply raw bounds for the renderer's corrective asset pose.
 * Catalog dimensions describe a plan box, not proof of the raw model's Y origin.
 */
export function scriptItemBoundsInLevel(
  node: AnyNode | undefined,
  nodes: Record<string, AnyNode>,
): { levelId: string; bounds: Bounds; corners: [number, number, number][] } | undefined {
  const resolved = scriptItemLevelFrame(node, nodes)
  if (!resolved) return
  const corners = boxCorners(resolved.bounds.min, resolved.bounds.max).map((point) =>
    transformScriptManifestPoint(resolved.node, resolved.assetScale, resolved.pose, point),
  )
  if (corners.every(finiteVec3)) {
    return { levelId: resolved.levelId, bounds: boundsOf(corners), corners }
  }
}

/**
 * Where a script item's own model space stands in its level: maps a point of its manifest (its
 * bounds, parts, surfaces) to the level's frame, through the corrective asset pose and the item's
 * node pose the renderer applies. Undefined where the bounds cannot be resolved.
 */
export function scriptItemToLevel(
  node: ItemNode,
  nodes: Record<string, AnyNode>,
): ((point: [number, number, number]) => [number, number, number]) | undefined {
  const resolved = scriptItemLevelFrame(node, nodes)
  if (!resolved) return
  const corners = boxCorners(resolved.bounds.min, resolved.bounds.max).map((point) =>
    transformScriptManifestPoint(resolved.node, resolved.assetScale, resolved.pose, point),
  )
  if (!corners.every(finiteVec3)) return
  return (point) =>
    transformScriptManifestPoint(resolved.node, resolved.assetScale, resolved.pose, point)
}

function itemVerticalInterval(
  node: AnyNode | undefined,
  nodes: Record<string, AnyNode>,
  frameCache?: Map<string, Frame>,
): ItemVerticalInterval | undefined {
  // Keep the existing plan-layout evidence limited to yaw-only model poses.
  if (
    node?.type !== 'item' ||
    !planarRotation(node.rotation) ||
    !planarRotation(node.asset.rotation)
  )
    return
  const resolved = scriptItemLevelFrame(node, nodes, frameCache)
  if (!resolved || !isPlanarFrame(resolved.pose)) return
  const corners = boxCorners(resolved.bounds.min, resolved.bounds.max).map((point) =>
    transformScriptManifestPoint(resolved.node, resolved.assetScale, resolved.pose, point),
  )
  if (!corners.every(finiteVec3)) return
  const bounds = boundsOf(corners)
  return {
    levelId: resolved.levelId,
    min: bounds.min[1],
    max: bounds.max[1],
  }
}

function resolveItemSolidsInLevel(
  node: ItemNode,
  nodes: Record<string, AnyNode>,
  frameCache?: Map<string, Frame>,
): ItemSolid[] | null {
  const manifest = node.source?.manifest
  if (
    !manifest ||
    manifest.animations?.length ||
    !planarRotation(node.rotation) ||
    !planarRotation(node.asset.rotation)
  )
    return null
  const resolved = scriptItemLevelFrame(node, nodes, frameCache)
  if (!resolved || !isPlanarFrame(resolved.pose)) return null
  const corners = boxCorners(resolved.bounds.min, resolved.bounds.max).map((point) =>
    transformScriptManifestPoint(resolved.node, resolved.assetScale, resolved.pose, point),
  )
  if (!corners.every(finiteVec3)) return null
  const toLevel = (point: [number, number, number]) =>
    transformScriptManifestPoint(resolved.node, resolved.assetScale, resolved.pose, point)
  try {
    const solids = manifestSolids(manifest, toLevel)
    return solids?.every((solid) => Number.isFinite(solid.y0) && Number.isFinite(solid.y1))
      ? solids
      : null
  } catch {
    // A malformed outline is not evidence of separation: the box reads instead.
    return null
  }
}

/**
 * An item's real shape in its level's frame (see `item-solids`), or null where there is none to read:
 * a script with no faces, a catalogue model, a tilted or animated one. A thing hosted by another item
 * stands at its host chain's pose, on the floor construction under the item at the chain's root.
 */
export function itemSolidsInLevel(
  node: ItemNode,
  nodes: Record<string, AnyNode>,
): ItemSolid[] | null {
  return resolveItemSolidsInLevel(node, nodes)
}

/**
 * Doors blocked by furniture. An item is its box, as tall as its heights say (a pendant over the door
 * is above its leaf); wall panelling alone is its real strips (see `findItemItemCollisions`).
 */
export function findBlockedDoors(
  args: Parameters<typeof findBlockedDoorsByBox>[0],
): BlockedDoorIssue[] {
  const list = [...args.nodes]
  const nodes = recordFromNodes(list)
  const linkedList = list.map((node) => ownNode(nodes, node.id) ?? node)
  const byId = new Map(linkedList.map((node) => [node.id, node]))
  const evalCache = new Map<string, Evaluation | null>()
  const frameCache = new Map<string, Frame>()
  const sweptCache = new Map<string, SweptProceduralBounds | null>()
  const finite = list.every(
    (node) => node.type === 'item' || node.type === 'procedural-item' || finiteNumbers(node),
  )
  return findBlockedDoorsByBox({
    ...args,
    nodes: linkedList,
    aabbOf:
      args.aabbOf ??
      ((node) => {
        if (node.type === 'procedural-item') {
          if (!planarRotation(node.rotation)) return null
          const evaluated = cachedEvaluateProcedural(node, evalCache)
          if (!evaluated) return null
          return proceduralPlanAabbInLevel(node, byId, {
            nodes,
            frameCache,
            evaluated,
          })
        }
        return itemPlanAabbInLevel(node, byId, { nodes, frameCache })
      }),
    solidsOf:
      args.solidsOf ??
      ((node) =>
        finite && node.type === 'item' && isWallDressing(node)
          ? itemSolidsInLevel(node, nodes)
          : null),
    heightsOf:
      args.heightsOf ??
      ((node) =>
        (node.type === 'procedural-item'
          ? proceduralHeightsInLevel(node, nodes, byId, finite, evalCache, frameCache, sweptCache)
          : itemHeightsInLevel(node, nodes, byId, finite)) ?? null),
  })
}

/** Plan overlap, in square metres, from which two real shapes are overlapping: a touching edge or a boolean's sliver is not. */
export const MIN_OVERLAP_AREA = 0.001

/**
 * An item's bottom and top in the level's frame, as the renderer stands it: the model's own bounds
 * through the floor construction under it (measured) or, where it has none, its pose and its height
 * above its host, lifted by the floor construction under the item at the root of its host chain. A
 * thing hosted by a ceiling or a wall, or one whose heights are unknown, has none.
 */
function resolveItemHeightsInLevel(
  node: ItemNode,
  nodes: Record<string, AnyNode>,
  byId: Map<string, AnyNode>,
  finiteContext = true,
  frameCache?: Map<string, Frame>,
): ItemVerticalInterval | undefined {
  if (node.source) {
    return finiteContext ? itemVerticalInterval(node, nodes, frameCache) : undefined
  }
  const range = itemLevelHeightRange(node, byId, { nodes, frameCache })
  const levelId = resolveNodeLevelId(node.id, byId)
  if (!(range && levelId && finiteContext)) return undefined
  const root = resolveValidHostChainRoot(node, nodes)
  if (!root) return undefined
  const resolvedRoot = resolveHostChainBaseElevation(root, nodes)
  if (!resolvedRoot || resolvedRoot.levelId !== levelId) return undefined
  return { levelId, min: range.min + resolvedRoot.baseY, max: range.max + resolvedRoot.baseY }
}

export function itemHeightsInLevel(
  node: ItemNode,
  nodes: Record<string, AnyNode>,
  byId: Map<string, AnyNode>,
  finiteContext = true,
): ItemVerticalInterval | undefined {
  return resolveItemHeightsInLevel(node, nodes, byId, finiteContext)
}

type SweptProceduralBounds = {
  min: [number, number, number]
  max: [number, number, number]
}

function sweptProceduralBounds(evaluated: Evaluation): SweptProceduralBounds | null {
  return sweptEvaluationBoundsAtYaw(evaluated, 0)
}

function cachedSweptProceduralBounds(
  id: string,
  evaluated: Evaluation,
  sweptCache?: Map<string, SweptProceduralBounds | null>,
): SweptProceduralBounds | null {
  if (sweptCache?.has(id)) return sweptCache.get(id) ?? null
  const computed = sweptProceduralBounds(evaluated)
  sweptCache?.set(id, computed)
  return computed
}

function proceduralOriginYInLevel(
  node: ProceduralItemNode,
  evaluated: Evaluation,
  nodes: Record<string, AnyNode>,
  byId: Map<string, AnyNode>,
  finiteContext: boolean,
  frameCache?: Map<string, Frame>,
): { levelId: string; originY: number } | undefined {
  if (
    !finiteContext ||
    node.wallId ||
    !Array.isArray(node.recipe?.parts) ||
    !finiteVec3(node.position) ||
    !planarRotation(node.rotation)
  ) {
    return undefined
  }
  const parent = ownNode(nodes, node.parentId)
  if (node.recipe.mounting?.attachTo === 'ceiling') {
    if (parent?.type !== 'ceiling' || !parent.parentId) return undefined
    const level = ownNode(nodes, parent.parentId)
    if (level?.type !== 'level' || !finiteNumbers(level) || !finiteNumbers(parent)) return undefined
    const reference = evaluated.surfaces.find((s) => s.id === node.recipe.mounting?.reference)
    if (!reference) return undefined
    try {
      const hostY = resolveCeilingHeight(parent, nodes) - CEILING_DRAW_OFFSET
      const offset = rotateVector(reference.position, node.rotation)
      const originY = hostY + node.position[1] - offset[1]
      return Number.isFinite(originY) ? { levelId: level.id, originY } : undefined
    } catch {
      return undefined
    }
  }
  if (node.recipe.mounting) return undefined
  const pose = proceduralItemLevelPose(node, byId, { nodes, frameCache })
  if (!pose) return undefined
  const root = resolveValidHostChainRoot(node, nodes)
  if (!root) return undefined
  const levelId = resolveNodeLevelId(node.id, byId)
  if (!levelId) return undefined
  const resolvedRoot = resolveHostChainBaseElevation(root, nodes)
  if (!resolvedRoot || resolvedRoot.levelId !== levelId) return undefined
  const originY = resolvedRoot.baseY + pose.position[1]
  return Number.isFinite(originY) ? { levelId, originY } : undefined
}

function proceduralHeightsInLevel(
  node: ProceduralItemNode,
  nodes: Record<string, AnyNode>,
  byId: Map<string, AnyNode>,
  finiteContext = true,
  evalCache?: Map<string, Evaluation | null>,
  frameCache?: Map<string, Frame>,
  sweptCache?: Map<string, SweptProceduralBounds | null>,
): ItemVerticalInterval | undefined {
  if (
    !finiteContext ||
    node.wallId ||
    !Array.isArray(node.recipe?.parts) ||
    !finiteVec3(node.position) ||
    !planarRotation(node.rotation)
  ) {
    return undefined
  }
  const evaluated = evalCache
    ? cachedEvaluateProcedural(node, evalCache)
    : (() => {
        try {
          return evaluateRecipe(node.recipe, node.parameters)
        } catch {
          return null
        }
      })()
  if (!evaluated) return undefined
  const extent = cachedSweptProceduralBounds(node.id, evaluated, sweptCache)
  if (!extent) return undefined
  const resolvedOrigin = proceduralOriginYInLevel(
    node,
    evaluated,
    nodes,
    byId,
    finiteContext,
    frameCache,
  )
  if (!resolvedOrigin) return undefined
  const min = resolvedOrigin.originY + extent.min[1]
  const max = resolvedOrigin.originY + extent.max[1]
  return Number.isFinite(min) && Number.isFinite(max)
    ? { levelId: resolvedOrigin.levelId, min, max }
    : undefined
}

/** How far an item may sink into what it stands on and still be resting on it, in metres. */
export const STACK_TOLERANCE = 0.02

function convexHull2D(points: readonly Vec2[]): [number, number][] {
  if (points.length <= 1) return points.map(([x, z]) => [x, z])
  const sorted = [...points].sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]))
  const unique = sorted.filter(
    (pt, idx) => idx === 0 || pt[0] !== sorted[idx - 1]![0] || pt[1] !== sorted[idx - 1]![1],
  )
  if (unique.length <= 2) return unique.map(([x, z]) => [x, z])
  const cross = (o: Vec2, a: Vec2, b: Vec2) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lower: Vec2[] = []
  for (const pt of unique) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2]!, lower[lower.length - 1]!, pt) <= 0
    ) {
      lower.pop()
    }
    lower.push(pt)
  }
  const upper: Vec2[] = []
  for (let i = unique.length - 1; i >= 0; i--) {
    const pt = unique[i]!
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2]!, upper[upper.length - 1]!, pt) <= 0
    ) {
      upper.pop()
    }
    upper.push(pt)
  }
  lower.pop()
  upper.pop()
  return [...lower, ...upper].map(([x, z]) => [x, z])
}

function namedAttachmentSupportContext(
  host: ProceduralItemNode,
  surfaceId: string,
  nodes: Record<string, AnyNode>,
  byId: Map<string, AnyNode>,
  finiteContext: boolean,
  evalCache: Map<string, Evaluation | null>,
  frameCache: Map<string, Frame>,
  sweptCache: Map<string, SweptProceduralBounds | null>,
): { surfaceY: number; hostOriginY: number; evaluated: Evaluation } | undefined {
  if (!finiteContext) return undefined
  const evaluated = cachedEvaluateProcedural(host, evalCache)
  if (!evaluated) return undefined
  const rawSurface = host.recipe?.surfaces?.find((entry) => entry.id === surfaceId)
  if (rawSurface?.part && partMoves(host.recipe, rawSurface.part)) return undefined
  const surface = evaluated.surfaces.find((entry) => entry.id === surfaceId)
  if (!surface || !finiteVec3(surface.position)) return undefined
  if (
    Math.abs(surface.rotation[0]) > PLANAR_ROTATION_EPSILON ||
    Math.abs(surface.rotation[2]) > PLANAR_ROTATION_EPSILON
  ) {
    return undefined
  }
  const extent = cachedSweptProceduralBounds(host.id, evaluated, sweptCache)
  if (!extent) return undefined
  const resolvedOrigin = proceduralOriginYInLevel(
    host,
    evaluated,
    nodes,
    byId,
    finiteContext,
    frameCache,
  )
  if (!resolvedOrigin) return undefined
  const hostOriginY = resolvedOrigin.originY
  const surfaceY = hostOriginY + surface.position[1]
  if (!(Number.isFinite(hostOriginY) && Number.isFinite(surfaceY))) return undefined
  return { surfaceY, hostOriginY, evaluated }
}

type CachedHostShapeEntry = {
  localMinY: number
  localMaxY: number
  outer: [number, number][]
}

function clipHostPlanHalfPlane(poly: readonly Vec2[], nx: number, nz: number, c: number): Vec2[] {
  if (poly.length === 0) return []
  const out: Vec2[] = []
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!
    const b = poly[(i + 1) % poly.length]!
    const da = nx * a[0] + nz * a[1] - c
    const db = nx * b[0] + nz * b[1] - c
    if (da >= 0 && db >= 0) {
      out.push(b)
    } else if (da >= 0 && db < 0) {
      const denom = da - db
      const t = denom > 0 ? Math.min(1, Math.max(0, da / denom)) : 0
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])])
    } else if (da < 0 && db >= 0) {
      const denom = db - da
      const t = denom > 0 ? Math.min(1, Math.max(0, -da / denom)) : 0
      out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])])
      out.push(b)
    }
  }
  return out
}

function resolveCachedHostShapeEntries(
  hostId: string,
  pose: { position: [number, number, number]; yawDeg: number },
  evaluated: Evaluation,
  cache: Map<string, readonly CachedHostShapeEntry[] | null>,
): readonly CachedHostShapeEntry[] | null {
  const [px, , pz] = pose.position
  const yaw = pose.yawDeg
  const cacheKey = `${hostId}:${px}:${pz}:${yaw}`
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null
  const cos = Math.cos(yaw)
  const sin = Math.sin(yaw)
  const place = (lx: number, lz: number): Vec2 => [
    px + lx * cos + lz * sin,
    pz - lx * sin + lz * cos,
  ]
  const intermediateStripAngles = Array.from({ length: 7 }, (_, idx) => ((idx + 1) * Math.PI) / 16)
  const clipLocalPolyWithBoundsAtPsi = (poly: Vec2[], psi: number, bPsi: Bounds): Vec2[] => {
    const scale = Math.max(
      1,
      Math.abs(bPsi.min[0]),
      Math.abs(bPsi.max[0]),
      Math.abs(bPsi.min[2]),
      Math.abs(bPsi.max[2]),
    )
    const eps = 1e-12 * scale
    const c = Math.cos(psi)
    const s = Math.sin(psi)
    let next = clipHostPlanHalfPlane(poly, c, s, bPsi.min[0] - eps)
    next = clipHostPlanHalfPlane(next, -c, -s, -(bPsi.max[0] + eps))
    next = clipHostPlanHalfPlane(next, -s, c, bPsi.min[2] - eps)
    return clipHostPlanHalfPlane(next, s, -c, -(bPsi.max[2] + eps))
  }

  const entries: CachedHostShapeEntry[] = []
  for (const shape of evaluated.shapes) {
    if (shape.motionGroup) {
      if (!evaluated.motions.some((m) => m.id === shape.motionGroup)) {
        cache.set(cacheKey, null)
        return null
      }
      const sweptBoundsAtPsi = (psi: number): Bounds | null => {
        const restB = shapeBoundsAtYaw(shape, psi)
        if (
          !finiteVec3(restB.min) ||
          !finiteVec3(restB.max) ||
          restB.min.some((lo, axis) => lo > restB.max[axis]!)
        ) {
          return null
        }
        let swept: ReturnType<typeof jointReach>
        try {
          swept = jointReach(evaluated.motions, [shape], shapeBounds, {
            yaw: psi,
            shapePoints: shapeReachPoints,
          })
        } catch {
          return null
        }
        if (swept.length === 0) return null
        const pts: [number, number, number][] = [restB.min, restB.max]
        for (const entry of swept) {
          if (
            !finiteVec3(entry.bounds.min) ||
            !finiteVec3(entry.bounds.max) ||
            entry.bounds.min.some((lo, axis) => lo > entry.bounds.max[axis]!)
          ) {
            return null
          }
          pts.push(entry.bounds.min, entry.bounds.max)
        }
        return boundsOf(pts)
      }
      const bYaw = sweptBoundsAtPsi(yaw)
      const b0 = yaw === 0 ? bYaw : sweptBoundsAtPsi(0)
      if (!bYaw || !b0) {
        cache.set(cacheKey, null)
        return null
      }
      const minX = px + bYaw.min[0]
      const maxX = px + bYaw.max[0]
      const minZ = pz + bYaw.min[2]
      const maxZ = pz + bYaw.max[2]
      const worldBox: Vec2[] = [
        [minX, minZ],
        [maxX, minZ],
        [maxX, maxZ],
        [minX, maxZ],
      ]
      let localPoly: Vec2[] = [
        [b0.min[0], b0.min[2]],
        [b0.max[0], b0.min[2]],
        [b0.max[0], b0.max[2]],
        [b0.min[0], b0.max[2]],
      ]
      if (yaw !== 0) {
        localPoly = clipLocalPolyWithBoundsAtPsi(localPoly, yaw, bYaw)
      }
      for (const psi of intermediateStripAngles) {
        const bPsi = sweptBoundsAtPsi(psi)
        if (!bPsi) {
          cache.set(cacheKey, null)
          return null
        }
        localPoly = clipLocalPolyWithBoundsAtPsi(localPoly, psi, bPsi)
      }
      const placed = localPoly.map(([lx, lz]) => place(lx, lz))
      const clipped = clipPolygonToAabb(placed, minX, maxX, minZ, maxZ)
      const outer = convexHull2D(clipped.length >= 3 ? clipped : worldBox)
      if (outer.length >= 3) {
        entries.push({
          localMinY: bYaw.min[1],
          localMaxY: bYaw.max[1],
          outer,
        })
      }
      continue
    }

    const bYaw = shapeBoundsAtYaw(shape, yaw)
    if (
      !finiteVec3(bYaw.min) ||
      !finiteVec3(bYaw.max) ||
      bYaw.min.some((lo, axis) => lo > bYaw.max[axis]!)
    ) {
      cache.set(cacheKey, null)
      return null
    }
    const pts = shapeReachPoints(shape)
    if (!pts.every(finiteVec3)) {
      cache.set(cacheKey, null)
      return null
    }
    let outer: [number, number][]
    if (shape.primitive === 'ellipsoid') {
      const minX = px + bYaw.min[0]
      const maxX = px + bYaw.max[0]
      const minZ = pz + bYaw.min[2]
      const maxZ = pz + bYaw.max[2]
      const worldBox: Vec2[] = [
        [minX, minZ],
        [maxX, minZ],
        [maxX, maxZ],
        [minX, maxZ],
      ]
      const b0 = yaw === 0 ? bYaw : shapeBoundsAtYaw(shape, 0)
      if (!finiteVec3(b0.min) || !finiteVec3(b0.max)) {
        cache.set(cacheKey, null)
        return null
      }
      let localPoly: Vec2[] = convexHull2D(pts.map((pt) => [pt[0], pt[2]] as Vec2))
      if (localPoly.length < 3) {
        localPoly = [
          [b0.min[0], b0.min[2]],
          [b0.max[0], b0.min[2]],
          [b0.max[0], b0.max[2]],
          [b0.min[0], b0.max[2]],
        ]
      }
      localPoly = clipLocalPolyWithBoundsAtPsi(localPoly, 0, b0)
      if (yaw !== 0) {
        localPoly = clipLocalPolyWithBoundsAtPsi(localPoly, yaw, bYaw)
      }
      for (const psi of intermediateStripAngles) {
        const bPsi = shapeBoundsAtYaw(shape, psi)
        if (!finiteVec3(bPsi.min) || !finiteVec3(bPsi.max)) {
          cache.set(cacheKey, null)
          return null
        }
        localPoly = clipLocalPolyWithBoundsAtPsi(localPoly, psi, bPsi)
      }
      const placed = localPoly.map(([lx, lz]) => place(lx, lz))
      const clipped = clipPolygonToAabb(placed, minX, maxX, minZ, maxZ)
      outer = convexHull2D(clipped.length >= 3 ? clipped : worldBox)
    } else {
      outer = convexHull2D(pts.map((pt) => place(pt[0], pt[2])))
    }
    if (outer.length >= 3) {
      entries.push({
        localMinY: bYaw.min[1],
        localMaxY: bYaw.max[1],
        outer,
      })
    }
  }
  cache.set(cacheKey, entries)
  return entries
}

/**
 * Host shapes extending above a named attachment surface that vertically overlap the attached
 * child (for example, the shelf board above a bookcase bay, or side/back panels).
 * Returns `null` when the host pose or shape geometry cannot be resolved conservatively.
 */
function hostPartsAboveSurfaceSolids(
  host: ProceduralItemNode,
  supportY: number,
  hostOriginY: number,
  childY: ItemVerticalInterval,
  evaluated: Evaluation,
  byId: Map<string, AnyNode>,
  nodes: Record<string, AnyNode>,
  frameCache: Map<string, Frame>,
  hostShapeCache: Map<string, readonly CachedHostShapeEntry[] | null>,
): ItemSolid[] | null {
  const pose = proceduralItemLevelPose(host, byId, { nodes, frameCache })
  if (!pose) return null
  const entries = resolveCachedHostShapeEntries(host.id, pose, evaluated, hostShapeCache)
  if (!entries) return null
  const above: ItemSolid[] = []
  for (const entry of entries) {
    const y0 = hostOriginY + entry.localMinY
    const y1 = hostOriginY + entry.localMaxY
    // Waive the supporting surface and anything at or below it (1 mm surface tolerance).
    if (y1 <= supportY + 1e-3) continue
    // Skip shapes strictly above or strictly below the attached child (1 mm touch tolerance).
    if (childY.max <= y0 + 1e-3 || childY.min >= y1 - 1e-3) continue
    above.push({
      polygons: [{ outer: entry.outer, holes: [] }],
      y0,
      y1,
    })
  }
  return above
}

type VolumeBox = {
  aabb: PlanAabb
  y: ItemVerticalInterval | undefined
}

export function findItemItemCollisions(args: {
  nodes: Iterable<AnyNode>
  levelId?: string
  gap?: number
}): ItemCollision[] {
  const gap = args.gap ?? DEFAULT_ITEM_GAP
  const list = [...args.nodes]
  const nodes = recordFromNodes(list)
  const evalCache = new Map<string, Evaluation | null>()
  const frameCache = new Map<string, Frame>()
  const sweptCache = new Map<string, SweptProceduralBounds | null>()
  const hostShapeCache = new Map<string, readonly CachedHostShapeEntry[] | null>()
  const footprints = collectOccupiedFootprints(list, {
    levelId: args.levelId,
    evalCache,
    frameCache,
    sweptCache,
    nodesRecord: nodes,
  })
  // Drawing fallbacks on invalid support heights cannot prove collision separation.
  const finiteContext = list.every(
    (node) => node.type === 'item' || node.type === 'procedural-item' || finiteNumbers(node),
  )
  const byId = new Map(list.map((node) => [node.id, ownNode(nodes, node.id) ?? node]))
  const heights = new Map<string, ItemVerticalInterval | undefined>()
  for (const { id } of footprints) {
    const target = ownNode(nodes, id)
    heights.set(
      id,
      target?.type === 'procedural-item'
        ? proceduralHeightsInLevel(
            target,
            nodes,
            byId,
            finiteContext,
            evalCache,
            frameCache,
            sweptCache,
          )
        : target?.type === 'item'
          ? resolveItemHeightsInLevel(target, nodes, byId, finiteContext, frameCache)
          : undefined,
    )
  }
  // A box is as tall as its heights say; a real shape is read for wall panelling only.
  const solids = new Map<string, readonly ItemSolid[] | null>()
  const solidsOf = (id: string): readonly ItemSolid[] | null => {
    if (!solids.has(id)) {
      const target = ownNode(nodes, id)
      solids.set(
        id,
        finiteContext && target?.type === 'item'
          ? resolveItemSolidsInLevel(target, nodes, frameCache)
          : null,
      )
    }
    return solids.get(id) ?? null
  }
  const boxSolids = new Map<string, readonly ItemSolid[] | null>()
  const boxSolid = (id: string): readonly ItemSolid[] | null => {
    if (boxSolids.has(id)) return boxSolids.get(id) ?? null
    const compute = (): readonly ItemSolid[] | null => {
      const node = ownNode(nodes, id)
      let corners: Vec2[] | null = null
      if (node?.type === 'procedural-item') {
        const evaluated = cachedEvaluateProcedural(node, evalCache) ?? undefined
        corners = proceduralPlanCornersInLevel(node, byId, { nodes, frameCache, evaluated })
      } else if (node?.type === 'item') {
        const pose = itemLevelPose(node, byId, { nodes, frameCache })
        if (!pose) return null
        corners = itemNodePlanCorners({
          ...node,
          position: pose.position,
          rotation: [node.rotation[0], pose.yawDeg, node.rotation[2]],
        })
      }
      if (!corners?.every((corner) => corner.every(Number.isFinite))) return null
      const hull = convexHull2D(corners)
      if (hull.length < 3) return null
      const interval = heights.get(id)
      return [
        {
          polygons: [{ outer: hull, holes: [] }],
          y0: interval?.min ?? Number.NEGATIVE_INFINITY,
          y1: interval?.max ?? Number.POSITIVE_INFINITY,
        },
      ]
    }
    const result = compute()
    boxSolids.set(id, result)
    return result
  }
  const sweptPlanAabbs = new Map<string, PlanAabb | null>()
  const sweptPlanAabb = (id: string): PlanAabb | null => {
    if (sweptPlanAabbs.has(id)) return sweptPlanAabbs.get(id) ?? null
    const compute = (): PlanAabb | null => {
      const node = ownNode(nodes, id)
      if (node?.type !== 'procedural-item') return null
      const evaluated = cachedEvaluateProcedural(node, evalCache)
      if (!evaluated) return null
      if (!cachedSweptProceduralBounds(node.id, evaluated, sweptCache)) return null
      return proceduralPlanAabbInLevel(node, byId, {
        nodes,
        frameCache,
        evaluated,
      })
    }
    const result = compute()
    sweptPlanAabbs.set(id, result)
    return result
  }
  const proceduralOriginCache = new Map<string, { levelId: string; originY: number } | null>()
  const resolvedProceduralOrigin = (
    node: ProceduralItemNode,
    evaluated: Evaluation,
  ): { levelId: string; originY: number } | null => {
    if (proceduralOriginCache.has(node.id)) return proceduralOriginCache.get(node.id) ?? null
    const resolved =
      proceduralOriginYInLevel(node, evaluated, nodes, byId, finiteContext, frameCache) ?? null
    proceduralOriginCache.set(node.id, resolved)
    return resolved
  }
  const proceduralPiecesCache = new Map<
    string,
    { boxes: readonly VolumeBox[]; solids: readonly ItemSolid[] } | null
  >()
  const proceduralPieces = (
    id: string,
  ): { boxes: readonly VolumeBox[]; solids: readonly ItemSolid[] } | null => {
    if (proceduralPiecesCache.has(id)) return proceduralPiecesCache.get(id) ?? null
    const compute = (): { boxes: readonly VolumeBox[]; solids: readonly ItemSolid[] } | null => {
      const node = ownNode(nodes, id)
      if (node?.type !== 'procedural-item') return null
      const evaluated = cachedEvaluateProcedural(node, evalCache)
      if (!evaluated) return null
      const hasMotion = evaluated.shapes.some((shape) => Boolean(shape.motionGroup))
      if (!hasMotion) return null
      if (!cachedSweptProceduralBounds(node.id, evaluated, sweptCache)) return null
      const pose = proceduralItemLevelPose(node, byId, { nodes, frameCache })
      if (!pose) return null
      const [px, , pz] = pose.position
      const yaw = pose.yawDeg
      const yawVec = (pt: [number, number, number]): [number, number, number] =>
        yaw === 0 ? pt : rotateVector(pt, [0, yaw, 0])

      const origin = resolvedProceduralOrigin(node, evaluated)
      const boxes: VolumeBox[] = []
      const pieceSolids: ItemSolid[] = []
      const pushPiece = (
        corners: readonly Vec2[],
        localMinY: number,
        localMaxY: number,
      ): boolean => {
        if (!corners.every((corner) => corner.every(Number.isFinite))) return false
        const hull = convexHull2D(corners)
        if (hull.length < 3) return false
        let minX = Number.POSITIVE_INFINITY
        let maxX = Number.NEGATIVE_INFINITY
        let minZ = Number.POSITIVE_INFINITY
        let maxZ = Number.NEGATIVE_INFINITY
        for (const [hx, hz] of hull) {
          if (hx < minX) minX = hx
          if (hx > maxX) maxX = hx
          if (hz < minZ) minZ = hz
          if (hz > maxZ) maxZ = hz
        }
        const aabb: PlanAabb = { minX, maxX, minZ, maxZ }
        const yMin = origin ? origin.originY + localMinY : Number.NaN
        const yMax = origin ? origin.originY + localMaxY : Number.NaN
        const y: ItemVerticalInterval | undefined =
          origin && Number.isFinite(yMin) && Number.isFinite(yMax)
            ? { levelId: origin.levelId, min: yMin, max: yMax }
            : undefined
        boxes.push({ aabb, y })
        pieceSolids.push({
          polygons: [{ outer: hull, holes: [] }],
          y0: y?.min ?? Number.NEGATIVE_INFINITY,
          y1: y?.max ?? Number.POSITIVE_INFINITY,
        })
        return true
      }

      const cos = Math.cos(yaw)
      const sin = Math.sin(yaw)
      const placeLocal = (lx: number, lz: number): Vec2 => [
        px + lx * cos + lz * sin,
        pz - lx * sin + lz * cos,
      ]
      const staticShapes = evaluated.shapes.filter((shape) => !shape.motionGroup)
      if (staticShapes.length > 0) {
        let sMinY = Number.POSITIVE_INFINITY
        let sMaxY = Number.NEGATIVE_INFINITY
        const staticCorners: Vec2[] = []
        for (const shape of staticShapes) {
          const b = shapeBoundsAtYaw(shape, yaw)
          if (!finiteVec3(b.min) || !finiteVec3(b.max)) return null
          sMinY = Math.min(sMinY, b.min[1])
          sMaxY = Math.max(sMaxY, b.max[1])
          if (shape.primitive === 'ellipsoid') {
            const minX = px + b.min[0]
            const maxX = px + b.max[0]
            const minZ = pz + b.min[2]
            const maxZ = pz + b.max[2]
            const worldBox: Vec2[] = [
              [minX, minZ],
              [maxX, minZ],
              [maxX, maxZ],
              [minX, maxZ],
            ]
            if (yaw === 0) {
              staticCorners.push(...worldBox)
            } else {
              const localB = shapeBoundsAtYaw(shape, 0)
              const oriented: Vec2[] = [
                placeLocal(localB.min[0], localB.min[2]),
                placeLocal(localB.max[0], localB.min[2]),
                placeLocal(localB.max[0], localB.max[2]),
                placeLocal(localB.min[0], localB.max[2]),
              ]
              const clipped = clipPolygonToAabb(oriented, minX, maxX, minZ, maxZ)
              staticCorners.push(...(clipped.length >= 3 ? clipped : worldBox))
            }
          } else {
            for (const pt of shapeReachPoints(shape)) {
              const rotated = yawVec(pt)
              staticCorners.push([px + rotated[0], pz + rotated[2]])
            }
          }
        }
        if (sMinY > sMaxY || !pushPiece(staticCorners, sMinY, sMaxY)) return null
      }

      const shapesByGroup = new Map<string, typeof evaluated.shapes>()
      for (const shape of evaluated.shapes) {
        if (!shape.motionGroup) continue
        const group = shapesByGroup.get(shape.motionGroup) ?? []
        group.push(shape)
        shapesByGroup.set(shape.motionGroup, group)
      }
      for (const groupShapes of shapesByGroup.values()) {
        const mMin: [number, number, number] = [
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
        ]
        const mMax: [number, number, number] = [
          Number.NEGATIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
        ]
        for (const shape of groupShapes) {
          const restB = shapeBoundsAtYaw(shape, yaw)
          if (!finiteVec3(restB.min) || !finiteVec3(restB.max)) return null
          for (let k = 0; k < 3; k++) {
            mMin[k] = Math.min(mMin[k]!, restB.min[k]!)
            mMax[k] = Math.max(mMax[k]!, restB.max[k]!)
          }
        }
        let sweptYaw: ReturnType<typeof jointReach>
        try {
          sweptYaw = jointReach(evaluated.motions, groupShapes, shapeBounds, {
            yaw,
            shapePoints: shapeReachPoints,
          })
        } catch {
          return null
        }
        if (sweptYaw.length === 0) return null
        for (const entry of sweptYaw) {
          if (!finiteVec3(entry.bounds.min) || !finiteVec3(entry.bounds.max)) return null
          for (let k = 0; k < 3; k++) {
            mMin[k] = Math.min(mMin[k]!, entry.bounds.min[k]!)
            mMax[k] = Math.max(mMax[k]!, entry.bounds.max[k]!)
          }
        }
        if (mMin.some((lo, axis) => lo > mMax[axis]!)) return null
        const minX = px + mMin[0]
        const maxX = px + mMax[0]
        const minZ = pz + mMin[2]
        const maxZ = pz + mMax[2]
        const worldBox: Vec2[] = [
          [minX, minZ],
          [maxX, minZ],
          [maxX, maxZ],
          [minX, maxZ],
        ]
        let movingCorners = worldBox
        if (yaw !== 0) {
          const lMin: [number, number, number] = [
            Number.POSITIVE_INFINITY,
            Number.POSITIVE_INFINITY,
            Number.POSITIVE_INFINITY,
          ]
          const lMax: [number, number, number] = [
            Number.NEGATIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
          ]
          for (const shape of groupShapes) {
            const restLocal = shapeBoundsAtYaw(shape, 0)
            if (!finiteVec3(restLocal.min) || !finiteVec3(restLocal.max)) return null
            for (let k = 0; k < 3; k++) {
              lMin[k] = Math.min(lMin[k]!, restLocal.min[k]!)
              lMax[k] = Math.max(lMax[k]!, restLocal.max[k]!)
            }
          }
          let sweptLocal: ReturnType<typeof jointReach>
          try {
            sweptLocal = jointReach(evaluated.motions, groupShapes, shapeBounds, {
              yaw: 0,
              shapePoints: shapeReachPoints,
            })
          } catch {
            return null
          }
          for (const entry of sweptLocal) {
            if (!finiteVec3(entry.bounds.min) || !finiteVec3(entry.bounds.max)) return null
            for (let k = 0; k < 3; k++) {
              lMin[k] = Math.min(lMin[k]!, entry.bounds.min[k]!)
              lMax[k] = Math.max(lMax[k]!, entry.bounds.max[k]!)
            }
          }
          if (lMin.every((lo, axis) => lo <= lMax[axis]!)) {
            const oriented: Vec2[] = [
              placeLocal(lMin[0], lMin[2]),
              placeLocal(lMax[0], lMin[2]),
              placeLocal(lMax[0], lMax[2]),
              placeLocal(lMin[0], lMax[2]),
            ]
            const clipped = clipPolygonToAabb(oriented, minX, maxX, minZ, maxZ)
            if (clipped.length >= 3) movingCorners = clipped
          }
        }
        if (!pushPiece(movingCorners, mMin[1], mMax[1])) return null
      }
      if (boxes.length === 0) return null
      return { boxes, solids: pieceSolids }
    }
    const result = compute()
    proceduralPiecesCache.set(id, result)
    return result
  }
  const sweptBoxSolids = new Map<string, readonly ItemSolid[] | null>()
  const sweptBoxSolid = (id: string, requireFiniteHeight = false): readonly ItemSolid[] | null => {
    if (requireFiniteHeight && !heights.get(id)) return null
    const pieces = proceduralPieces(id)
    if (pieces) {
      return pieces.solids
    }
    if (sweptBoxSolids.has(id)) return sweptBoxSolids.get(id) ?? null
    const compute = (): readonly ItemSolid[] | null => {
      const node = ownNode(nodes, id)
      if (node?.type === 'item') return boxSolid(id)
      if (node?.type !== 'procedural-item') return null
      const interval = heights.get(id)
      const evaluated = cachedEvaluateProcedural(node, evalCache)
      if (!evaluated) return null
      if (!cachedSweptProceduralBounds(node.id, evaluated, sweptCache)) return null
      const corners = proceduralPlanCornersInLevel(node, byId, {
        nodes,
        frameCache,
        evaluated,
      })
      if (!corners?.every((corner) => corner.every(Number.isFinite))) return null
      const hull = convexHull2D(corners)
      if (hull.length < 3) return null
      return [
        {
          polygons: [{ outer: hull, holes: [] }],
          y0: interval?.min ?? Number.NEGATIVE_INFINITY,
          y1: interval?.max ?? Number.POSITIVE_INFINITY,
        },
      ]
    }
    const result = compute()
    sweptBoxSolids.set(id, result)
    return result
  }
  const unprovenMotionCache = new Map<string, boolean>()
  const hasUnprovenProceduralMotion = (id: string): boolean => {
    const cached = unprovenMotionCache.get(id)
    if (cached !== undefined) return cached
    const node = ownNode(nodes, id)
    if (node?.type !== 'procedural-item') {
      unprovenMotionCache.set(id, false)
      return false
    }
    const evaluated = cachedEvaluateProcedural(node, evalCache)
    if (!evaluated) {
      unprovenMotionCache.set(id, false)
      return false
    }
    const hasMotion = evaluated.shapes.some((shape) => Boolean(shape.motionGroup))
    const result = hasMotion && proceduralPieces(id) === null
    unprovenMotionCache.set(id, result)
    return result
  }
  // Precompute named-attachment procedural ancestors once per footprint (O(n * depth)) rather than
  // walking parent chains inside the O(n^2) pair loop.
  const attachedAncestors = new Map<string, Map<string, string>>()
  for (const { id } of footprints) {
    const seen = new Set<string>()
    let hostSurfaces: Map<string, string> | undefined
    let current = ownNode(nodes, id)
    while (current?.parentId) {
      if (seen.has(current.id)) {
        hostSurfaces = undefined
        break
      }
      seen.add(current.id)
      const parent = ownNode(nodes, current.parentId)
      if (!parent || (parent.type !== 'item' && parent.type !== 'procedural-item')) {
        break
      }
      if (seen.has(parent.id)) {
        hostSurfaces = undefined
        break
      }
      if (
        parent.type === 'procedural-item' &&
        parent.attachments &&
        Object.hasOwn(parent.attachments, current.id)
      ) {
        const surfaceId = parent.attachments[current.id]
        if (typeof surfaceId === 'string') {
          hostSurfaces ??= new Map<string, string>()
          hostSurfaces.set(parent.id, surfaceId)
        }
      }
      current = parent
    }
    if (hostSurfaces && hostSurfaces.size > 0) {
      attachedAncestors.set(id, hostSurfaces)
    }
  }
  const isWallDressingNode = (id: string): boolean => {
    const target = ownNode(nodes, id)
    return target?.type === 'item' && isWallDressing(target)
  }
  const hasAttachedAncestors = attachedAncestors.size > 0
  const collisions: ItemCollision[] = []
  for (let i = 0; i < footprints.length; i++) {
    const a = footprints[i]!
    const ancestorsOfA = hasAttachedAncestors ? attachedAncestors.get(a.id) : undefined
    const aBroadAabb = sweptPlanAabb(a.id) ?? a.aabb
    for (let j = i + 1; j < footprints.length; j++) {
      const b = footprints[j]!
      if (a.levelId && b.levelId && a.levelId !== b.levelId) continue
      const ancestorsOfB = hasAttachedAncestors ? attachedAncestors.get(b.id) : undefined
      let attachedChildToHost: {
        host: ProceduralItemNode
        surfaceId: string
        childId: string
        childY: ItemVerticalInterval | undefined
      } | null = null
      if (ancestorsOfA !== undefined || ancestorsOfB !== undefined) {
        const nodeA = ownNode(nodes, a.id)
        const nodeB = ownNode(nodes, b.id)
        const surfaceOnA = nodeA?.type === 'procedural-item' ? ancestorsOfB?.get(a.id) : undefined
        const surfaceOnB =
          surfaceOnA === undefined && nodeB?.type === 'procedural-item'
            ? ancestorsOfA?.get(b.id)
            : undefined
        if (surfaceOnA !== undefined) {
          attachedChildToHost = {
            host: nodeA as ProceduralItemNode,
            surfaceId: surfaceOnA,
            childId: b.id,
            childY: heights.get(b.id),
          }
        } else if (surfaceOnB !== undefined) {
          attachedChildToHost = {
            host: nodeB as ProceduralItemNode,
            surfaceId: surfaceOnB,
            childId: a.id,
            childY: heights.get(a.id),
          }
        }
      }
      const bBroadAabb = sweptPlanAabb(b.id) ?? b.aabb
      if (!attachedChildToHost && !aabbsOverlap(aBroadAabb, bBroadAabb, gap)) continue
      const unprovenMotion = hasUnprovenProceduralMotion(a.id) || hasUnprovenProceduralMotion(b.id)
      const aY = heights.get(a.id)
      const bY = heights.get(b.id)
      let outcome: { violation: ItemCollision['violation']; reading: ItemPairReading } | undefined
      let reportAabbA = aBroadAabb
      let reportAabbB = bBroadAabb
      let unprovenAttachment = false
      if (attachedChildToHost) {
        const support = namedAttachmentSupportContext(
          attachedChildToHost.host,
          attachedChildToHost.surfaceId,
          nodes,
          byId,
          finiteContext,
          evalCache,
          frameCache,
          sweptCache,
        )
        if (support === undefined || attachedChildToHost.childY === undefined) {
          unprovenAttachment = true
        } else if (attachedChildToHost.childY.min >= support.surfaceY - STACK_TOLERANCE - 1e-9) {
          const aboveSolids = hostPartsAboveSurfaceSolids(
            attachedChildToHost.host,
            support.surfaceY,
            support.hostOriginY,
            attachedChildToHost.childY,
            support.evaluated,
            byId,
            nodes,
            frameCache,
            hostShapeCache,
          )
          if (aboveSolids === null) {
            unprovenAttachment = true
          } else {
            if (aboveSolids.length === 0 && !unprovenMotion) continue
            const childSolid = isWallDressingNode(attachedChildToHost.childId)
              ? (solidsOf(attachedChildToHost.childId) ??
                sweptBoxSolid(attachedChildToHost.childId, true))
              : sweptBoxSolid(attachedChildToHost.childId, true)
            if (!childSolid || unprovenMotion) {
              unprovenAttachment = true
            } else {
              const relation = relateSolids(aboveSolids, childSolid, {
                stack: 0,
                minArea: MIN_OVERLAP_AREA,
              })
              if (relation.overlapArea <= 0) continue
              outcome = {
                violation: 'overlap',
                reading: { overlapAreaM2: roundMm(relation.overlapArea) },
              }
            }
          }
        } else {
          unprovenAttachment = true
        }
      }
      if (!outcome) {
        if (!aabbsOverlap(aBroadAabb, bBroadAabb, gap)) continue
        if (isWallDressingNode(a.id) || isWallDressingNode(b.id)) {
          // Wall panelling is thin strips along the walls, and its box is the room's: it is read by its
          // strips, a piece beside it by its footprint. Nothing else is: a script's horizontal faces leave
          // out its rails, backs and foliage, so the box stays the shape of the rest.
          const left =
            solidsOf(a.id) ??
            (unprovenMotion ? boxSolid(a.id) : (sweptBoxSolid(a.id) ?? boxSolid(a.id)))
          const right =
            solidsOf(b.id) ??
            (unprovenMotion ? boxSolid(b.id) : (sweptBoxSolid(b.id) ?? boxSolid(b.id)))
          if (!(left && right)) continue
          const relation = relateSolids(left, right, {
            stack: unprovenAttachment || unprovenMotion ? 0 : STACK_TOLERANCE,
            minArea: MIN_OVERLAP_AREA,
          })
          if (relation.overlapArea > 0) {
            outcome = {
              violation: 'overlap',
              reading: { overlapAreaM2: roundMm(relation.overlapArea) },
            }
          } else if (relation.gap < gap) {
            outcome = {
              violation: 'clearance',
              reading: { gapM: roundMm(relation.gap) },
            }
          } else continue
        } else {
          // Two boxes (or piecewise rest + moving-part boxes for animated procedural designs).
          // One standing on the other (a lamp on a table, a vase on a console) is stacked,
          // whether it is the other's child or a sibling in the scene: its bottom is at or above the
          // other's top, to within what a model sinks into it. Unknown heights waive nothing.
          const aPieces = !unprovenMotion ? proceduralPieces(a.id) : null
          const bPieces = !unprovenMotion ? proceduralPieces(b.id) : null
          const aBoxes: readonly VolumeBox[] = aPieces
            ? aPieces.boxes
            : [{ aabb: aBroadAabb, y: unprovenMotion ? undefined : aY }]
          const bBoxes: readonly VolumeBox[] = bPieces
            ? bPieces.boxes
            : [{ aabb: bBroadAabb, y: unprovenMotion ? undefined : bY }]
          let bestDepth = Number.NEGATIVE_INFINITY
          let bestPair: [VolumeBox, VolumeBox] | null = null
          for (const va of aBoxes) {
            for (const vb of bBoxes) {
              if (!aabbsOverlap(va.aabb, vb.aabb, gap)) continue
              if (
                !unprovenAttachment &&
                !unprovenMotion &&
                va.y &&
                vb.y &&
                va.y.levelId === vb.y.levelId &&
                (va.y.min >= vb.y.max - STACK_TOLERANCE - 1e-9 ||
                  vb.y.min >= va.y.max - STACK_TOLERANCE - 1e-9)
              ) {
                continue
              }
              const shared = axisOverlap(va.aabb, vb.aabb)
              const depth = Math.min(shared.x, shared.z)
              if (depth > bestDepth) {
                bestDepth = depth
                bestPair = [va, vb]
              }
            }
          }
          if (!bestPair) continue
          reportAabbA = bestPair[0].aabb
          reportAabbB = bestPair[1].aabb
          const violation = aabbsOverlap(reportAabbA, reportAabbB, 0) ? 'overlap' : 'clearance'
          outcome = { violation, reading: boxReading(reportAabbA, reportAabbB, gap) }
        }
      }
      collisions.push({
        aId: a.id,
        bId: b.id,
        aName: a.name,
        bName: b.name,
        levelId: a.levelId ?? b.levelId,
        kind: 'item-aabb',
        violation: outcome.violation,
        minimumClearanceMeters: gap,
        footprints: [roundBox(reportAabbA), roundBox(reportAabbB)],
        reading: outcome.reading,
        message: collisionMessage(outcome.violation, gap, [a, b], outcome.reading),
      })
    }
  }
  return collisions
}

export type PlacementCandidate = {
  x: number
  z: number
  rotationDeg: number
}

export type PlacementRejectReason =
  | 'outside_bounds'
  | 'blocks_door_clearance'
  | 'overlaps_item'
  | 'off_wall'
  | 'ok'

export function classifyPlacement(args: {
  aabb: PlanAabb
  doorKeepouts: PlanAabb[]
  occupied: PlanAabb[]
  roomBounds?: { minX: number; maxX: number; minZ: number; maxZ: number }
  padding?: number
  itemGap?: number
  doorGap?: number
}): PlacementRejectReason {
  const padding = args.padding ?? 0.05
  const itemGap = args.itemGap ?? DEFAULT_ITEM_GAP
  const doorGap = args.doorGap ?? 0.02
  if (args.roomBounds) {
    const b = args.roomBounds
    if (
      args.aabb.minX < b.minX + padding ||
      args.aabb.maxX > b.maxX - padding ||
      args.aabb.minZ < b.minZ + padding ||
      args.aabb.maxZ > b.maxZ - padding
    ) {
      return 'outside_bounds'
    }
  }
  if (args.doorKeepouts.some((k) => aabbsOverlap(args.aabb, k, doorGap))) {
    return 'blocks_door_clearance'
  }
  if (args.occupied.some((o) => aabbsOverlap(args.aabb, o, itemGap))) {
    return 'overlaps_item'
  }
  return 'ok'
}

/** How far a placement may step a piece off its spot, into the room, to clear doors and other pieces. */
export const PLACEMENT_INSETS_M = [0, 0.25, 0.5, 0.75]

/**
 * Slides along a wall between `min` and `max`, nearest first: the nearest to none at all, then
 * every 0.4 m (0, -0.4, 0.4, … when the range holds 0).
 */
export function lateralSteps(min: number, max: number): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) return []
  const nearest = Math.min(Math.max(0, min), max)
  const steps = [nearest]
  for (let k = Math.ceil(min / 0.4 - 1e-9); k * 0.4 <= max + 1e-9; k++)
    if (Math.abs(k * 0.4 - nearest) > 1e-9) steps.push(k * 0.4)
  return steps.sort((a, b) => Math.abs(a) - Math.abs(b) || a - b)
}

/** Whether segment a–b passes through the open box |u| < halfU, |v| < halfV (Liang–Barsky). */
function segmentEntersBox(a: Vec2, b: Vec2, halfU: number, halfV: number): boolean {
  const [du, dv] = [b[0] - a[0], b[1] - a[1]]
  let [enter, exit] = [0, 1]
  for (const [p, q] of [
    [-du, a[0] + halfU],
    [du, halfU - a[0]],
    [-dv, a[1] + halfV],
    [dv, halfV - a[1]],
  ] as const) {
    if (p === 0) {
      if (q <= 0) return false
      continue
    }
    const t = q / p
    if (p < 0) enter = Math.max(enter, t)
    else exit = Math.min(exit, t)
    if (enter >= exit) return false
  }
  return true
}

/**
 * Whether a piece's turned footprint stands inside a room's outline, a notch or an L's missing
 * corner included: its middle is inside and no edge of the outline passes through it. A piece may
 * touch the outline, and overlap it by up to {@link OUTLINE_CONTACT_M}.
 */
function insideOutline(
  { x, z, rotationDeg }: PlacementCandidate,
  dimensions: [number, number, number] | number[] | undefined,
  outline: readonly Vec2[],
): boolean {
  if (!pointInPolygon([x, z], outline as Vec2[], false)) return false
  const [width = 1, , depth = 1] = dimensions ?? [1, 1, 1]
  const yaw = (rotationDeg * Math.PI) / 180
  const [cos, sin] = [Math.cos(yaw), Math.sin(yaw)]
  // In the piece's own frame (the inverse of itemNodePlanCorners' turn): u across, v deep.
  const local = ([px, pz]: Vec2): Vec2 => [
    (px - x) * cos - (pz - z) * sin,
    (px - x) * sin + (pz - z) * cos,
  ]
  // A piece a few millimetres thin keeps half its own thickness, so its box is never empty.
  const inset = (half: number) => Math.max(half - OUTLINE_CONTACT_M, half / 2)
  const [halfU, halfV] = [inset(width / 2), inset(depth / 2)]
  return !outline.some((point, i) =>
    segmentEntersBox(local(point), local(outline[(i + 1) % outline.length]!), halfU, halfV),
  )
}

export function generatePlacementCandidates(
  primary: PlacementCandidate,
  options?: {
    lateralsM?: number[]
    insetsM?: number[]
    inward?: { x: number; z: number }
    along?: { x: number; z: number }
  },
): PlacementCandidate[] {
  const laterals = options?.lateralsM ?? lateralSteps(-1.2, 1.2)
  const insets = options?.insetsM ?? PLACEMENT_INSETS_M
  const along = options?.along ?? { x: 1, z: 0 }
  const inward = options?.inward ?? { x: 0, z: 1 }
  const out: PlacementCandidate[] = []
  const seen = new Set<string>()
  for (const lat of laterals) {
    for (const inset of insets) {
      const x = primary.x + along.x * lat + inward.x * inset
      const z = primary.z + along.z * lat + inward.z * inset
      const key = `${x.toFixed(3)},${z.toFixed(3)},${primary.rotationDeg}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ x, z, rotationDeg: primary.rotationDeg })
    }
  }
  return out
}

export function findValidPlacement(args: {
  primary: PlacementCandidate
  dimensions: [number, number, number] | number[] | undefined
  doorKeepouts: PlanAabb[]
  occupied: PlanAabb[]
  roomBounds?: { minX: number; maxX: number; minZ: number; maxZ: number }
  roomOutline?: readonly Vec2[]
  along?: { x: number; z: number }
  inward?: { x: number; z: number }
  lateralsM?: number[]
  insetsM?: number[]
  /** For a wall-bound piece: a spot is taken only against one of these walls, as verify_scene reads it. */
  againstWalls?: readonly WallFace[]
}):
  | { candidate: PlacementCandidate; reason: PlacementRejectReason }
  | {
      candidate: null
      reason: PlacementRejectReason
      /** The spot the reason is about, when one had a wall. */
      refused: PlacementCandidate | null
    } {
  const candidates = generatePlacementCandidates(args.primary, {
    along: args.along,
    inward: args.inward,
    lateralsM: args.lateralsM,
    insetsM: args.insetsM,
  })

  // Why the first spot that stands against a wall failed (a door, a piece), not the last nudge
  // tried (often outside the room after large ones); off_wall when no spot had a wall.
  let refused: { at: PlacementCandidate; reason: PlacementRejectReason } | null = null
  for (const c of candidates) {
    const aabb = itemPlanAabb([c.x, 0, c.z], args.dimensions, (c.rotationDeg * Math.PI) / 180)
    if (args.againstWalls && gapToWalls(aabb, args.againstWalls) > MID_ROOM_DISTANCE_M) continue
    let reason = classifyPlacement({
      aabb,
      doorKeepouts: args.doorKeepouts,
      occupied: args.occupied,
      roomBounds: args.roomBounds,
    })
    if (reason === 'ok' && args.roomOutline && !insideOutline(c, args.dimensions, args.roomOutline))
      reason = 'outside_bounds'
    if (reason === 'ok') return { candidate: c, reason }
    refused ??= { at: c, reason }
  }
  return { candidate: null, reason: refused?.reason ?? 'off_wall', refused: refused?.at ?? null }
}

/** A wall-bound piece whose nearest edge is further than this from every wall face is not against a wall. */
export const MID_ROOM_DISTANCE_M = 0.4
/** How far a piece may overlap a room's outline (m): touching it, give or take a millimetre. */
const OUTLINE_CONTACT_M = 1e-3
const DEFAULT_WALL_THICKNESS_M = 0.1

const cross = (o: Vec2, p: Vec2, q: Vec2) =>
  (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0])

/** The shortest distance from a footprint box to a wall's centre line (0 when the line passes through it). */
function boxToSegment(box: PlanAabb, a: Vec2, b: Vec2) {
  if (
    (a[0] >= box.minX && a[0] <= box.maxX && a[1] >= box.minZ && a[1] <= box.maxZ) ||
    (b[0] >= box.minX && b[0] <= box.maxX && b[1] >= box.minZ && b[1] <= box.maxZ)
  ) {
    return 0
  }
  const corners: Vec2[] = [
    [box.minX, box.minZ],
    [box.maxX, box.minZ],
    [box.maxX, box.maxZ],
    [box.minX, box.maxZ],
  ]
  let nearest = Number.POSITIVE_INFINITY
  for (let i = 0; i < 4; i++) {
    const c = corners[i]!
    const d = corners[(i + 1) % 4]!
    if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return 0
    nearest = Math.min(
      nearest,
      distanceToSegment(a, c, d),
      distanceToSegment(b, c, d),
      distanceToSegment(c, a, b),
      distanceToSegment(d, a, b),
    )
  }
  return nearest
}

/** A wall as the mid-room check reads it: its centre line and half its thickness. */
export type WallFace = { a: Vec2; b: Vec2; halfThickness: number }

/**
 * The walls of a level (resolved through `byId`), as the mid-room check reads them: its wall nodes.
 */
export function wallFacesOn(
  nodes: Iterable<AnyNode>,
  levelId: string | undefined,
  byId: Map<string, AnyNode> = new Map([...nodes].map((node) => [node.id, node])),
): WallFace[] {
  const walls: WallFace[] = []
  for (const node of nodes) {
    if (levelId !== undefined && resolveNodeLevelId(node.id, byId) !== levelId) continue
    if (node.type === 'wall')
      walls.push({
        a: [node.start[0], node.start[1]],
        b: [node.end[0], node.end[1]],
        halfThickness: (node.thickness ?? DEFAULT_WALL_THICKNESS_M) / 2,
      })
  }
  return walls
}

/** How far a footprint stands from the nearest wall's face (m); Infinity with no wall. */
export function gapToWalls(box: PlanAabb, walls: readonly WallFace[]): number {
  let minGap = Number.POSITIVE_INFINITY
  for (const wall of walls) {
    const gap = Math.max(0, boxToSegment(box, wall.a, wall.b) - wall.halfThickness)
    if (gap < minGap) minGap = gap
  }
  return minGap
}

/**
 * Wall-bound pieces (a fridge, a counter, a bed, a sofa) that stand in a room but away from every
 * wall: further than {@link MID_ROOM_DISTANCE_M} from the face of each wall of their level. A roof
 * on the level stands walls of its own (knee walls, gable ends) where no wall node does, so a loft
 * bounded by its roof is measured to them. Pieces outside every room, free-standing kinds, and
 * levels with neither walls nor a roof shell are not judged.
 */
export function findItemsMidRoom(args: { nodes: Iterable<AnyNode>; levelId?: string }): {
  id: string
  message: string
}[] {
  const list = [...args.nodes]
  const byId = new Map<string, AnyNode>(list.map((node) => [node.id, node]))
  const targetLevels: (string | null)[] =
    args.levelId !== undefined
      ? [args.levelId]
      : [...new Set(list.map((node) => resolveNodeLevelId(node.id, byId)))]

  // Mid-room placement advice measures the resting carcass footprint rather than animated drawer/door sweeps.
  const allFootprints = collectOccupiedFootprints(list, {
    floorOnly: true,
    includeMotionReach: false,
    ...(args.levelId === undefined ? {} : { levelId: args.levelId }),
  })
  const footprintsByLevel = new Map<string | null, OccupiedFootprint[]>()
  for (const fp of allFootprints) {
    const key = fp.levelId ?? null
    const group = footprintsByLevel.get(key) ?? []
    group.push(fp)
    footprintsByLevel.set(key, group)
  }

  const found: { id: string; message: string }[] = []
  for (const targetLevel of targetLevels) {
    const levelFootprints = footprintsByLevel.get(targetLevel)
    if (!levelFootprints?.length) continue
    const walls: WallFace[] = []
    const zones: Extract<AnyNode, { type: 'zone' }>[] = []
    for (const node of list) {
      if (resolveNodeLevelId(node.id, byId) !== targetLevel) continue
      if (node.type === 'wall') {
        walls.push({
          a: [node.start[0], node.start[1]],
          b: [node.end[0], node.end[1]],
          halfThickness: (node.thickness ?? DEFAULT_WALL_THICKNESS_M) / 2,
        })
      } else if (node.type === 'zone') {
        zones.push(node)
      }
    }
    if (walls.length === 0 || zones.length === 0) continue

    for (const footprint of levelFootprints) {
      const node = byId.get(footprint.id)
      if (!node || (node.type !== 'item' && node.type !== 'procedural-item')) continue
      const word =
        node.type === 'item'
          ? wallBoundWord(node.asset)
          : wallBoundWord({
              id: node.recipe?.name ?? node.id,
              name: node.name ?? node.recipe?.name,
            })
      if (!word) continue
      const centre: Vec2 = [
        (footprint.aabb.minX + footprint.aabb.maxX) / 2,
        (footprint.aabb.minZ + footprint.aabb.maxZ) / 2,
      ]
      const room = zones.find((zone) => pointInPolygon(centre, zone.polygon as Vec2[], true))
      if (!room) continue
      const gap = gapToWalls(footprint.aabb, walls)
      if (gap <= MID_ROOM_DISTANCE_M) continue
      const fallbackLabel = node.type === 'item' ? node.asset.id : (node.recipe?.name ?? node.id)
      found.push({
        id: node.id,
        message: `${footprint.name ?? fallbackLabel} (${node.id}) stands in the middle of ${room.name || room.id}, ${gap.toFixed(1)} m from the nearest wall: a ${word} belongs against a wall (place_in_room puts it there).`,
      })
    }
  }
  return found
}

type LayoutFinding = { message: string; nodeIds: string[] }

export type LayoutIssue =
  | (LayoutFinding &
      DoorBlockReading & {
        type: 'door_blocked'
        obstacle: { nodeId: string; name?: string; footprint: PlanAabb; side: DoorSide }
        clearZone: DoorClearZone
      })
  | (LayoutFinding &
      ItemPairReading & {
        type: 'item_overlap' | 'item_too_close'
        footprints: [PlanAabb, PlanAabb]
        minimumClearanceMeters: number
      })
  | (LayoutFinding & { type: 'item_mid_room' })

/**
 * Collect layout issues, scoped per level so stacked floors do not false-positive. A blocked door and
 * a pair of items carry the numbers of the finding: what stands where, how deep, and the way clear.
 */
export function layoutIssuesFromScene(nodes: Iterable<AnyNode>): LayoutIssue[] {
  const list = [...nodes]
  const byId = new Map(list.map((n) => [n.id, n] as const))
  const levelIds = new Set<string>()
  for (const n of list) {
    if (n.type === 'level') levelIds.add(n.id)
  }
  // Also collect levels referenced by walls/items (in case filter missed)
  for (const n of list) {
    const lid = resolveNodeLevelId(n.id, byId)
    if (lid) levelIds.add(lid)
  }

  const issues = new Map<string, LayoutIssue>()
  const levels = levelIds.size > 0 ? [...levelIds] : [undefined]
  const itemById = new Map<string, AnyNode>(list.map((n) => [n.id, n]))

  for (const levelId of levels) {
    for (const b of findBlockedDoors({ nodes: list, levelId })) {
      issues.set(`door_blocked:${b.doorId},${b.itemId},${b.wallId}:${b.message}`, {
        type: 'door_blocked',
        message: b.message,
        nodeIds: [b.doorId, b.itemId, b.wallId],
        obstacle: { nodeId: b.itemId, name: b.itemName, footprint: b.footprint, side: b.side },
        clearZone: b.clearZone,
        ...b.reading,
      })
    }
    for (const c of findItemItemCollisions({ nodes: list, levelId })) {
      // Close is the design for a nightstand beside its bed, a chair at its table: not a finding.
      const [a, b] = [itemById.get(c.aId), itemById.get(c.bId)]
      if (
        c.violation === 'clearance' &&
        (a?.type === 'item' || a?.type === 'procedural-item') &&
        (b?.type === 'item' || b?.type === 'procedural-item') &&
        designedTogether(a, b)
      )
        continue
      const issueType = c.violation === 'overlap' ? 'item_overlap' : 'item_too_close'
      issues.set(`${issueType}:${c.aId},${c.bId}:${c.message}`, {
        type: issueType,
        message: c.message,
        nodeIds: [c.aId, c.bId],
        footprints: c.footprints,
        minimumClearanceMeters: c.minimumClearanceMeters,
        ...c.reading,
      })
    }
    for (const m of findItemsMidRoom({ nodes: list, levelId })) {
      issues.set(`item_mid_room:${m.id}:${m.message}`, {
        type: 'item_mid_room',
        message: m.message,
        nodeIds: [m.id],
      })
    }
  }

  // Deduplicate (node may appear under multiple walks)
  return [...issues.values()]
}
