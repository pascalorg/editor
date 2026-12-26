import { capabilityOf } from '../registry/registry'
import { roofFaceOf, roofFaceShapes } from '../registry/roofs'
import { levelById } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, ItemNode, RoofNode } from '../schema'
import { getActiveRoofHeight } from '../schema'
import {
  hasNativeTrait,
  isNativeRoof,
  isNativeRoofSegment,
  isNativeWall,
} from '../schema/element-base-kinds'
import { planDatum } from './level-height'
import { coveredStoreyId, isRoofGeometry } from './roof-level'
import { EXPLODED_GAP, getLevelElevations } from './storey'

export type SceneViewBox = { min: [number, number, number]; max: [number, number, number] }
type Pt = [number, number]
type V3 = [number, number, number]

/** A door or a window and the wall it is in, when the target is one. */
export function openingOf(nodes: Readonly<Record<string, AnyNode>>, target: AnyNode | undefined) {
  if (!hasNativeTrait(target, 'wallCut')) return null
  const wall = nodes[target.wallId ?? target.parentId ?? '']
  return isNativeWall(wall) && !target.roofSegmentId ? { opening: target, wall } : null
}

/**
 * An opening's box, at detail scale: along its wall, centred at its height on the storey,
 * as deep as the wall.
 */
function openingBox(
  { opening, wall }: NonNullable<ReturnType<typeof openingOf>>,
  baseY: number,
): SceneViewBox {
  const [dx, dz] = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
  const length = Math.hypot(dx, dz) || 1
  const [ux, uz] = [dx / length, dz / length]
  const [nx, nz] = [-uz, ux]
  const along = opening.position[0]!
  const [cx, cz] = [wall.start[0] + ux * along, wall.start[1] + uz * along]
  const [half, depth] = [opening.width / 2, (wall.thickness ?? 0.2) / 2]
  const xs = [-1, 1].flatMap((a) => [-1, 1].map((n) => cx + ux * half * a + nx * depth * n))
  const zs = [-1, 1].flatMap((a) => [-1, 1].map((n) => cz + uz * half * a + nz * depth * n))
  const y = baseY + opening.position[1]!
  return {
    min: [Math.min(...xs), y - opening.height / 2, Math.min(...zs)],
    max: [Math.max(...xs), y + opening.height / 2, Math.max(...zs)],
  }
}

/** An item standing on a floor, by its asset's dimensions and its turn. */
function itemBox(item: ItemNode, baseY: number): SceneViewBox {
  const [w, h, d] = item.asset.dimensions
  const turn = item.rotation?.[1] ?? 0
  const [c, s] = [Math.abs(Math.cos(turn)), Math.abs(Math.sin(turn))]
  const [hx, hz] = [(w * c + d * s) / 2, (w * s + d * c) / 2]
  const [x, y, z] = item.position
  return { min: [x - hx, baseY + y, z - hz], max: [x + hx, baseY + y + h, z + hz] }
}

/**
 * Where an item stands in its level's frame, through the host place_items gave it: on a level as
 * placed; on a wall along it and off its face (the wall's local +z is its left); under a ceiling at
 * the ceiling's height (its x and z are the level's); on another item in that item's turned frame.
 */
function itemLevelPose(
  nodes: Readonly<Record<string, AnyNode>>,
  item: ItemNode,
  storeyHeight: (levelId: string) => number,
): { x: number; y: number; z: number; yaw: number; levelId: string } | null {
  const parent = nodes[item.parentId ?? '']
  const [px, py, pz] = item.position
  const yaw = item.rotation?.[1] ?? 0
  const datum = planDatum(parent)
  if (datum) {
    const { levelId } = datum
    const height = datum.seat(
      nodes,
      () => 0,
      () => storeyHeight(levelId ?? ''),
    )
    return { x: px, y: height + py, z: pz, yaw, levelId: levelId ?? '' }
  }
  if (isNativeWall(parent)) {
    const [dx, dz] = [parent.end[0] - parent.start[0], parent.end[1] - parent.start[1]]
    const length = Math.hypot(dx, dz) || 1
    const [ux, uz] = [dx / length, dz / length]
    return {
      x: parent.start[0] + ux * px - uz * pz,
      y: py,
      z: parent.start[1] + uz * px + ux * pz,
      yaw,
      levelId: parent.parentId ?? '',
    }
  }
  if (parent?.type === 'item') {
    const host = itemLevelPose(nodes, parent, storeyHeight)
    if (!host) return null
    const [c, s] = [Math.cos(host.yaw), Math.sin(host.yaw)]
    return {
      x: host.x + c * px + s * pz,
      y: host.y + py,
      z: host.z - s * px + c * pz,
      yaw: host.yaw + yaw,
      levelId: host.levelId,
    }
  }
  return null
}

/** A hosted item's box: its footprint squared (any turn), its height from where it rests. */
function hostedItemBox(
  item: ItemNode,
  pose: { x: number; y: number; z: number },
  baseY: number,
): SceneViewBox {
  const [w, h, d] = item.asset.dimensions
  const half = Math.max(w, d) / 2
  return {
    min: [pose.x - half, baseY + pose.y, pose.z - half],
    max: [pose.x + half, baseY + pose.y + h, pose.z + half],
  }
}

