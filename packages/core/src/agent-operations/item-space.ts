import { floorConstructionLift, liftedManualSlab } from '../lib/floor-construction-lift'
import { floorFinishTopAt } from '../lib/floor-script'
import { selectSlabSupportForItem } from '../lib/item-slab-support'
import { getRenderableSlabPolygon } from '../lib/slab-polygon'
import { levelBaseElevationAt } from '../lib/terrain-support-query'
import type { ProceduralItemNode } from '../procedural-items/node'
import { proceduralFootprint } from '../procedural-items/node-frames'
import {
  type Evaluation,
  evaluateRecipe,
  sweptEvaluationBoundsAtYaw,
} from '../procedural-items/recipe'
import {
  boxCorners,
  type Frame,
  frame,
  rotateVector,
  transformPoint,
} from '../procedural-items/spatial'
import { nodeLevelFrame } from '../procedural-items/world-pose'
import { queryNodes } from '../runtime/node-queries'
import { type AnyNode, getScaledDimensions, type ItemNode } from '../schema'
import { resolveCeilingHeight } from '../services/level-height'
import { CEILING_DRAW_OFFSET } from '../services/storey'
import {
  hasNonFloorItemAttachment,
  itemNodePlanAabb,
  PLANAR_ROTATION_EPSILON,
  type PlanAabb,
  proceduralNodePlanCorners,
  resolveNodeLevelId,
} from './door-clearance'
import type { Vec2 } from './plan-geometry'

type NodesRecord = Readonly<Record<string, AnyNode>>

function sameMapSnapshot(
  byId: Map<string, AnyNode>,
  snapshot: readonly (readonly [string, AnyNode])[],
): boolean {
  if (byId.size !== snapshot.length) return false
  let i = 0
  for (const [k, v] of byId) {
    const pair = snapshot[i++]!
    if (pair[0] !== k || !Object.is(pair[1], v)) return false
  }
  return true
}

const recordFromMapCache = new WeakMap<
  Map<string, AnyNode>,
  { snapshot: readonly (readonly [string, AnyNode])[]; record: NodesRecord }
>()

function recordFromMap(byId: Map<string, AnyNode>): NodesRecord {
  const cached = recordFromMapCache.get(byId)
  if (cached && sameMapSnapshot(byId, cached.snapshot)) return cached.record
  const parentOf = new Map<string, string>()
  for (const node of byId.values()) {
    if (!('children' in node) || !Array.isArray(node.children)) continue
    for (const child of node.children as unknown[]) {
      const childId = typeof child === 'string' ? child : (child as { id?: unknown } | null)?.id
      if (typeof childId === 'string' && !parentOf.has(childId)) parentOf.set(childId, node.id)
    }
  }
  const out: Record<string, AnyNode> = Object.create(null)
  for (const [id, node] of byId) {
    const hasValidParent = Boolean(node.parentId && byId.has(node.parentId))
    const inferredParent = parentOf.get(id)
    out[id] =
      !hasValidParent && inferredParent ? ({ ...node, parentId: inferredParent } as AnyNode) : node
  }
  recordFromMapCache.set(byId, { snapshot: Array.from(byId.entries()), record: out })
  return out
}

function ownFromRecord(nodes: NodesRecord, id: string | null | undefined): AnyNode | undefined {
  return id && Object.hasOwn(nodes, id) ? nodes[id] : undefined
}

const NON_PLAN_HOST_PREFIX_RE =
  /^(?:wall|item|procedural-item|shelf|cabinet|cabinet-module|roof|roof-segment|block|stair|stair-segment)_/

function hasDisallowedHost(node: ItemNode | ProceduralItemNode, nodes: NodesRecord): boolean {
  const directParent = ownFromRecord(nodes, node.parentId)
  if (node.type === 'procedural-item') {
    if (node.wallId) return true
    const attach = node.recipe?.mounting?.attachTo
    if (node.recipe?.mounting && attach !== 'ceiling') return true
    if (attach === 'ceiling') {
      if (directParent?.type !== 'ceiling' || !Array.isArray(node.recipe?.parts)) return true
    } else if (directParent?.type === 'ceiling') {
      return true
    }
  } else {
    if (node.wallId) return true
    if (directParent?.type === 'ceiling' && node.asset?.attachTo !== 'ceiling') {
      return true
    }
  }
  const seen = new Set<string>([node.id])
  let parent = directParent
  while (parent && parent.type !== 'level') {
    if (seen.has(parent.id)) return true
    seen.add(parent.id)
    if (parent.type === 'wall') return true
    if (parent.type === 'procedural-item') {
      if (parent.wallId) return true
      const attach = parent.recipe?.mounting?.attachTo
      if (parent.recipe?.mounting && attach !== 'ceiling') return true
      const nextParent = ownFromRecord(nodes, parent.parentId)
      if (attach === 'ceiling') {
        if (nextParent?.type !== 'ceiling' || !Array.isArray(parent.recipe?.parts)) return true
      } else if (nextParent?.type === 'ceiling') {
        return true
      }
    } else if (parent.type === 'item') {
      if (parent.wallId) return true
      const nextParent = ownFromRecord(nodes, parent.parentId)
      if (nextParent?.type === 'ceiling' && parent.asset?.attachTo !== 'ceiling') return true
    }
    parent = ownFromRecord(nodes, parent.parentId)
  }
  return false
}

