import {
  type ResolvedLinkedLevelPrototype,
  resolveLinkedLevelPrototype,
  transformLinkedLevelPoint,
} from '../lib/level-instance'
import { capabilityOf } from '../registry/registry'
import { roofFaceOf, roofFaceShapes } from '../registry/roofs'
import { levelById, queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, ItemNode, LevelNode, RoofNode } from '../schema'
import { getActiveRoofHeight } from '../schema'
import {
  hasNativeTrait,
  isNativeRoof,
  isNativeRoofSegment,
  isNativeWall,
} from '../schema/element-base-kinds'
import { planDatum } from './level-height'
import { coveredStoreyId, isRoofGeometry } from './roof-level'
import { boxAroundBoxes, type SceneViewBox } from './scene-box'
import { siteElementBox, siteLandBox } from './site-land-bounds'
import { EXPLODED_GAP, getLevelElevations } from './storey'

export { boxAroundBoxes, type SceneViewBox } from './scene-box'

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

/** A box with its plan corners put through `turn`: the box of the turned corners. */
function turnedBox(box: SceneViewBox, turn: (corner: Pt) => Pt, lift = 0): SceneViewBox {
  const corners = (
    [
      [box.min[0], box.min[2]],
      [box.max[0], box.min[2]],
      [box.max[0], box.max[2]],
      [box.min[0], box.max[2]],
    ] as Pt[]
  ).map(turn)
  return {
    min: [
      Math.min(...corners.map((c) => c[0])),
      box.min[1] + lift,
      Math.min(...corners.map((c) => c[1])),
    ],
    max: [
      Math.max(...corners.map((c) => c[0])),
      box.max[1] + lift,
      Math.max(...corners.map((c) => c[1])),
    ],
  }
}

/** A box of the building's frame, on the site. */
const placedBox = (box: SceneViewBox, at: Standing): SceneViewBox =>
  at === AT_ORIGIN ? box : turnedBox(box, (corner) => onSite(corner, at), at.y)

/** An item's box on the site, through the host it stands on; null on a host with no place of its own. */
export function itemBounds(
  nodes: Readonly<Record<string, AnyNode>>,
  item: ItemNode,
  elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>),
  baseOf = (levelId: string) => elevations.get(levelId)?.baseY ?? 0,
): SceneViewBox | null {
  const level = levelById(nodes, item.parentId)
  if (level) return placedBox(itemBox(item, baseOf(level.id)), standingOf(nodes, level.id))
  const pose = itemLevelPose(nodes, item, (id) => elevations.get(id)?.height ?? 2.5)
  return (
    pose &&
    placedBox(hostedItemBox(item, pose, baseOf(pose.levelId)), standingOf(nodes, pose.levelId))
  )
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
  if (target?.type === 'site') {
    const land = siteLandBox(target, nodes)
    const buildings = queryNodes(nodes, { type: 'building', parentId: target.id }).flatMap(
      (building) => sceneBounds(nodes, building, exploded) ?? [],
    )
    const boxes = [...(land ? [land] : []), ...buildings]
    if (boxes.length) return boxAroundBoxes(boxes)
  }
  const lot = target?.parentId ? nodes[target.parentId] : undefined
  if (target && lot?.type === 'site' && target.type !== 'building') {
    const element = siteElementBox(target, lot, nodes)
    if (element) return element
  }
  const placed = (box: SceneViewBox, levelId: string | null | undefined) =>
    placedBox(box, standingOf(nodes, levelId))
  const opening = openingOf(nodes, target)
  if (opening)
    return placed(openingBox(opening, baseOf(opening.wall.parentId)), opening.wall.parentId)
  const owner = levelById(nodes, target?.parentId)
  const item = target?.type === 'item' ? itemBounds(nodes, target, elevations, baseOf) : null
  if (item) return item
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
  /** Adds what stands on a level; what a linked level repeats goes through its `link`. */
  const frameOn = (node: AnyNode, level: LevelNode, link?: ResolvedLinkedLevelPrototype) => {
    const at = standingOf(nodes, level.id)
    const inLevel = (point: Pt): Pt =>
      link
        ? transformLinkedLevelPoint(point[0], point[1], link.rotationDeg, link.mirrorAxis)
        : point
    const outline = (points: readonly (readonly number[])[]) =>
      outlines.push({
        points: points.map((point) => onSite(inLevel(point as Pt), at)),
        levelId: level.id,
      })
    const hold = (box: SceneViewBox, roof: boolean) =>
      (roof ? roofs : held).push(placedBox(link ? turnedBox(box, inLevel) : box, at))
    if (isNativeWall(node)) outline([node.start, node.end])
    else if (node?.type === 'zone' && target?.id === node.id) outline(node.polygon)
    else if (node?.type === 'item') hold(itemBox(node, baseOf(level.id)), isRoofGeometry(node))
    else if (node.type.includes(':')) upToStoreyTop(level.id, at)
    else {
      const box = levelChildBox(nodes, node, baseOf(level.id))
      if (box) hold(box, isNativeRoof(node))
      if (isNativeRoof(node) && (node.children ?? []).some(unreadFace)) upToStoreyTop(level.id, at)
    }
  }
  const levelInTarget = (level: LevelNode) =>
    !target ||
    target.id === level.id ||
    level.id === coveredByTarget ||
    (target.type === 'building' && level.parentId === target.id)
  for (const node of Object.values(nodes)) {
    const level = levelById(nodes, node.parentId)
    if (level && (target?.id === node.id || levelInTarget(level))) frameOn(node, level)
  }
  const repeated = new Map<string, AnyNode[]>()
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    const link =
      level.instanceOf && levelInTarget(level) && resolveLinkedLevelPrototype(nodes, level)
    if (!link) continue
    const { id } = link.prototype
    if (!repeated.has(id)) repeated.set(id, queryNodes(nodes, { parentId: id }))
    for (const node of repeated.get(id)!) frameOn(node, level, link)
  }
  const upTo = (box: SceneViewBox): SceneViewBox =>
    pluginTop > box.max[1] ? { min: box.min, max: [box.max[0], pluginTop, box.max[2]] } : box
  if (!outlines.length && (held.length || roofs.length))
    return upTo(boxAroundBoxes([...held, ...roofs]))
  if (!outlines.length) {
    const site = target ? undefined : queryNodes(nodes, { type: 'site' })[0]
    return site?.type === 'site' ? siteLandBox(site, nodes) : null
  }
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
  return upTo(boxAroundBoxes([{ min, max }, ...roofs]))
}