/** A box of at least `least` metres tall, so a flat element still frames. */
const tall = (box: SceneViewBox, least: number): SceneViewBox =>
  box.max[1] - box.min[1] >= least
    ? box
    : { min: box.min, max: [box.max[0], box.min[1] + least, box.max[2]] }

/**
 * A roof's box: its segments' footprints and its faces' outlines (`capabilities.roofs`) in the
 * plan, from the roof's seat (its faces' lowest eave, theirs being their own heights) to the
 * highest peak. A roof holds no wall, so a roof, or the roof level it stands on, framed nothing.
 */
function roofBox(
  nodes: Readonly<Record<string, AnyNode>>,
  roof: RoofNode,
  baseY: number,
): SceneViewBox | null {
  const seat = baseY + roof.position[1]
  const turn = ([x, z]: Pt, angle: number): Pt => [
    x * Math.cos(angle) - z * Math.sin(angle),
    x * Math.sin(angle) + z * Math.cos(angle),
  ]
  const points: Pt[] = []
  let floor = Number.POSITIVE_INFINITY
  let peak = Number.NEGATIVE_INFINITY
  for (const face of roofFaceShapes(roof, nodes)) {
    points.push(...face.outline)
    floor = Math.min(floor, baseY + face.low)
    peak = Math.max(peak, baseY + face.high)
  }
  for (const id of roof.children ?? []) {
    const segment = nodes[id]
    if (!isNativeRoofSegment(segment)) continue
    floor = Math.min(floor, seat)
    for (const [sx, sz] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ] as const) {
      // The segment's corner in the roof, then the roof's in the plan: the inverse of the turns
      // the roof's geometry reads a plan point with.
      const [cx, cz] = turn([(sx * segment.width) / 2, (sz * segment.depth) / 2], -segment.rotation)
      const [px, pz] = turn([cx + segment.position[0], cz + segment.position[2]], -roof.rotation)
      points.push([px + roof.position[0], pz + roof.position[2]])
    }
    peak = Math.max(
      peak,
      seat,
      seat + segment.position[1] + segment.wallHeight + getActiveRoofHeight(segment),
    )
  }
  if (!points.length) return null
  return tall(
    {
      min: [Math.min(...points.map((p) => p[0])), floor, Math.min(...points.map((p) => p[1]))],
      max: [Math.max(...points.map((p) => p[0])), peak, Math.max(...points.map((p) => p[1]))],
    },
    0.3,
  )
}

/** What frames a node standing on a level: a site element, or a roof. */
function levelChildBox(
  nodes: Readonly<Record<string, AnyNode>>,
  node: AnyNode,
  baseY: number,
): SceneViewBox | null {
  if (isNativeRoof(node)) return roofBox(nodes, node, baseY)
  return capabilityOf(node, 'sceneBounds')?.(node, baseY, nodes) ?? null
}

/**
 * Where a building stands on its site. What is under a building (levels, walls, openings, roofs)
 * is drawn in the building's own frame, which the editor puts at the building's position and yaw:
 * a view planned in that frame alone looks at the site's origin, not at the building.
 */
type Standing = { x: number; y: number; z: number; yaw: number }
const AT_ORIGIN: Standing = { x: 0, y: 0, z: 0, yaw: 0 }

export function standingOf(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId?: string | null,
): Standing {
  const level = levelById(nodes, levelId)
  const building = level ? nodes[level.parentId ?? ''] : undefined
  if (building?.type !== 'building') return AT_ORIGIN
  const [x, y, z] = building.position
  return { x, y, z, yaw: building.rotation[1] ?? 0 }
}

/** A plan point of the building's frame, on the site: turned about the building's origin, then moved. */
export const onSite = ([px, pz]: Pt, at: Standing): Pt => [
  at.x + px * Math.cos(at.yaw) + pz * Math.sin(at.yaw),
  at.z - px * Math.sin(at.yaw) + pz * Math.cos(at.yaw),
]

/** A box of the building's frame, on the site: the box of its turned corners. */
function placedBox(box: SceneViewBox, at: Standing): SceneViewBox {
  if (at === AT_ORIGIN) return box
  const corners = (
    [
      [box.min[0], box.min[2]],
      [box.max[0], box.min[2]],
      [box.max[0], box.max[2]],
      [box.min[0], box.max[2]],
    ] as Pt[]
  ).map((corner) => onSite(corner, at))
  return {
    min: [
      Math.min(...corners.map((c) => c[0])),
      box.min[1] + at.y,
      Math.min(...corners.map((c) => c[1])),
    ],
    max: [
      Math.max(...corners.map((c) => c[0])),
      box.max[1] + at.y,
      Math.max(...corners.map((c) => c[1])),
    ],
  }
}

/**
 * What a view frames: the walls of the target (a building, a level, a wall) or a zone's outline,
 * each at its storey's height, and the roofs over them up to their peaks; every storey by default.
 * Plan guides never count: an imported plan is drawn much larger than its building.
 */
