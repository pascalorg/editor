import { isNode, queryNodes } from '../runtime/node-queries'
import { type AnyNode, BuildingNode, type LevelInstanceOf, LevelNode } from '../schema'

export type LevelMirrorAxis = LevelInstanceOf['mirrorAxis']

export type ResolvedLinkedLevelPrototype = {
  prototype: LevelNode
  rotationDeg: number
  mirrorAxis: LevelMirrorAxis
}

/** Normalize an angle in degrees into [0, 360) without negative zero. */
export function normalizeAngleDeg(deg: number): number {
  const normalized = ((deg % 360) + 360) % 360
  return Math.abs(normalized) < 1e-9 || Math.abs(normalized - 360) < 1e-9 ? 0 : normalized
}

/**
 * Compose two plan transforms `outer ∘ inner` where each is `R_y(rotationDeg) * S(mirrorAxis)`
 * (matching Three.js `Matrix4.compose` order: scale/mirror first, then Y rotation).
 *
 * In O(2):
 *   M('x') * R(θ) = R(-θ) * M('x')
 *   M('z') * R(θ) = R(-θ) * M('z')
 *   M('x') * M('x') = I, M('z') * M('z') = I
 *   M('x') * M('z') = M('z') * M('x') = R(180°)
 */
export function composeLevelInstanceTransform(
  inner: { rotationDeg: number; mirrorAxis: LevelMirrorAxis },
  outer: { rotationDeg: number; mirrorAxis: LevelMirrorAxis },
): { rotationDeg: number; mirrorAxis: LevelMirrorAxis } {
  if (outer.mirrorAxis === 'none') {
    return {
      rotationDeg: normalizeAngleDeg(outer.rotationDeg + inner.rotationDeg),
      mirrorAxis: inner.mirrorAxis,
    }
  }
  if (inner.mirrorAxis === 'none') {
    return {
      rotationDeg: normalizeAngleDeg(outer.rotationDeg - inner.rotationDeg),
      mirrorAxis: outer.mirrorAxis,
    }
  }
  if (inner.mirrorAxis === outer.mirrorAxis) {
    return {
      rotationDeg: normalizeAngleDeg(outer.rotationDeg - inner.rotationDeg),
      mirrorAxis: 'none',
    }
  }
  return {
    rotationDeg: normalizeAngleDeg(outer.rotationDeg - inner.rotationDeg + 180),
    mirrorAxis: 'none',
  }
}

/**
 * Apply a linked-level plan transform `R_y(rotationDeg) * S(mirrorAxis)` to a level-local XZ point.
 * Matches Three.js `group.rotation.y = degToRad(rotationDeg)` with `group.scale.set(sx, 1, sz)`.
 */
export function transformLinkedLevelPoint(
  x: number,
  z: number,
  rotationDeg: number,
  mirrorAxis: LevelMirrorAxis,
): [number, number] {
  const mx = mirrorAxis === 'x' ? -x : x
  const mz = mirrorAxis === 'z' ? -z : z
  if (!rotationDeg) return [mx + 0, mz + 0]
  const rad = (rotationDeg * Math.PI) / 180
  const c = Math.cos(rad)
  const s = Math.sin(rad)
  return [mx * c + mz * s + 0, -mx * s + mz * c + 0]
}

function buildingIdForLevel(
  nodes: Readonly<Record<string, AnyNode>>,
  level: LevelNode,
  buildings?: readonly BuildingNode[],
): string | null {
  if (level.parentId && isNode(nodes[level.parentId], BuildingNode)) return level.parentId
  const allBuildings = buildings ?? queryNodes<BuildingNode>(nodes, { type: 'building' })
  return allBuildings.find((b) => b.children.includes(level.id))?.id ?? null
}

export type LinkedPrototypeFailure =
  | { ok: false; reason: 'missing'; missingId: string }
  | { ok: false; reason: 'not_a_level'; targetId: string }
  | { ok: false; reason: 'cross_building'; targetId: string }
  | { ok: false; reason: 'cycle'; targetId: string }

