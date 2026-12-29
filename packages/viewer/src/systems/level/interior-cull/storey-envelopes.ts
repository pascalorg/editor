import {
  type AnyNode,
  type AnyNodeId,
  containsPoint,
  findLevelAncestorId,
  isOutdoorRoom,
  type MultiPolygon,
  resolveLinkedLevelPrototype,
  sceneRegistry,
  transformLinkedLevelPoint,
  type ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import {
  EXTERIOR_GLASS_CULL_HULL_ENTER_M,
  OPENING_GLASS_MIRROR_END_M,
} from '../../../lib/daylight/material-hooks'
import { inverseTransformLinkedLevelPoint } from '../cutaway-cover-cache'
import { levelInverse } from '../storey-plan-frame'
import {
  declaredMaxExtent,
  INDOOR_FURNISHINGS,
  INTERIOR_CULL_NODE_TYPES,
  PROTECTED_EXTERIOR_ROLES,
} from './furnishings'
import { getLevelCullMetadata, isOpenOrOutdoorZone, OUTDOOR_ZONE_RE } from './level-metadata'
import { resolveNodeLevelXZ } from './level-position'
import { INTERIOR_CULL_MAX_EXTENT_M } from './thresholds'

// The presentation pass owns visibility only. The storey root remains a collision
// target and the template's authored layer mask is independent of every eye.
const INTERIOR_RADIUS = 26

const storeyDrawBounds = new THREE.Box3()

/** Both loose and linked draws use distance to the nearest point of their world bounds. */
export function storeyInteriorVisible(
  radius: number,
  bounds: THREE.Box3,
  eye: THREE.Vector3,
  world?: THREE.Matrix4,
) {
  if (radius < 0) return false
  if (radius === Infinity) return true
  const box = world ? storeyDrawBounds.copy(bounds).applyMatrix4(world) : bounds
  return box.distanceToPoint(eye) <= radius
}

const ATRIUM = /atrium|lobby|gallery|galerie|coursive|escalator well|lift hall/i
// Enclosed reception galleries can contain ordinary furniture. Open galleries
// and explicitly authored architectural roles are protected separately.
const PROTECTED_SPACE = /atrium|helipad|escalator|elevator|diagrid/i

function envelopeFor(levelId: string, nodes: Readonly<Record<string, AnyNode>>) {
  const meta = getLevelCullMetadata(nodes)
  let envelope = meta.envelopes.get(levelId)
  if (envelope) return envelope
  const rooms: MultiPolygon = []
  const publicSpaces: MultiPolygon = []
  const exterior: MultiPolygon = []
  const shafts: MultiPolygon = []
  for (const id of meta.zones.get(levelId) ?? []) {
    const zone = nodes[id] as ZoneNode
    const polygon = { outer: zone.polygon, holes: zone.holes ?? [] }
    const name = zone.name ?? ''
    if (isOutdoorRoom(zone) || OUTDOOR_ZONE_RE.test(name) || zone.metadata?.role === 'outdoor')
      exterior.push(polygon)
    else if (PROTECTED_SPACE.test(name) || (zone.enclosureStatus === 'open' && ATRIUM.test(name))) {
      publicSpaces.push(polygon)
      if (/atrium/i.test(name)) shafts.push(polygon)
    } else if (zone.enclosureStatus === 'enclosed' && !isOpenOrOutdoorZone(zone))
      rooms.push(polygon)
    else exterior.push(polygon)
  }
  // Keep the outside hull separate from the enclosure used for atrium containment.
  // A slab can reach the glass beyond a room label, including on a linked prototype.
  const hull = new THREE.Box3()
  const point = new THREE.Vector3()
  for (const polygons of [
    meta.enclosures.get(levelId),
    meta.upperSlabCoverByLevelId.get(levelId),
    publicSpaces,
  ]) {
    for (const { outer } of polygons ?? [])
      for (const [x, z] of outer) hull.expandByPoint(point.set(x, 0, z))
  }
  envelope = { hull, rooms, publicSpaces, exterior, shafts, props: new WeakMap() }
  meta.envelopes.set(levelId, envelope)
  return envelope
}

/** A conservative semantic gate. Never infer that a procedural facade, an
 * escalator, or an outdoor object is furniture from its size or material. */
export function isEnvelopeProp(
  node: AnyNode | undefined,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  if (!node || !INTERIOR_CULL_NODE_TYPES.has(node.type)) return false
  const { rooms, publicSpaces, exterior, props } = envelopeFor(levelId, nodes)
  const known = props.get(node)
  if (known !== undefined) return known
  const role = node.metadata?.role
  const explicit = role === 'furniture' || role === 'prop' || role === 'decor'
  const name = node.name ?? ''
  const candidate =
    !(node as { transversal?: boolean }).transversal &&
    (node.type !== 'item' || explicit || INDOOR_FURNISHINGS.has(node.asset.category)) &&
    (node.type !== 'procedural-item' || explicit) &&
    !(typeof role === 'string' && PROTECTED_EXTERIOR_ROLES.has(role)) &&
    !PROTECTED_SPACE.test(name) &&
    !OUTDOOR_ZONE_RE.test(name) &&
    declaredMaxExtent(node) <= INTERIOR_CULL_MAX_EXTENT_M &&
    findLevelAncestorId(node.id as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>) === levelId
  const position = candidate && resolveNodeLevelXZ(node, levelId, nodes)
  let admitted = false
  if (position) {
    const point: [number, number] = [position[0], position[1]]
    const meta = getLevelCullMetadata(nodes)
    admitted =
      !containsPoint(exterior, point) &&
      !containsPoint(publicSpaces, point) &&
      (containsPoint(rooms, point) ||
        // An indoor foyer may sit between the room label and the gallery.
        // Require an authored plate under the owner, never a site or deck.
        (containsPoint(meta.upperSlabCoverByLevelId.get(levelId) ?? [], point) &&
          (containsPoint(meta.ceilingEnclosures.get(levelId) ?? [], point) ||
            (rooms.length > 0 && /\bfoyer\b/i.test(name)))))
  }
  props.set(node, admitted)
  return admitted
}

/** Per physical storey, -1 rejects the indoor draw list, Infinity reveals it,
 * and a finite radius tests its world-space bounds. Missing building frames
 * (e.g. partial mounts) keep the existing independent geometric proofs. */
export function planStoreyInteriors(
  eye: THREE.Vector3,
  nodes: Readonly<Record<string, AnyNode>>,
  walkthrough: boolean,
) {
  const meta = getLevelCullMetadata(nodes)
  const plan = new Map<string, number>()
  const local = new THREE.Vector3()
  for (const levels of meta.siblingsByScope.values()) {
    const buildingId = meta.buildingByLevelId.get(levels[0]!.id)
    if (!buildingId || !sceneRegistry.nodes.get(buildingId)?.visible) continue
    let active = -1
    let hasRooms = false
    let inside = false
    // Atrium shafts can be labelled on the lobby alone. An open slab void
    // above it still belongs to the building, even without a floor at the eye.
    let inShaft = false
    for (const [index, level] of levels.entries()) {
      const root = sceneRegistry.nodes.get(level.id)
      if (!root?.visible) continue
      const resolved = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
      const id = resolved?.prototype.id ?? level.id
      const envelope = envelopeFor(id, nodes)
      hasRooms ||=
        !!envelope.rooms.length ||
        (meta.ceilingEnclosures.has(id) && meta.upperSlabCoverByLevelId.has(id))
      root.updateWorldMatrix(true, false)
      const inverse = levelInverse(root)
      if (!inverse) continue
      local.copy(eye).applyMatrix4(inverse)
      const here = local.y >= 0 && local.y < (meta.heights.get(level.id) ?? level.height ?? 0)
      if (!here && (!envelope.shafts.length || local.y < 0)) continue
      const point: [number, number] = resolved
        ? inverseTransformLinkedLevelPoint(
            local.x,
            local.z,
            resolved.rotationDeg,
            resolved.mirrorAxis,
          )
        : [local.x, local.z]
      inShaft ||= containsPoint(envelope.shafts, point)
      if (!here) continue
      active = index
      // An atrium label below cannot extend out through a setback facade.
      // Keep voids between the enclosing walls, including concave floor plates.
      const limits = meta.enclosureBounds.get(id)
      const projectedShaft =
        inShaft &&
        (!limits ||
          (point[0] >= limits.minX &&
            point[0] <= limits.maxX &&
            point[1] >= limits.minZ &&
            point[1] <= limits.maxZ))
      inside =
        !containsPoint(envelope.exterior, point) &&
        (projectedShaft ||
          containsPoint(envelope.rooms, point) ||
          containsPoint(envelope.publicSpaces, point) ||
          containsPoint(meta.ceilingEnclosures.get(id) ?? [], point))
    }
    if (!hasRooms) continue
    for (const [index, level] of levels.entries()) {
      if (inside) {
        const near = Math.abs(index - active) <= 1
        plan.set(level.id, near ? (walkthrough ? INTERIOR_RADIUS : Infinity) : -1)
        continue
      }
      const root = sceneRegistry.nodes.get(level.id)
      const inverse = root?.visible && levelInverse(root)
      if (!inverse) continue
      const resolved = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
      const { hull } = envelopeFor(resolved?.prototype.id ?? level.id, nodes)
      if (hull.isEmpty()) continue

      // Clamp in the prototype frame, then measure in metres. A world AABB
      // would keep furniture alive far beyond a rotated or mirrored facade.
      local.copy(eye).applyMatrix4(inverse)
      const y = THREE.MathUtils.clamp(local.y, 0, meta.heights.get(level.id) ?? level.height ?? 0)
      if (resolved) {
        const { rotationDeg, mirrorAxis } = resolved
        const [x, z] = inverseTransformLinkedLevelPoint(local.x, local.z, rotationDeg, mirrorAxis)
        local.set(x, 0, z).clamp(hull.min, hull.max)
        const [px, pz] = transformLinkedLevelPoint(local.x, local.z, rotationDeg, mirrorAxis)
        local.set(px, y, pz)
      } else {
        local.clamp(hull.min, hull.max).y = y
      }
      const hullDist = local.applyMatrix4(root.matrixWorld).distanceTo(eye)
      // Include a full room depth beyond the last point of transmitting glass.
      plan.set(
        level.id,
        hullDist >= EXTERIOR_GLASS_CULL_HULL_ENTER_M ? -1 : OPENING_GLASS_MIRROR_END_M + 14,
      )
    }
  }
  return plan
}