export function sceneBounds(
  nodes: Readonly<Record<string, AnyNode>>,
  target: AnyNode | undefined,
  exploded = false,
): SceneViewBox | null {
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const baseOf = (levelId: string | null | undefined) => {
    const level = levelId ? elevations.get(levelId) : undefined
    return (level?.baseY ?? 0) + (exploded ? (level?.ordinal ?? 0) * EXPLODED_GAP : 0)
  }
  const placed = (box: SceneViewBox, levelId: string | null | undefined) =>
    placedBox(box, standingOf(nodes, levelId))
  const opening = openingOf(nodes, target)
  if (opening)
    return placed(openingBox(opening, baseOf(opening.wall.parentId)), opening.wall.parentId)
  const owner = levelById(nodes, target?.parentId)
  if (target?.type === 'item') {
    if (owner) return placed(itemBox(target, baseOf(target.parentId)), target.parentId)
    const pose = itemLevelPose(nodes, target, (id) => elevations.get(id)?.height ?? 2.5)
    if (pose) return placed(hostedItemBox(target, pose, baseOf(pose.levelId)), pose.levelId)
  }
  const unreadFace = (id: string) => {
    const child = nodes[id]
    return !!child?.type.includes(':') && !roofFaceOf(child)
  }
  // A roof holding faces this runtime cannot read (their plugin not registered here) frames the
  // storey it covers as well, up to its own level's top.
  const coveredByTarget =
    isNativeRoof(target) && (target.children ?? []).some(unreadFace)
      ? coveredStoreyId(nodes, target)
      : null
  const site = target && owner ? levelChildBox(nodes, target, baseOf(target.parentId)) : null
  if (site && !coveredByTarget) return placed(site, target!.parentId)
  const outlines: { points: Pt[]; levelId: string }[] = []
  // With no walls yet, what the level holds frames it: furniture placed from a plan before the
  // walls are built, a site with its paving and fences. The roofs frame with the walls, and so does
  // a plugin's node (a roof plane), whose shape core cannot read: up to its storey's top. A roof's
  // faces are read through their kind (`capabilities.roofs`); a plugin's this runtime has not
  // registered frames as one on the level would.
  const held: SceneViewBox[] = []
  const roofs: SceneViewBox[] = []
  let pluginTop = Number.NEGATIVE_INFINITY
  const upToStoreyTop = (levelId: string, at: { y: number }) => {
    const storey = elevations.get(levelId)
    if (storey) pluginTop = Math.max(pluginTop, baseOf(levelId) + storey.height + at.y)
  }
  for (const node of Object.values(nodes)) {
    const level = levelById(nodes, node.parentId)
    if (!level) continue
    const inTarget =
      !target ||
      target.id === node.id ||
      target.id === level.id ||
      level.id === coveredByTarget ||
      (target?.type === 'building' && level.parentId === target.id)
    if (!inTarget) continue
    const at = standingOf(nodes, level.id)
    const space = node?.type === 'zone' ? node : undefined
    if (isNativeWall(node))
      outlines.push({
        points: [node.start, node.end].map((point) => onSite(point as Pt, at)),
        levelId: level.id,
      })
    else if (space && target?.id === node.id)
      outlines.push({
        points: (space.polygon as Pt[]).map((point) => onSite(point, at)),
        levelId: level.id,
      })
    else if (node?.type === 'item')
      (isRoofGeometry(node) ? roofs : held).push(placedBox(itemBox(node, baseOf(level.id)), at))
    else if (node.type.includes(':')) upToStoreyTop(level.id, at)
    else {
      const box = levelChildBox(nodes, node, baseOf(level.id))
      if (box) (isNativeRoof(node) ? roofs : held).push(placedBox(box, at))
      if (isNativeRoof(node) && (node.children ?? []).some(unreadFace)) upToStoreyTop(level.id, at)
    }
  }
  const upTo = (box: SceneViewBox): SceneViewBox =>
    pluginTop > box.max[1] ? { min: box.min, max: [box.max[0], pluginTop, box.max[2]] } : box
  if (!outlines.length && (held.length || roofs.length)) return upTo(union([...held, ...roofs]))
  if (!outlines.length) return null
  const min: V3 = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
  const max: V3 = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
  for (const { points, levelId } of outlines) {
    const storey = elevations.get(levelId) ?? { baseY: 0, height: 3 }
    const lift = standingOf(nodes, levelId).y
    min[1] = Math.min(min[1], baseOf(levelId) + lift)
    max[1] = Math.max(max[1], baseOf(levelId) + storey.height + lift)
    for (const [x, z] of points) {
      min[0] = Math.min(min[0], x)
      max[0] = Math.max(max[0], x)
      min[2] = Math.min(min[2], z)
      max[2] = Math.max(max[2], z)
    }
  }
  return upTo(union([{ min, max }, ...roofs]))
}

/** The box around boxes. */
function union(boxes: SceneViewBox[]): SceneViewBox {
  return {
    min: [0, 1, 2].map((axis) => Math.min(...boxes.map((box) => box.min[axis]!))) as V3,
    max: [0, 1, 2].map((axis) => Math.max(...boxes.map((box) => box.max[axis]!))) as V3,
  }
}