export type LinkedPrototypeLookup =
  | ({ ok: true } & ResolvedLinkedLevelPrototype)
  | LinkedPrototypeFailure

/**
 * Follow `level.instanceOf` to its root non-linked prototype level in the same building,
 * composing transforms along the way and guarding against missing targets, cross-building
 * references, and cycles. Returns `null` when `level` has no `instanceOf`.
 */
export function inspectLinkedLevelPrototype(
  nodes: Readonly<Record<string, AnyNode>>,
  level: LevelNode,
): LinkedPrototypeLookup | null {
  if (!level.instanceOf) return null
  const buildings = queryNodes<BuildingNode>(nodes, { type: 'building' })
  const ownBuildingId = buildingIdForLevel(nodes, level, buildings)
  const seen = new Set<string>([level.id])
  let composed: { rotationDeg: number; mirrorAxis: LevelMirrorAxis } = {
    rotationDeg: normalizeAngleDeg(level.instanceOf.rotationDeg ?? 0),
    mirrorAxis: level.instanceOf.mirrorAxis ?? 'none',
  }
  let targetId = level.instanceOf.prototype.target
  let current: LevelNode | undefined

  while (true) {
    if (seen.has(targetId)) return { ok: false, reason: 'cycle', targetId }
    seen.add(targetId)
    const candidate = nodes[targetId]
    if (!candidate) return { ok: false, reason: 'missing', missingId: targetId }
    if (!isNode(candidate, LevelNode)) return { ok: false, reason: 'not_a_level', targetId }
    const candidateBuildingId = buildingIdForLevel(nodes, candidate, buildings)
    if (candidateBuildingId !== ownBuildingId) {
      return { ok: false, reason: 'cross_building', targetId }
    }
    current = candidate
    if (!current.instanceOf) break
    const inner = {
      rotationDeg: normalizeAngleDeg(current.instanceOf.rotationDeg ?? 0),
      mirrorAxis: current.instanceOf.mirrorAxis ?? 'none',
    }
    composed = composeLevelInstanceTransform(inner, composed)
    targetId = current.instanceOf.prototype.target
  }

  return {
    ok: true,
    prototype: current,
    rotationDeg: composed.rotationDeg,
    mirrorAxis: composed.mirrorAxis,
  }
}

/** Resolve a linked level to its valid same-building root prototype and composed transform, or `null`. */
export function resolveLinkedLevelPrototype(
  nodes: Readonly<Record<string, AnyNode>>,
  level: LevelNode,
): ResolvedLinkedLevelPrototype | null {
  const inspected = inspectLinkedLevelPrototype(nodes, level)
  if (!inspected?.ok) return null
  return {
    prototype: inspected.prototype,
    rotationDeg: inspected.rotationDeg,
    mirrorAxis: inspected.mirrorAxis,
  }
}

/**
 * Find every surviving linked `LevelNode` (outside `deletedIds`) whose `instanceOf` chain
 * depends directly or transitively on any ID in `deletedIds`.
 */
export function findSurvivingLinkedDependents(
  nodes: Readonly<Record<string, AnyNode>>,
  deletedIds: ReadonlySet<string>,
): LevelNode[] {
  const dependents: LevelNode[] = []
  for (const candidate of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    if (deletedIds.has(candidate.id) || !candidate.instanceOf) continue
    const seen = new Set<string>([candidate.id])
    let targetId: string | undefined = candidate.instanceOf.prototype.target
    while (targetId) {
      if (deletedIds.has(targetId)) {
        dependents.push(candidate)
        break
      }
      if (seen.has(targetId)) break
      seen.add(targetId)
      const target: AnyNode | undefined = nodes[targetId]
      targetId = isNode(target, LevelNode) ? target.instanceOf?.prototype.target : undefined
    }
  }
  return dependents
}
