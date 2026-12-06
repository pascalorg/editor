import type { ProceduralItemNode } from '../procedural-items/node'
import { evaluateRecipe, sweptEvaluationBoundsAtYaw } from '../procedural-items/recipe'
import { boxCorners, type Frame, rotateVector, transformPoint } from '../procedural-items/spatial'
import { nodeLevelFrame } from '../procedural-items/world-pose'
import { type AnyNode, getScaledDimensions, type ItemNode } from '../schema'
import { resolveCeilingHeight } from '../services/level-height'
import { CEILING_DRAW_OFFSET } from '../services/storey'
import {
  itemNodePlanAabb,
  PLANAR_ROTATION_EPSILON,
  type PlanAabb,
  proceduralNodePlanCorners,
} from './door-clearance'
import type { Vec2 } from './plan-geometry'

type NodesRecord = Readonly<Record<string, AnyNode>>

const recordFromMapCache = new WeakMap<Map<string, AnyNode>, NodesRecord>()

function recordFromMap(byId: Map<string, AnyNode>): NodesRecord {
  const cached = recordFromMapCache.get(byId)
  if (cached) return cached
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
  recordFromMapCache.set(byId, out)
  return out
}

function ownFromRecord(nodes: NodesRecord, id: string | null | undefined): AnyNode | undefined {
  return id && Object.hasOwn(nodes, id) ? nodes[id] : undefined
}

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
  } else if (directParent?.type === 'ceiling' && node.asset?.attachTo !== 'ceiling') {
    return true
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
    if (!parent) return current.parentId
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
  const nonFiniteItemY = linkedNode.type === 'item' && !Number.isFinite(linkedNode.position[1])
  const flattenItemTilt = linkedNode.type === 'item' && selfTilted
  const needsOverride = Boolean(missingRoot) || nonFiniteItemY || flattenItemTilt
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
    if (nonFiniteItemY || flattenItemTilt) {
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
    resolved = nodeLevelFrame(node.id, nodes, new Set(), {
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

function resolveProceduralLevelFrame3D(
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
  let nodes = baseNodes
  if (missingRoot) {
    const copy: Record<string, AnyNode> = Object.assign(Object.create(null), baseNodes)
    copy[missingRoot] = {
      id: missingRoot,
      type: 'level',
      object: 'node',
      visible: true,
      parentId: null,
      level: 0,
      children: [],
    } as unknown as AnyNode
    nodes = copy
  }
  try {
    const resolved = nodeLevelFrame(node.id, nodes, new Set(), {
      planOnly: true,
      cache: missingRoot ? undefined : options?.frameCache,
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
  if (!corners?.every((corner) => corner.every(Number.isFinite))) return null
  return {
    minX: Math.min(...corners.map(([x]) => x)),
    maxX: Math.max(...corners.map(([x]) => x)),
    minZ: Math.min(...corners.map(([, z]) => z)),
    maxZ: Math.max(...corners.map(([, z]) => z)),
  }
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
 * A floor- or ceiling-hosted procedural item's bottom and top above its level's floor from its
 * pose and swept recipe bounds, or null when wall-mounted or malformed so callers fail closed.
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
  if (node.wallId || !Array.isArray(node.recipe?.parts)) return null
  if (
    !Array.isArray(node.rotation) ||
    node.rotation.length !== 3 ||
    !(
      Math.abs(node.rotation[0]) <= PLANAR_ROTATION_EPSILON &&
      Math.abs(node.rotation[2]) <= PLANAR_ROTATION_EPSILON
    )
  )
    return null
  let evaluated = options?.evaluated
  if (!evaluated) {
    try {
      evaluated = evaluateRecipe(node.recipe, node.parameters)
    } catch {
      return null
    }
  }
  const swept = sweptEvaluationBoundsAtYaw(evaluated, 0)
  if (!swept) return null
  if (node.recipe.mounting) {
    if (node.recipe.mounting.attachTo !== 'ceiling') return null
    if (
      !Array.isArray(node.position) ||
      node.position.length !== 3 ||
      !node.position.every(Number.isFinite)
    ) {
      return null
    }
    const nodes = options?.nodes ?? recordFromMap(byId)
    const selfNode = Object.hasOwn(nodes, node.id) ? nodes[node.id] : node
    const parentId = selfNode?.parentId ?? node.parentId
    const parent = parentId && Object.hasOwn(nodes, parentId) ? nodes[parentId] : undefined
    if (parent?.type !== 'ceiling' || !parent.parentId) return null
    const level = Object.hasOwn(nodes, parent.parentId) ? nodes[parent.parentId] : undefined
    if (level?.type !== 'level') return null
    const reference = evaluated.surfaces.find((s) => s.id === node.recipe.mounting?.reference)
    if (!reference) return null
    try {
      const hostY = resolveCeilingHeight(parent, nodes) - CEILING_DRAW_OFFSET
      const offset = rotateVector(reference.position, node.rotation)
      const originY = hostY + node.position[1] - offset[1]
      const min = originY + swept.min[1]
      const max = originY + swept.max[1]
      if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) return null
      return { min, max }
    } catch {
      return null
    }
  }
  const pose = proceduralItemLevelPose(node, byId, options)
  if (!pose || !Number.isFinite(pose.position[1])) return null
  const min = pose.position[1] + swept.min[1]
  const max = pose.position[1] + swept.max[1]
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) return null
  return { min, max }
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