function isPlanarUpAxis(frame: Frame): boolean {
  const up = frame.axes[1]
  return Math.abs(up[0]) <= 1e-5 && Math.abs(up[1] - 1) <= 1e-5 && Math.abs(up[2]) <= 1e-5
}

function missingRootParentId(node: AnyNode, nodes: NodesRecord): string | null {
  const seen = new Set<string>([node.id])
  let current: AnyNode = node
  while (current.parentId) {
    if (seen.has(current.parentId)) return null
    const parent = ownFromRecord(nodes, current.parentId)
    if (!parent) {
      if (current.parentId.startsWith('level_')) return current.parentId
      // Ceiling-attached ItemNodes store level-aligned XZ coordinates (`ceilingFrame` is
      // `IDENTITY_FRAME` in plan mode), so an unresolved ceiling parent keeps its plan footprint
      // without waiving height separation unless the ID names a non-plan host kind.
      if (
        current === node &&
        current.type === 'item' &&
        current.asset?.attachTo === 'ceiling' &&
        !current.wallId &&
        !NON_PLAN_HOST_PREFIX_RE.test(current.parentId)
      ) {
        return current.parentId
      }
      return null
    }
    if (parent.type === 'level') return null
    seen.add(parent.id)
    current = parent
  }
  return null
}

function resolvePlanLevelPose(
  node: ItemNode | ProceduralItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): { position: [number, number, number]; yawDeg: number } | null {
  if (!Array.isArray(node.position) || !Array.isArray(node.rotation) || node.rotation.length !== 3)
    return null
  if (
    !(
      Number.isFinite(node.rotation[0]) &&
      Number.isFinite(node.rotation[1]) &&
      Number.isFinite(node.rotation[2])
    )
  ) {
    return null
  }
  const selfTilted =
    Math.abs(node.rotation[0]) > PLANAR_ROTATION_EPSILON ||
    Math.abs(node.rotation[2]) > PLANAR_ROTATION_EPSILON
  if (node.type === 'procedural-item' && selfTilted) {
    return null
  }
  const baseNodes = options?.nodes ?? recordFromMap(byId)
  const storedSelf = ownFromRecord(baseNodes, node.id)
  const hasValidStoredParent = Boolean(node.parentId && ownFromRecord(baseNodes, node.parentId))
  const linkedNode: ItemNode | ProceduralItemNode =
    storedSelf && storedSelf.type === node.type && !hasValidStoredParent && storedSelf.parentId
      ? ({ ...node, parentId: storedSelf.parentId } as ItemNode | ProceduralItemNode)
      : node
  if (hasDisallowedHost(linkedNode, baseNodes)) return null
  const missingRoot = missingRootParentId(linkedNode, baseNodes)
  const needsNodeOverride = storedSelf !== linkedNode
  const nonFiniteItemY = linkedNode.type === 'item' && !Number.isFinite(linkedNode.position[1])
  const flattenItemTilt = linkedNode.type === 'item' && selfTilted
  const needsOverride =
    Boolean(missingRoot) || needsNodeOverride || nonFiniteItemY || flattenItemTilt
  let nodes = baseNodes
  if (needsOverride) {
    const copy: Record<string, AnyNode> = Object.assign(Object.create(null), baseNodes)
    if (missingRoot) {
      copy[missingRoot] = {
        id: missingRoot,
        type: 'level',
        object: 'node',
        visible: true,
        parentId: null,
        level: 0,
        children: [],
      } as unknown as AnyNode
    }
    if (needsNodeOverride || nonFiniteItemY || flattenItemTilt) {
      copy[linkedNode.id] = {
        ...linkedNode,
        ...(nonFiniteItemY
          ? { position: [linkedNode.position[0], 0, linkedNode.position[2]] }
          : {}),
        ...(flattenItemTilt ? { rotation: [0, linkedNode.rotation[1], 0] } : {}),
      } as AnyNode
    }
    nodes = copy
  }
  let resolved: Frame
  try {
    resolved = nodeLevelFrame(linkedNode.id, nodes, new Set(), {
      planOnly: true,
      cache: needsOverride ? undefined : options?.frameCache,
    })
  } catch {
    return null
  }
  if (!isPlanarUpAxis(resolved)) {
    return null
  }
  const [px, rawPy, pz] = resolved.position
  const py = nonFiniteItemY ? node.position[1] : rawPy
  if (!(Number.isFinite(px) && Number.isFinite(pz))) return null
  if (node.type === 'procedural-item' && !Number.isFinite(py)) return null
  const yaw = Math.atan2(-resolved.axes[0][2], resolved.axes[0][0])
  if (!Number.isFinite(yaw)) return null
  return { position: [px, py, pz], yawDeg: yaw }
}

