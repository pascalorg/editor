import { blockBounds } from '../hooks/spatial-grid/built-in-floor-placed'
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
import {
  type AnyNode,
  type BlockNode,
  getBlockFaceFrame,
  getScaledDimensions,
  type ItemNode,
} from '../schema'
import { isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import { resolveCeilingHeight } from '../services/level-height'
import { CEILING_DRAW_OFFSET } from '../services/storey'
import {
  hasNonFloorItemAttachment,
  itemNodePlanAabb,
  itemNodePlanCorners,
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

function hasUnchangedStoredParent(
  node: AnyNode,
  mapSelf: AnyNode | undefined,
  storedSelf: AnyNode | undefined,
): boolean {
  return mapSelf
    ? node.parentId === mapSelf.parentId
    : node.parentId === undefined || node.parentId === storedSelf?.parentId
}

const NON_CEILING_NODE_PREFIX_RE =
  /^(?:site|building|elevator|unit|leanto|lean-to-extension|column|beam|construction-dimension|block|structural-grid|wall|separator|floor-opening|fence|fence-gate|fence-opening|cabinet|cabinet-module|item|procedural-item|imesh|imported-mesh|zone|slab|hedge|lawn|planting|tree|rock|roof|rseg|roof-segment|shelf|stair|sseg|stair-segment|scan|guide|measurement|spawn|window|door|roof-vent|bvent|box-vent|rvent|ridge-vent|tvent|turbine-vent|cupola|eyebrow-vent|gutter|chimney|solarpanel|solar-panel|skylight|dormer|downspout|duct-segment|duct-fitting|duct-terminal|hvac-equipment|lineset|liquid-line|pipe-segment|pipe-fitting|pipe-trap|robot|element|element-type)_/

const VALID_ROOF_WALL_FACES = new Set(['front', 'back', 'right', 'left'])

function safeGetBlockFaceFrame(
  topology: BlockNode['topology'] | undefined,
  faceId: string,
): ReturnType<typeof getBlockFaceFrame> {
  if (!topology || !Array.isArray(topology.vertices) || !Array.isArray(topology.faces)) {
    return null
  }
  try {
    return getBlockFaceFrame(topology, faceId)
  } catch {
    return null
  }
}

export function hasInvalidItemFaceRef(node: ItemNode, parent: AnyNode | undefined): boolean {
  if (node.wallId) return true
  if (node.roofSegmentId || node.roofFace) {
    return !(
      parent?.type === 'roof-segment' &&
      typeof node.roofFace === 'string' &&
      VALID_ROOF_WALL_FACES.has(node.roofFace) &&
      (!node.roofSegmentId || node.roofSegmentId === parent.id)
    )
  }
  if (node.blockFaceId) {
    return !(
      parent?.type === 'block' && Boolean(safeGetBlockFaceFrame(parent.topology, node.blockFaceId))
    )
  }
  return false
}

function hasDisallowedHost(node: ItemNode | ProceduralItemNode, nodes: NodesRecord): boolean {
  const directParent = ownFromRecord(nodes, node.parentId)
  if (node.type === 'procedural-item') {
    if (node.wallId) return true
    const attach = node.recipe?.mounting?.attachTo
    if (node.recipe?.mounting && attach !== 'ceiling') return true
    if (attach === 'ceiling') {
      if (directParent?.type !== 'ceiling' || !Array.isArray(node.recipe?.parts)) return true
    } else if (directParent?.type === 'ceiling' || directParent?.type === 'roof-segment') {
      return true
    }
  } else {
    if (node.wallId) return true
    if (directParent?.type === 'ceiling' && node.asset?.attachTo !== 'ceiling') {
      return true
    }
    if (
      (directParent?.type === 'roof-segment' || directParent?.type === 'block') &&
      hasInvalidItemFaceRef(node, directParent)
    ) {
      return true
    }
  }
  const seen = new Set<string>([node.id])
  let parent = directParent
  while (parent && parent.type !== 'level') {
    if (seen.has(parent.id)) return true
    seen.add(parent.id)
    if (isNativeWall(parent)) return true
    if (parent.type === 'procedural-item') {
      if (parent.wallId) return true
      const attach = parent.recipe?.mounting?.attachTo
      if (parent.recipe?.mounting && attach !== 'ceiling') return true
      const nextParent = ownFromRecord(nodes, parent.parentId)
      if (attach === 'ceiling') {
        if (nextParent?.type !== 'ceiling' || !Array.isArray(parent.recipe?.parts)) return true
      } else if (nextParent?.type === 'ceiling' || nextParent?.type === 'roof-segment') {
        return true
      }
    } else if (parent.type === 'item') {
      if (parent.wallId) return true
      const nextParent = ownFromRecord(nodes, parent.parentId)
      if (nextParent?.type === 'ceiling' && parent.asset?.attachTo !== 'ceiling') return true
      if (
        (nextParent?.type === 'roof-segment' || nextParent?.type === 'block') &&
        hasInvalidItemFaceRef(parent, nextParent)
      ) {
        return true
      }
    }
    parent = ownFromRecord(nodes, parent.parentId)
  }
  return false
}

function isPlanarUpAxis(resolved: Frame): boolean {
  const up = resolved.axes[1]
  return (
    Math.abs(up[0]) <= PLANAR_ROTATION_EPSILON &&
    Math.abs(up[1] - 1) <= PLANAR_ROTATION_EPSILON &&
    Math.abs(up[2]) <= PLANAR_ROTATION_EPSILON &&
    Math.hypot(up[0], up[2]) <= PLANAR_ROTATION_EPSILON
  )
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
      // without waiving height separation unless the ID names a non-ceiling node kind.
      if (
        current === node &&
        current.type === 'item' &&
        current.asset?.attachTo === 'ceiling' &&
        !hasDirectItemHostRef(current) &&
        (current.parentId.startsWith('ceiling_') ||
          !NON_CEILING_NODE_PREFIX_RE.test(current.parentId))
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
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame>; strictPlanar?: boolean },
): { position: [number, number, number]; yawDeg: number } | null {
  if (
    !Array.isArray(node.position) ||
    node.position.length !== 3 ||
    !Array.isArray(node.rotation) ||
    node.rotation.length !== 3
  )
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
  const mapSelf = byId.get(node.id)
  const storedSelf = ownFromRecord(baseNodes, node.id)
  const unchangedParent = hasUnchangedStoredParent(node, mapSelf, storedSelf)
  const hasValidStoredParent = Boolean(node.parentId && ownFromRecord(baseNodes, node.parentId))
  const linkedNode: ItemNode | ProceduralItemNode =
    storedSelf &&
    storedSelf.type === node.type &&
    unchangedParent &&
    !hasValidStoredParent &&
    storedSelf.parentId
      ? ({ ...node, parentId: storedSelf.parentId } as ItemNode | ProceduralItemNode)
      : node
  if (hasDisallowedHost(linkedNode, baseNodes)) return null
  const nonFiniteItemY = linkedNode.type === 'item' && !Number.isFinite(linkedNode.position[1])
  if (
    nonFiniteItemY &&
    !(Number.isFinite(linkedNode.position[0]) && Number.isFinite(linkedNode.position[2]))
  ) {
    return null
  }
  const missingRoot = missingRootParentId(linkedNode, baseNodes)
  const needsNodeOverride = storedSelf !== linkedNode
  const needsOverride = Boolean(missingRoot) || needsNodeOverride || nonFiniteItemY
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
    if (needsNodeOverride || nonFiniteItemY) {
      copy[linkedNode.id] = {
        ...linkedNode,
        ...(nonFiniteItemY
          ? { position: [linkedNode.position[0], 0, linkedNode.position[2]] }
          : {}),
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
    if (nonFiniteItemY) {
      const probeCopy: Record<string, AnyNode> = Object.assign(Object.create(null), nodes, {
        [linkedNode.id]: {
          ...linkedNode,
          position: [linkedNode.position[0], 1, linkedNode.position[2]],
        } as AnyNode,
      })
      const probe = nodeLevelFrame(linkedNode.id, probeCopy, new Set(), { planOnly: true })
      if (
        Math.abs(probe.position[0] - resolved.position[0]) > 1e-9 ||
        Math.abs(probe.position[2] - resolved.position[2]) > 1e-9
      ) {
        return null
      }
    }
  } catch {
    return null
  }
  if (!isPlanarUpAxis(resolved)) {
    if (
      !options?.strictPlanar &&
      linkedNode.type === 'item' &&
      !linkedNode.blockFaceId &&
      selfTilted
    ) {
      try {
        const flatCopy: Record<string, AnyNode> = Object.assign(Object.create(null), nodes, {
          [linkedNode.id]: {
            ...linkedNode,
            ...(nonFiniteItemY
              ? { position: [linkedNode.position[0], 0, linkedNode.position[2]] }
              : {}),
            rotation: [0, linkedNode.rotation[1], 0],
          } as AnyNode,
        })
        const flatResolved = nodeLevelFrame(linkedNode.id, flatCopy, new Set(), { planOnly: true })
        if (!isPlanarUpAxis(flatResolved)) return null
        resolved = flatResolved
      } catch {
        return null
      }
    } else {
      return null
    }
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

function resolveNodeLevelFrame3D(
  node: ItemNode | ProceduralItemNode,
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
  const mapSelf = byId.get(node.id)
  const storedSelf = ownFromRecord(baseNodes, node.id)
  const unchangedParent = hasUnchangedStoredParent(node, mapSelf, storedSelf)
  const hasValidStoredParent = Boolean(node.parentId && ownFromRecord(baseNodes, node.parentId))
  const linkedNode: ItemNode | ProceduralItemNode =
    storedSelf &&
    storedSelf.type === node.type &&
    unchangedParent &&
    !hasValidStoredParent &&
    storedSelf.parentId
      ? ({ ...node, parentId: storedSelf.parentId } as ItemNode | ProceduralItemNode)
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

export function resolveItemLevelFrame3D(
  node: ItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): Frame | null {
  return resolveNodeLevelFrame3D(node, byId, options)
}

export function itemPlanCornersInLevel(
  node: ItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame>; skipPlanarCheck?: boolean },
): Vec2[] | null {
  if (!Array.isArray(node.asset?.dimensions) || node.asset.dimensions.length !== 3) return null
  const [width, height, depth] = getScaledDimensions(node)
  if (![width, height, depth].every(Number.isFinite)) return null
  if (!options?.skipPlanarCheck) {
    const pose = resolvePlanLevelPose(node, byId, { ...options, strictPlanar: true })
    if (pose) {
      const corners = itemNodePlanCorners({
        ...node,
        position: pose.position,
        rotation: [0, pose.yawDeg, 0],
      })
      return corners.length && corners.every((corner) => corner.every(Number.isFinite))
        ? corners
        : null
    }
  }
  if (Math.abs(width) <= 0 || Math.abs(depth) <= 0) return null
  const resolved3D = resolveItemLevelFrame3D(node, byId, options)
  if (!resolved3D) return null
  const nodeScale = Array.isArray(node.scale) && node.scale.length === 3 ? node.scale : [1, 1, 1]
  if (!nodeScale.every(Number.isFinite) || nodeScale[0] === 0 || nodeScale[2] === 0) {
    return null
  }
  const bounds = node.source?.manifest?.bounds
  const assetScale = node.asset.scale ?? [1, 1, 1]
  const assetRotation = node.asset.rotation ?? [0, 0, 0]
  const assetOffset = node.asset.offset ?? [0, 0, 0]
  const hasValidManifestBounds =
    Boolean(bounds) &&
    Array.isArray(bounds?.min) &&
    bounds.min.length === 3 &&
    bounds.min.every(Number.isFinite) &&
    Array.isArray(bounds?.max) &&
    bounds.max.length === 3 &&
    bounds.max.every(Number.isFinite) &&
    bounds.min.every((lo, axis) => lo <= bounds.max[axis]!) &&
    nodeScale[1] !== 0 &&
    Array.isArray(assetScale) &&
    assetScale.length === 3 &&
    assetScale.every((s) => Number.isFinite(s) && s > 0) &&
    Array.isArray(assetRotation) &&
    assetRotation.length === 3 &&
    assetRotation.every(Number.isFinite) &&
    Array.isArray(assetOffset) &&
    assetOffset.length === 3 &&
    assetOffset.every(Number.isFinite)
  const localPoints: [number, number, number][] = hasValidManifestBounds
    ? boxCorners(bounds!.min, bounds!.max).map((point) => {
        const rotated = rotateVector(
          point.map((value, axis) => value * assetScale[axis]!) as [number, number, number],
          assetRotation,
        )
        return rotated.map((value, axis) => (value + assetOffset[axis]!) * nodeScale[axis]!) as [
          number,
          number,
          number,
        ]
      })
    : boxCorners(
        [-Math.abs(width) / 2, Math.min(0, height), -Math.abs(depth) / 2],
        [Math.abs(width) / 2, Math.max(0, height), Math.abs(depth) / 2],
      )
  const corners = localPoints.map((pt) => {
    const worldPt = transformPoint(resolved3D, pt)
    return [worldPt[0], worldPt[2]] as Vec2
  })
  return corners.length && corners.every((corner) => corner.every(Number.isFinite)) ? corners : null
}

/** The item's plan footprint in its level's frame, or null when it is wall-hosted or malformed. */
export function itemPlanAabbInLevel(
  node: ItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): PlanAabb | null {
  const pose = resolvePlanLevelPose(node, byId, { ...options, strictPlanar: true })
  if (pose) {
    return itemNodePlanAabb({
      ...node,
      position: pose.position,
      rotation: [0, pose.yawDeg, 0],
    })
  }
  const corners = itemPlanCornersInLevel(node, byId, { ...options, skipPlanarCheck: true })
  if (!corners?.length) return null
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

export function resolveProceduralLevelFrame3D(
  node: ProceduralItemNode,
  byId: Map<string, AnyNode>,
  options?: { nodes?: NodesRecord; frameCache?: Map<string, Frame> },
): Frame | null {
  return resolveNodeLevelFrame3D(node, byId, options)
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
      if (visiting.size > 128) return { ok: false, cyclic: true }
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
  slabs: import('../schema/nodes/slab').SlabNode[]
  polygonsBySlabId: Map<string, ReturnType<typeof getRenderableSlabPolygon>>
}

type LevelSlabSupportSceneCache = {
  byLevel: Map<string, LevelSlabSupportCacheEntry>
  slabsByLevel: Map<string, import('../schema/nodes/slab').SlabNode[]>
  wallsByLevel: Map<string, import('../schema/nodes/wall').WallNode[]>
}

const levelSlabSupportCache = new WeakMap<NodesRecord, LevelSlabSupportSceneCache>()

function getLevelSlabSupportCacheEntry(
  nodes: NodesRecord,
  levelId: string,
): LevelSlabSupportCacheEntry {
  let sceneCache = levelSlabSupportCache.get(nodes)
  if (!sceneCache) {
    const slabsByLevel = new Map<string, import('../schema/nodes/slab').SlabNode[]>()
    const wallsByLevel = new Map<string, import('../schema/nodes/wall').WallNode[]>()
    for (const item of queryNodes(nodes as Record<string, AnyNode>, { type: ['slab', 'wall'] })) {
      if (isNativeSlab(item) && item.parentId) {
        const group = slabsByLevel.get(item.parentId) ?? []
        group.push(liftedManualSlab(nodes, item))
        slabsByLevel.set(item.parentId, group)
      } else if (isNativeWall(item)) {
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

function electBlockFloorLift(block: BlockNode, levelId: string, nodes: NodesRecord): number {
  if (
    !Array.isArray(block.position) ||
    block.position.length !== 3 ||
    !block.position.every(Number.isFinite) ||
    typeof block.rotation !== 'number' ||
    !Number.isFinite(block.rotation) ||
    !Array.isArray(block.topology?.vertices)
  ) {
    return Number.NaN
  }
  const ground = () =>
    levelBaseElevationAt(
      nodes as Record<string, AnyNode>,
      levelId,
      block.position[0],
      block.position[2],
    ) + floorConstructionLift(nodes, block)
  if (block.supportSlabId === 'ground' || block.topology.vertices.length === 0) return ground()
  const { size, center } = blockBounds(block)
  const cos = Math.cos(block.rotation)
  const sin = Math.sin(block.rotation)
  const footprintPos: [number, number, number] = [
    block.position[0] + center[0] * cos + center[2] * sin,
    block.position[1],
    block.position[2] - center[0] * sin + center[2] * cos,
  ]
  const { slabs, polygonsBySlabId } = getLevelSlabSupportCacheEntry(nodes, levelId)
  const support = selectSlabSupportForItem(
    slabs,
    {
      position: footprintPos,
      dimensions: size,
      rotation: [0, block.rotation, 0],
    },
    (slab) => polygonsBySlabId.get(slab.id) ?? [],
    { preferredSlabId: block.supportSlabId },
  )
  if (!support) return ground()
  return (
    floorFinishTopAt(nodes, levelId, support.id, footprintPos[0], footprintPos[2]) ??
    support.elevation
  )
}

export function resolveSupportChainRoot(
  node: ItemNode | ProceduralItemNode,
  nodes: NodesRecord,
): ItemNode | ProceduralItemNode | undefined {
  const directParent = ownFromRecord(nodes, node.parentId)
  if (node.type === 'item') {
    if (hasInvalidItemFaceRef(node, directParent)) return undefined
    if (
      node.asset?.attachTo &&
      (directParent?.type === 'item' || directParent?.type === 'procedural-item')
    ) {
      return undefined
    }
    if (!node.source && node.asset?.attachTo === 'ceiling' && directParent?.type !== 'level') {
      return undefined
    }
  } else if (node.wallId) {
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
    const grandParent = ownFromRecord(nodes, nextParent.parentId)
    if (nextParent.type === 'procedural-item') {
      if (nextParent.wallId) return undefined
      const attach = nextParent.recipe?.mounting?.attachTo
      if (attach === 'wall-side') return undefined
      if (nextParent.recipe?.mounting && attach !== 'ceiling') return undefined
      if (attach === 'ceiling') {
        if (grandParent?.type !== 'ceiling' || !Array.isArray(nextParent.recipe?.parts)) {
          return undefined
        }
      }
    } else {
      if (hasInvalidItemFaceRef(nextParent, grandParent)) return undefined
      if (
        hasNonFloorItemAttachment(nextParent) &&
        !(grandParent?.type === 'level' && !hasDirectItemHostRef(nextParent)) &&
        !(grandParent?.type === 'block' && !nextParent.asset?.attachTo)
      ) {
        return undefined
      }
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
  if (rootParent?.type === 'block' && finiteNumberTree(rootParent)) {
    if (root.type === 'procedural-item' && (root.wallId || root.recipe?.mounting)) {
      return undefined
    }
    if (root.type === 'item') {
      if (hasInvalidItemFaceRef(root, rootParent)) return undefined
      if (!root.source && root.asset?.attachTo === 'ceiling') return undefined
    }
    const level = ownFromRecord(nodes, rootParent.parentId)
    if (level?.type !== 'level' || !finiteNumberTree(level)) return undefined
    try {
      const baseY = electBlockFloorLift(rootParent, level.id, nodes)
      return Number.isFinite(baseY) ? { levelId: level.id, baseY } : undefined
    } catch {
      return undefined
    }
  }
  if (rootParent?.type === 'roof-segment' && root.type === 'item') {
    if (hasInvalidItemFaceRef(root, rootParent) || !root.roofFace) return undefined
    if (!root.source && root.asset?.attachTo === 'ceiling') return undefined
    const seenAnc = new Set<string>([root.id])
    let anc: AnyNode | undefined = rootParent
    while (anc && anc.type !== 'level') {
      if (seenAnc.has(anc.id)) return undefined
      seenAnc.add(anc.id)
      if (anc.type !== 'roof-segment' && anc.type !== 'roof') return undefined
      if (!finiteNumberTree(anc)) return undefined
      anc = ownFromRecord(nodes, anc.parentId)
    }
    if (anc?.type !== 'level' || !finiteNumberTree(anc)) return undefined
    return { levelId: anc.id, baseY: 0 }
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
  if (!Array.isArray(node.rotation) || node.rotation.length !== 3) return null
  const assetScale = node.asset?.scale ?? [1, 1, 1]
  if (
    !Array.isArray(node.scale) ||
    node.scale.length !== 3 ||
    node.scale.some((v) => !(Number.isFinite(v) && v > 0)) ||
    !Array.isArray(assetScale) ||
    assetScale.length !== 3 ||
    assetScale.some((v) => !(Number.isFinite(v) && v > 0)) ||
    !Array.isArray(node.asset?.dimensions) ||
    node.asset.dimensions.length !== 3
  ) {
    return null
  }
  const pose = resolvePlanLevelPose(node, byId, { ...options, strictPlanar: true })
  if (pose) {
    const height = getScaledDimensions(node)[1]
    if (!(height > 0) || !Number.isFinite(height) || !Number.isFinite(pose.position[1])) return null
    return { min: pose.position[1], max: pose.position[1] + height }
  }
  const [width, height, depth] = getScaledDimensions(node)
  if (
    ![width, height, depth].every(Number.isFinite) ||
    !(width > 0) ||
    !(height > 0) ||
    !(depth > 0)
  ) {
    return null
  }
  const resolved3D = resolveItemLevelFrame3D(node, byId, options)
  if (!resolved3D) return null
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const pt of boxCorners([-width / 2, 0, -depth / 2], [width / 2, height, depth / 2])) {
    const y = transformPoint(resolved3D, pt)[1]
    if (!Number.isFinite(y)) return null
    if (y < min) min = y
    if (y > max) max = y
  }
  return Number.isFinite(min) && Number.isFinite(max) && min <= max ? { min, max } : null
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
  const mapSelf = byId.get(node.id)
  const storedSelf = ownFromRecord(nodes, node.id)
  const unchangedParent = hasUnchangedStoredParent(node, mapSelf, storedSelf)
  const hasValidStoredParent = Boolean(node.parentId && ownFromRecord(nodes, node.parentId))
  const linkedNode: ItemNode =
    mapSelf === node && storedSelf && storedSelf.type === 'item'
      ? (storedSelf as ItemNode)
      : storedSelf &&
          storedSelf.type === 'item' &&
          unchangedParent &&
          !hasValidStoredParent &&
          storedSelf.parentId
        ? ({ ...node, parentId: storedSelf.parentId } as ItemNode)
        : node
  const needsNodeOverride = storedSelf !== linkedNode
  const effectiveNodes = needsNodeOverride
    ? (Object.assign(Object.create(null), nodes, {
        [linkedNode.id]: linkedNode,
      }) as NodesRecord)
    : nodes
  if (linkedNode.source) {
    const parent = ownFromRecord(effectiveNodes, linkedNode.parentId)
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
      hasInvalidItemFaceRef(linkedNode, parent) ||
      hasDisallowedHost(linkedNode, effectiveNodes)
    ) {
      return null
    }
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
        if (!isPlanarUpAxis(pose)) return null
      } catch {
        return null
      }
    } else if (
      parent?.type === 'item' ||
      parent?.type === 'procedural-item' ||
      parent?.type === 'block' ||
      parent?.type === 'roof-segment'
    ) {
      const root = resolveSupportChainRoot(linkedNode, effectiveNodes)
      if (!root) return null
      const resolvedRoot = resolveSupportRootElevation(
        root,
        effectiveNodes,
        needsNodeOverride ? undefined : options?.evalCache,
      )
      if (!resolvedRoot) return null
      try {
        const planFrame = nodeLevelFrame(linkedNode.id, effectiveNodes, new Set(), {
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

  const range = itemLevelHeightRange(linkedNode, byId, {
    nodes: effectiveNodes,
    frameCache: needsNodeOverride ? undefined : options?.frameCache,
  })
  if (!range) return null
  const root = resolveSupportChainRoot(linkedNode, effectiveNodes)
  if (!root) return null
  const resolvedRoot = resolveSupportRootElevation(
    root,
    effectiveNodes,
    needsNodeOverride ? undefined : options?.evalCache,
  )
  if (!resolvedRoot) return null
  const byIdLevelId =
    storedSelf === linkedNode && byId.has(linkedNode.id)
      ? resolveNodeLevelId(linkedNode.id, byId)
      : linkedNode.parentId
        ? resolveNodeLevelId(linkedNode.parentId, byId)
        : null
  if (byIdLevelId && resolvedRoot.levelId !== byIdLevelId) return null
  const levelId = resolvedRoot.levelId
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
  const mapSelf = byId.get(node.id)
  const storedSelf = ownFromRecord(nodes, node.id)
  const unchangedParent = hasUnchangedStoredParent(node, mapSelf, storedSelf)
  const hasValidStoredParent = Boolean(node.parentId && ownFromRecord(nodes, node.parentId))
  const linkedNode: ProceduralItemNode =
    mapSelf === node && storedSelf && storedSelf.type === 'procedural-item'
      ? (storedSelf as ProceduralItemNode)
      : storedSelf &&
          storedSelf.type === 'procedural-item' &&
          unchangedParent &&
          !hasValidStoredParent &&
          storedSelf.parentId
        ? ({ ...node, parentId: storedSelf.parentId } as ProceduralItemNode)
        : node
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

  const canUseEvalCache = storedSelf === linkedNode
  let evaluated = options?.evaluated
  if (!evaluated) {
    if (canUseEvalCache && options?.evalCache?.has(linkedNode.id)) {
      evaluated = options.evalCache.get(linkedNode.id) ?? undefined
      if (!evaluated) return null
    } else {
      try {
        evaluated = evaluateRecipe(linkedNode.recipe, linkedNode.parameters)
        if (canUseEvalCache) options?.evalCache?.set(linkedNode.id, evaluated)
      } catch {
        if (canUseEvalCache) options?.evalCache?.set(linkedNode.id, null)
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

  const needsNodeOverride = storedSelf !== linkedNode
  const effectiveNodes = needsNodeOverride
    ? (Object.assign(Object.create(null), nodes, {
        [linkedNode.id]: linkedNode,
      }) as NodesRecord)
    : nodes

  const root = resolveSupportChainRoot(linkedNode, effectiveNodes)
  if (!root) return null
  const resolvedRoot = resolveSupportRootElevation(
    root,
    effectiveNodes,
    needsNodeOverride ? undefined : options?.evalCache,
  )
  if (!resolvedRoot) return null
  const byIdLevelId =
    storedSelf === linkedNode && byId.has(linkedNode.id)
      ? resolveNodeLevelId(linkedNode.id, byId)
      : linkedNode.parentId
        ? resolveNodeLevelId(linkedNode.parentId, byId)
        : null
  if (byIdLevelId && resolvedRoot.levelId !== byIdLevelId) return null
  const levelId = resolvedRoot.levelId

  const pose = proceduralItemLevelPose(linkedNode, byId, {
    nodes: effectiveNodes,
    frameCache: needsNodeOverride ? undefined : options?.frameCache,
  })
  if (pose) {
    const originY = resolvedRoot.baseY + pose.position[1]
    const min = originY + swept.min[1]
    const max = originY + swept.max[1]
    return Number.isFinite(min) && Number.isFinite(max) && min <= max ? { levelId, min, max } : null
  }

  const resolved3D = resolveProceduralLevelFrame3D(linkedNode, byId, {
    nodes: effectiveNodes,
    frameCache: needsNodeOverride ? undefined : options?.frameCache,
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
  options?: Parameters<typeof supportAwareProceduralHeightRange>[2],
): { min: number; max: number } | null {
  const res = supportAwareProceduralHeightRange(node, byId, options)
  return res ? { min: res.min, max: res.max } : null
}

/** Every item above this one in its host chain: a thing and what it rests on are stacked by design, not colliding. */
export function itemHosts(node: AnyNode, byId: Map<string, AnyNode>): Set<string> {
  const nodes = recordFromMap(byId)
  const hosts = new Set<string>()
  const seen = new Set<string>([node.id])
  const mapSelf = byId.get(node.id)
  const self = ownFromRecord(nodes, node.id)
  const unchangedParent = hasUnchangedStoredParent(node, mapSelf, self)
  const parentId =
    node.parentId && ownFromRecord(nodes, node.parentId)
      ? node.parentId
      : unchangedParent
        ? self?.parentId
        : undefined
  let parent = ownFromRecord(nodes, parentId)
  while (parent?.type === 'item' || parent?.type === 'procedural-item') {
    if (seen.has(parent.id)) break
    seen.add(parent.id)
    hosts.add(parent.id)
    parent = ownFromRecord(nodes, parent.parentId)
  }
  return hosts
}