/**
 * Where an item stands in its level's frame when it is hosted by another item (a lamp on a
 * nightstand): its position is local to the host, so the plan checks read it through the host
 * chain via canonical `nodeLevelFrame`, each host's yaw turning the offset. An item hosted by a
 * wall keeps wall-local coordinates and is read by the wall observations instead, so this answers
 * nothing for it. Note: the legacy `yawDeg` field holds yaw in radians (matching `node.rotation[1]`).
 */
export function itemLevelPose(
  node: ItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): { position: [number, number, number]; yawDeg: number } | null {
  return resolvePlanLevelPose(node, byId, options)
}

/**
 * Plan pose of a procedural item in its level's frame (`yawDeg` is in radians, matching `itemLevelPose`).
 */
export function proceduralItemLevelPose(
  node: ProceduralItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): { position: [number, number, number]; yawDeg: number } | null {
  return resolvePlanLevelPose(node, byId, options)
}

/** The item's plan footprint in its level's frame, or null when it is wall-hosted or malformed. */
export function itemPlanAabbInLevel(
  node: ItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): PlanAabb | null {
  const pose = itemLevelPose(node, byId, options)
  if (!pose) return null
  return itemNodePlanAabb({
    ...node,
    position: pose.position,
    rotation: [node.rotation[0], pose.yawDeg, node.rotation[2]],
  })
}

export function resolveProceduralLevelFrame3D(
  node: ProceduralItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): Frame | null {
  if (
    !Array.isArray(node.position) ||
    node.position.length !== 3 ||
    !Array.isArray(node.rotation) ||
    node.rotation.length !== 3 ||
    !node.position.every(Number.isFinite) ||
    !node.rotation.every(Number.isFinite)
  ) {
    return null
  }
  const baseNodes = options?.nodes ?? recordFromMap(byId)
  const storedSelf = ownFromRecord(baseNodes, node.id)
  const hasValidStoredParent = Boolean(node.parentId && ownFromRecord(baseNodes, node.parentId))
  const linkedNode: ProceduralItemNode =
    storedSelf &&
    storedSelf.type === 'procedural-item' &&
    !hasValidStoredParent &&
    storedSelf.parentId
      ? ({ ...node, parentId: storedSelf.parentId } as ProceduralItemNode)
      : node
  if (hasDisallowedHost(linkedNode, baseNodes)) return null
  const missingRoot = missingRootParentId(linkedNode, baseNodes)
  const needsNodeOverride = storedSelf !== linkedNode
  let nodes = baseNodes
  if (missingRoot || needsNodeOverride) {
    const copy: Record<string, AnyNode> = Object.assign(Object.create(null), baseNodes)
    if (missingRoot) {
      copy[missingRoot] = {
        id: missingRoot,
        type: 'level',
        object: 'node',
        visible: true,
        parentId: null,
        level: 0,
        children: [],
      } as unknown as AnyNode
    }
    if (needsNodeOverride) {
      copy[linkedNode.id] = linkedNode
    }
    nodes = copy
  }
  try {
    const resolved = nodeLevelFrame(linkedNode.id, nodes, new Set(), {
      planOnly: true,
      cache: missingRoot || needsNodeOverride ? undefined : options?.frameCache,
    })
    if (![...resolved.position, ...resolved.axes.flat()].every(Number.isFinite)) {
      return null
    }
    return resolved
  } catch {
    return null
  }
}

export function proceduralPlanCornersInLevel(
  node: ProceduralItemNode,
  byId: Map<string, AnyNode>,
  options?: {
    nodes?: NodesRecord
    frameCache?: Map<string, Frame>
    evaluated?: ReturnType<typeof evaluateRecipe>
    includeMotionReach?: boolean
  },
): Vec2[] | null {
  const pose = proceduralItemLevelPose(node, byId, options)
  if (pose) {
    return proceduralNodePlanCorners(
      {
        ...node,
        position: pose.position,
        rotation: [node.rotation[0], pose.yawDeg, node.rotation[2]],
      },
      options?.evaluated,
      { includeMotionReach: options?.includeMotionReach },
    )
  }
  if (!Array.isArray(node.recipe?.parts)) return null
  const resolved3D = resolveProceduralLevelFrame3D(node, byId, options)
  if (!resolved3D) return null
  let evaluated = options?.evaluated
  if (!evaluated) {
    try {
      evaluated = evaluateRecipe(node.recipe, node.parameters)
    } catch {
      return null
    }
  }
  const [width, height, depth] = evaluated.dimensions
  if (![width, height, depth].every(Number.isFinite) || width <= 0 || depth <= 0) {
    return null
  }
  const includeMotionReach = options?.includeMotionReach !== false
  const hasMovingShape = evaluated.shapes.some((shape) => Boolean(shape.motionGroup))
  const localExtent =
    includeMotionReach && hasMovingShape
      ? (sweptEvaluationBoundsAtYaw(evaluated, 0) ?? evaluated)
      : includeMotionReach &&
          !hasMovingShape &&
          evaluated.reach &&
          [...evaluated.reach.min, ...evaluated.reach.max].every(Number.isFinite)
        ? evaluated.reach
        : evaluated
  if (![...localExtent.min, ...localExtent.max].every(Number.isFinite)) {
    return null
  }
  const corners = boxCorners(localExtent.min, localExtent.max).map((pt) => {
    const worldPt = transformPoint(resolved3D, pt)
    return [worldPt[0], worldPt[2]] as Vec2
  })
  return corners.every((corner) => corner.every(Number.isFinite)) ? corners : null
}

export function proceduralPlanAabbInLevel(
  node: ProceduralItemNode,
  byId: Map<string, AnyNode>,
  options?: {
    nodes?: NodesRecord
    frameCache?: Map<string, Frame>
    evaluated?: ReturnType<typeof evaluateRecipe>
    includeMotionReach?: boolean
  },
): PlanAabb | null {
  const corners = proceduralPlanCornersInLevel(node, byId, options)
  if (!corners?.length || !corners.every((corner) => corner.every(Number.isFinite))) return null
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of corners) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minZ, maxZ }
}

function finiteNumberTree(value: unknown, memo = new WeakMap<object, boolean>()): boolean {
  const visiting = new Set<object>()
  const walk = (current: unknown): { ok: boolean; cyclic: boolean } => {
    if (typeof current === 'number') return { ok: Number.isFinite(current), cyclic: false }
    if (current && typeof current === 'object') {
      const cached = memo.get(current)
      if (cached !== undefined) return { ok: cached, cyclic: false }
      if (visiting.has(current)) return { ok: true, cyclic: true }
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
      if (!cyclic) memo.set(current, ok)
      return { ok, cyclic }
    }
    return { ok: true, cyclic: false }
  }
  return walk(value).ok
}

const finiteSceneContextCache = new WeakMap<
  Map<string, AnyNode>,
  { snapshot: readonly (readonly [string, AnyNode])[]; ok: boolean }
>()

function isFiniteSceneContext(byId: Map<string, AnyNode>): boolean {
  const cached = finiteSceneContextCache.get(byId)
  if (cached && sameMapSnapshot(byId, cached.snapshot)) return cached.ok
  const memo = new WeakMap<object, boolean>()
  let ok = true
  for (const node of byId.values()) {
    if (node.type !== 'item' && node.type !== 'procedural-item' && !finiteNumberTree(node, memo)) {
      ok = false
      break
    }
  }
  finiteSceneContextCache.set(byId, { snapshot: Array.from(byId.entries()), ok })
  return ok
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

const levelSlabSupportCache = new WeakMap<NodesRecord, LevelSlabSupportSceneCache>()

function getLevelSlabSupportCacheEntry(
  nodes: NodesRecord,
  levelId: string,
): LevelSlabSupportCacheEntry {
  let sceneCache = levelSlabSupportCache.get(nodes)
  if (!sceneCache) {
    const slabsByLevel = new Map<string, Extract<AnyNode, { type: 'slab' }>[]>()
    const wallsByLevel = new Map<string, Extract<AnyNode, { type: 'wall' }>[]>()
    for (const item of queryNodes(nodes as Record<string, AnyNode>, { type: ['slab', 'wall'] })) {
      if (item.type === 'slab' && item.parentId) {
        const group = slabsByLevel.get(item.parentId) ?? []
        group.push(liftedManualSlab(nodes, item))
        slabsByLevel.set(item.parentId, group)
      } else if (item.type === 'wall') {
        let parent = ownFromRecord(nodes, item.parentId)
        for (let depth = 0; parent && parent.type !== 'level' && depth < 16; depth++) {
          parent = ownFromRecord(nodes, parent.parentId)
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

export function electSupportFloorLift(
  node: (ItemNode | ProceduralItemNode) & { supportSlabId?: string },
  footprint: {
    position: [number, number, number]
    dimensions: [number, number, number]
    rotation: [number, number, number]
  },
  nodes: NodesRecord,
): number {
  const levelId = node.parentId
  if (!levelId) return 0
  const ground = () =>
    levelBaseElevationAt(
      nodes as Record<string, AnyNode>,
      levelId,
      node.position[0],
      node.position[2],
    ) + floorConstructionLift(nodes, node)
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

export function hasDirectItemHostRef(node: ItemNode): boolean {
  return Boolean(node.wallId || node.roofSegmentId || node.roofFace || node.blockFaceId)
}

export function resolveSupportChainRoot(
  node: ItemNode | ProceduralItemNode,
  nodes: NodesRecord,
): ItemNode | ProceduralItemNode | undefined {
  if (node.type === 'item' && hasDirectItemHostRef(node)) return undefined
  const directParent = ownFromRecord(nodes, node.parentId)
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
    const nextParent = ownFromRecord(nodes, parentKey)
    if (nextParent?.type !== 'item' && nextParent?.type !== 'procedural-item') break
    if (!finiteNumberTree(nextParent)) return undefined
    if (nextParent.type === 'procedural-item') {
      if (nextParent.wallId) return undefined
      const attach = nextParent.recipe?.mounting?.attachTo
      if (attach === 'wall-side') return undefined
      if (nextParent.recipe?.mounting && attach !== 'ceiling') return undefined
      if (attach === 'ceiling') {
        const grandParent = ownFromRecord(nodes, nextParent.parentId)
        if (grandParent?.type !== 'ceiling' || !Array.isArray(nextParent.recipe?.parts)) {
          return undefined
        }
      }
    } else if (
      hasNonFloorItemAttachment(nextParent) &&
      !(
        ownFromRecord(nodes, nextParent.parentId)?.type === 'level' &&
        !hasDirectItemHostRef(nextParent)
      )
    ) {
      return undefined
    }
    root = nextParent
  }
  return root
}

export function resolveSupportRootElevation(
  root: ItemNode | ProceduralItemNode,
  nodes: NodesRecord,
  evalCache?: Map<string, Evaluation | null>,
): { levelId: string; baseY: number } | undefined {
  const rootParent = ownFromRecord(nodes, root.parentId)
  if (rootParent?.type === 'level' && finiteNumberTree(rootParent)) {
    if (root.type === 'procedural-item' && (root.wallId || root.recipe?.mounting)) {
      return undefined
    }
    if (root.type === 'item' && hasDirectItemHostRef(root)) {
      return undefined
    }
    try {
      const baseY =
        root.type === 'procedural-item'
          ? electSupportFloorLift(root, proceduralFootprint(root), nodes)
          : root.asset.attachTo
            ? 0
            : electSupportFloorLift(
                root,
                {
                  position: root.position,
                  dimensions: getScaledDimensions(root),
                  rotation: root.rotation,
                },
                nodes,
              )
      return Number.isFinite(baseY) ? { levelId: rootParent.id, baseY } : undefined
    } catch {
      return undefined
    }
  }
  if (
    root.type === 'procedural-item' &&
    !root.wallId &&
    Array.isArray(root.rotation) &&
    root.rotation.length === 3 &&
    root.rotation.every(Number.isFinite) &&
    Math.abs(root.rotation[0]) <= PLANAR_ROTATION_EPSILON &&
    Math.abs(root.rotation[2]) <= PLANAR_ROTATION_EPSILON &&
    root.recipe?.mounting?.attachTo === 'ceiling' &&
    rootParent?.type === 'ceiling' &&
    rootParent.parentId
  ) {
    const level = ownFromRecord(nodes, rootParent.parentId)
    if (level?.type !== 'level' || !finiteNumberTree(level) || !finiteNumberTree(rootParent)) {
      return undefined
    }
    let evaluated: Evaluation | null
    if (evalCache?.has(root.id)) {
      evaluated = evalCache.get(root.id) ?? null
    } else {
      try {
        evaluated = evaluateRecipe(root.recipe, root.parameters)
        evalCache?.set(root.id, evaluated)
      } catch {
        evalCache?.set(root.id, null)
        return undefined
      }
    }
    if (!evaluated?.surfaces.some((s) => s.id === root.recipe?.mounting?.reference)) {
      return undefined
    }
    try {
      const baseY = resolveCeilingHeight(rootParent, nodes) - CEILING_DRAW_OFFSET
      return Number.isFinite(baseY) ? { levelId: level.id, baseY } : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/** The item's bottom and top above its level's floor, from its pose and scaled height. */
export function itemLevelHeightRange(
  node: ItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): { min: number; max: number } | null {
  if (
    !Array.isArray(node.rotation) ||
    node.rotation.length !== 3 ||
    !(
      Math.abs(node.rotation[0]) <= PLANAR_ROTATION_EPSILON &&
      Math.abs(node.rotation[2]) <= PLANAR_ROTATION_EPSILON
    )
  )
    return null
  if (node.scale.some((v) => !(v > 0)) || (node.asset.scale ?? [1, 1, 1]).some((v) => !(v > 0)))
    return null
  const pose = itemLevelPose(node, byId, options)
  if (!pose) return null
  const height = getScaledDimensions(node)[1]
  if (!(height > 0) || !Number.isFinite(height) || !Number.isFinite(pose.position[1])) return null
  return { min: pose.position[1], max: pose.position[1] + height }
}

/**
 * Support-aware item bottom and top in its level's frame (matching `layout-clearance`'s
 * `itemHeightsInLevel`), or `null` when unknown so door and layout checks fail closed identically.
 */
export function supportAwareItemHeightRange(
  node: ItemNode,
  byId: Map<string, AnyNode>,
  options?: {
    nodes?: NodesRecord
    finiteContext?: boolean
    frameCache?: Map<string, Frame>
    evalCache?: Map<string, Evaluation | null>
  },
): { levelId: string; min: number; max: number } | null {
  const nodes = options?.nodes ?? recordFromMap(byId)
  const finiteContext = options?.finiteContext ?? isFiniteSceneContext(byId)
  if (!finiteContext) return null
  const storedSelf = ownFromRecord(nodes, node.id)
  const linkedNode = storedSelf && storedSelf.type === 'item' ? (storedSelf as ItemNode) : node
  if (linkedNode.source) {
    const bounds = linkedNode.source.manifest?.bounds
    const assetScale = linkedNode.asset.scale ?? [1, 1, 1]
    if (
      !bounds ||
      linkedNode.source.manifest?.animations?.length ||
      !Array.isArray(bounds.min) ||
      bounds.min.length !== 3 ||
      !bounds.min.every(Number.isFinite) ||
      !Array.isArray(bounds.max) ||
      bounds.max.length !== 3 ||
      !bounds.max.every(Number.isFinite) ||
      bounds.min.some((lo, axis) => lo > bounds.max[axis]!) ||
      !Array.isArray(linkedNode.position) ||
      linkedNode.position.length !== 3 ||
      !linkedNode.position.every(Number.isFinite) ||
      !Array.isArray(linkedNode.rotation) ||
      linkedNode.rotation.length !== 3 ||
      !linkedNode.rotation.every(Number.isFinite) ||
      Math.abs(linkedNode.rotation[0]) > PLANAR_ROTATION_EPSILON ||
      Math.abs(linkedNode.rotation[2]) > PLANAR_ROTATION_EPSILON ||
      !Array.isArray(linkedNode.scale) ||
      linkedNode.scale.length !== 3 ||
      !linkedNode.scale.every((s) => Number.isFinite(s) && s > 0) ||
      !Array.isArray(linkedNode.asset.offset) ||
      linkedNode.asset.offset.length !== 3 ||
      !linkedNode.asset.offset.every(Number.isFinite) ||
      !Array.isArray(linkedNode.asset.rotation) ||
      linkedNode.asset.rotation.length !== 3 ||
      !linkedNode.asset.rotation.every(Number.isFinite) ||
      Math.abs(linkedNode.asset.rotation[0]) > PLANAR_ROTATION_EPSILON ||
      Math.abs(linkedNode.asset.rotation[2]) > PLANAR_ROTATION_EPSILON ||
      !Array.isArray(assetScale) ||
      assetScale.length !== 3 ||
      !assetScale.every((s) => Number.isFinite(s) && s > 0) ||
      !Array.isArray(linkedNode.asset.dimensions) ||
      linkedNode.asset.dimensions.length !== 3 ||
      !linkedNode.asset.dimensions.every((d) => Number.isFinite(d) && d > 0) ||
      hasDirectItemHostRef(linkedNode)
    ) {
      return null
    }
    const parent = ownFromRecord(nodes, linkedNode.parentId)
    let levelId: string | undefined
    let pose: Frame | undefined
    if (parent?.type === 'level' || (parent?.type === 'ceiling' && parent.parentId)) {
      const level = parent.type === 'level' ? parent : ownFromRecord(nodes, parent.parentId)
      if (level?.type !== 'level' || !finiteNumberTree(level) || !finiteNumberTree(parent)) {
        return null
      }
      try {
        const hostY =
          parent.type === 'ceiling'
            ? resolveCeilingHeight(parent, nodes) - CEILING_DRAW_OFFSET
            : linkedNode.asset.attachTo
              ? 0
              : electSupportFloorLift(
                  linkedNode,
                  {
                    position: linkedNode.position,
                    dimensions: getScaledDimensions(linkedNode),
                    rotation: linkedNode.rotation,
                  },
                  nodes,
                )
        if (!Number.isFinite(hostY)) return null
        levelId = level.id
        pose = frame(
          [linkedNode.position[0], hostY + linkedNode.position[1], linkedNode.position[2]],
          linkedNode.rotation,
        )
      } catch {
        return null
      }
    } else if (parent?.type === 'item' || parent?.type === 'procedural-item') {
      const root = resolveSupportChainRoot(linkedNode, nodes)
      if (!root) return null
      const resolvedRoot = resolveSupportRootElevation(root, nodes, options?.evalCache)
      if (!resolvedRoot) return null
      try {
        const needsNodeOverride = storedSelf !== linkedNode
        const frameNodes = needsNodeOverride
          ? (Object.assign(Object.create(null), nodes, {
              [linkedNode.id]: linkedNode,
            }) as NodesRecord)
          : nodes
        const planFrame = nodeLevelFrame(linkedNode.id, frameNodes, new Set(), {
          planOnly: true,
          cache: needsNodeOverride ? undefined : options?.frameCache,
        })
        if (!isPlanarUpAxis(planFrame)) return null
        levelId = resolvedRoot.levelId
        pose = {
          position: [
            planFrame.position[0],
            resolvedRoot.baseY + planFrame.position[1],
            planFrame.position[2],
          ],
          axes: planFrame.axes,
        }
      } catch {
        return null
      }
    } else {
      return null
    }
    let minY = Number.POSITIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const point of boxCorners(bounds.min, bounds.max)) {
      const rotated = rotateVector(
        point.map((value, axis) => value * assetScale[axis]!) as [number, number, number],
        linkedNode.asset.rotation,
      )
      const worldPt = transformPoint(
        pose,
        rotated.map(
          (value, axis) => (value + linkedNode.asset.offset[axis]!) * linkedNode.scale[axis]!,
        ) as [number, number, number],
      )
      if (!worldPt.every(Number.isFinite)) return null
      if (worldPt[1] < minY) minY = worldPt[1]
      if (worldPt[1] > maxY) maxY = worldPt[1]
    }
    return Number.isFinite(minY) && Number.isFinite(maxY) && minY <= maxY
      ? { levelId, min: minY, max: maxY }
      : null
  }

  const range = itemLevelHeightRange(linkedNode, byId, { nodes, frameCache: options?.frameCache })
  const levelId =
    storedSelf === linkedNode && byId.has(linkedNode.id)
      ? resolveNodeLevelId(linkedNode.id, byId)
      : linkedNode.parentId
        ? resolveNodeLevelId(linkedNode.parentId, byId)
        : null
  if (!(range && levelId)) return null
  const root = resolveSupportChainRoot(linkedNode, nodes)
  if (!root) return null
  const resolvedRoot = resolveSupportRootElevation(root, nodes, options?.evalCache)
  if (!resolvedRoot || resolvedRoot.levelId !== levelId) return null
  const min = range.min + resolvedRoot.baseY
  const max = range.max + resolvedRoot.baseY
  return Number.isFinite(min) && Number.isFinite(max) && min <= max ? { levelId, min, max } : null
}

/**
 * Support-aware bottom and top of a floor-, host-, or ceiling-placed procedural item in its
 * level's frame (handling both planar poses and 3D-tilted Y extrema), or `null` when unresolved.
 */
export function supportAwareProceduralHeightRange(
  node: ProceduralItemNode,
  byId: Map<string, AnyNode>,
  options?: {
    nodes?: NodesRecord
    finiteContext?: boolean
    frameCache?: Map<string, Frame>
    evalCache?: Map<string, Evaluation | null>
    evaluated?: Evaluation
    swept?: { min: [number, number, number]; max: [number, number, number] } | null
  },
): { levelId: string; min: number; max: number } | null {
  const nodes = options?.nodes ?? recordFromMap(byId)
  const finiteContext = options?.finiteContext ?? isFiniteSceneContext(byId)
  if (!finiteContext) return null
  const storedSelf = ownFromRecord(nodes, node.id)
  const linkedNode =
    storedSelf && storedSelf.type === 'procedural-item' ? (storedSelf as ProceduralItemNode) : node
  if (
    linkedNode.wallId ||
    !Array.isArray(linkedNode.recipe?.parts) ||
    !Array.isArray(linkedNode.position) ||
    linkedNode.position.length !== 3 ||
    !linkedNode.position.every(Number.isFinite) ||
    !Array.isArray(linkedNode.rotation) ||
    linkedNode.rotation.length !== 3 ||
    !linkedNode.rotation.every(Number.isFinite)
  ) {
    return null
  }

  let evaluated = options?.evaluated
  if (!evaluated) {
    if (options?.evalCache?.has(linkedNode.id)) {
      evaluated = options.evalCache.get(linkedNode.id) ?? undefined
      if (!evaluated) return null
    } else {
      try {
        evaluated = evaluateRecipe(linkedNode.recipe, linkedNode.parameters)
        options?.evalCache?.set(linkedNode.id, evaluated)
      } catch {
        options?.evalCache?.set(linkedNode.id, null)
        return null
      }
    }
  }
  const swept =
    options?.swept !== undefined ? options.swept : sweptEvaluationBoundsAtYaw(evaluated, 0)
  if (!swept) return null

  const isSelfPlanar =
    Math.abs(linkedNode.rotation[0]) <= PLANAR_ROTATION_EPSILON &&
    Math.abs(linkedNode.rotation[2]) <= PLANAR_ROTATION_EPSILON

  if (linkedNode.recipe.mounting) {
    if (linkedNode.recipe.mounting.attachTo !== 'ceiling' || !isSelfPlanar) return null
    const parent = ownFromRecord(nodes, linkedNode.parentId)
    if (parent?.type !== 'ceiling' || !parent.parentId) return null
    const level = ownFromRecord(nodes, parent.parentId)
    if (level?.type !== 'level' || !finiteNumberTree(level) || !finiteNumberTree(parent)) {
      return null
    }
    const reference = evaluated.surfaces.find((s) => s.id === linkedNode.recipe.mounting?.reference)
    if (!reference) return null
    try {
      const hostY = resolveCeilingHeight(parent, nodes) - CEILING_DRAW_OFFSET
      const offset = rotateVector(reference.position, linkedNode.rotation)
      const originY = hostY + linkedNode.position[1] - offset[1]
      const min = originY + swept.min[1]
      const max = originY + swept.max[1]
      return Number.isFinite(min) && Number.isFinite(max) && min <= max
        ? { levelId: level.id, min, max }
        : null
    } catch {
      return null
    }
  }

  const levelId =
    storedSelf === linkedNode && byId.has(linkedNode.id)
      ? resolveNodeLevelId(linkedNode.id, byId)
      : linkedNode.parentId
        ? resolveNodeLevelId(linkedNode.parentId, byId)
        : null
  if (!levelId) return null
  const root = resolveSupportChainRoot(linkedNode, nodes)
  if (!root) return null
  const resolvedRoot = resolveSupportRootElevation(root, nodes, options?.evalCache)
  if (!resolvedRoot || resolvedRoot.levelId !== levelId) return null

  const pose = proceduralItemLevelPose(linkedNode, byId, { nodes, frameCache: options?.frameCache })
  if (pose) {
    const originY = resolvedRoot.baseY + pose.position[1]
    const min = originY + swept.min[1]
    const max = originY + swept.max[1]
    return Number.isFinite(min) && Number.isFinite(max) && min <= max ? { levelId, min, max } : null
  }

  const resolved3D = resolveProceduralLevelFrame3D(linkedNode, byId, {
    nodes,
    frameCache: options?.frameCache,
  })
  if (!resolved3D) return null
  let minRelY = Number.POSITIVE_INFINITY
  let maxRelY = Number.NEGATIVE_INFINITY
  for (const corner of boxCorners(swept.min, swept.max)) {
    const y = transformPoint(resolved3D, corner)[1]
    if (!Number.isFinite(y)) return null
    if (y < minRelY) minRelY = y
    if (y > maxRelY) maxRelY = y
  }
  const min = resolvedRoot.baseY + minRelY
  const max = resolvedRoot.baseY + maxRelY
  return Number.isFinite(min) && Number.isFinite(max) && min <= max ? { levelId, min, max } : null
}

/**
 * A floor- or ceiling-hosted procedural item's bottom and top above its level's floor from its
 * support-aware pose and swept recipe bounds, or null when wall-mounted or malformed so callers fail closed.
 */
export function proceduralLevelHeightRange(
  node: ProceduralItemNode,
  byId: Map<string, AnyNode>,
  options?: {
    nodes?: NodesRecord
    frameCache?: Map<string, Frame>
    evaluated?: ReturnType<typeof evaluateRecipe>
  },
): { min: number; max: number } | null {
  const res = supportAwareProceduralHeightRange(node, byId, options)
  return res ? { min: res.min, max: res.max } : null
}

/** Every item above this one in its host chain: a thing and what it rests on are stacked by design, not colliding. */
export function itemHosts(node: AnyNode, byId: Map<string, AnyNode>): Set<string> {
  const hosts = new Set<string>()
  const seen = new Set<string>([node.id])
  let parent = node.parentId ? byId.get(node.parentId) : undefined
  while (parent?.type === 'item' || parent?.type === 'procedural-item') {
    if (seen.has(parent.id)) break
    seen.add(parent.id)
    hosts.add(parent.id)
    parent = parent.parentId ? byId.get(parent.parentId) : undefined
  }
  return hosts
}
