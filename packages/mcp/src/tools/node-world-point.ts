import {
  downspoutMount,
  type GeometryContext,
  getFenceCenterlineFrameAt,
  getWallCurveFrameAt,
  hasNativeTrait,
  heightAt,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
  isRidgeVent,
  type MeasurementFeature,
  measurementCentroid,
  nodeRegistry,
  outletPosition,
  persistedTerrainFieldOf,
  rampBounds,
  resolveGutterFrameEaveY,
  resolveGutterOutletById,
  terrainBreakFacts,
  tileFieldOf,
  type WorldPoses,
  worldPoses,
} from '@pascal-app/core'
import type { Vec3 } from '@pascal-app/core/agent-operations'
import { frame, transformPoint } from '@pascal-app/core/procedural-items'
import {
  ANY_NODE_KINDS,
  type AnyNode,
  type AnyNodeId,
  type WallNode,
} from '@pascal-app/core/schema'

type Nodes = Readonly<Record<string, AnyNode>>
/**
 * What a measurement reads: the poses resolved once over its scene, and that scene with every
 * `children`-only link written into `parentId` (`poses.nodes`), as the hooks it calls read it.
 */
type Scene = { nodes: Nodes; poses: WorldPoses }

function isVec3(value: unknown): value is Vec3 {
  return (
    Array.isArray(value) &&
    value.length >= 3 &&
    value.slice(0, 3).every((v) => typeof v === 'number' && Number.isFinite(v))
  )
}

function boundsCentre(points: readonly Vec3[]): Vec3 | null {
  if (points.length === 0) return null
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  for (const p of points) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, p[i]!)
      max[i] = Math.max(max[i]!, p[i]!)
    }
  }
  return [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]
}

/** Area centroid of a plan polygon at height `y`; the vertex average when degenerate. */
function polygonCentre(polygon: unknown, y: number): Vec3 | null {
  if (!Array.isArray(polygon) || polygon.length === 0) return null
  const points = (polygon as Array<[number, number]>).map(([x, z]) => [x, y, z] as Vec3)
  const centroid = measurementCentroid(points)
  if (centroid) return centroid
  let cx = 0
  let cz = 0
  for (const [x, , z] of points) {
    cx += x
    cz += z
  }
  return [cx / points.length, y, cz / points.length]
}

type FeatureReference = {
  nodeId: string
  featureId: string
  parameters?: Record<string, string | number | boolean>
}

function geometryContext(node: AnyNode, { nodes }: Scene): GeometryContext {
  const lookup = (id: string) => nodes[id]
  const childIds = (n: AnyNode) =>
    'children' in n && Array.isArray(n.children) ? (n.children as string[]) : []
  const parent = node.parentId ? (lookup(node.parentId) ?? null) : null
  return {
    resolve: (<N = AnyNode>(id: AnyNodeId) =>
      lookup(id) as N | undefined) as GeometryContext['resolve'],
    parent,
    children: childIds(node)
      .map(lookup)
      .filter((child): child is AnyNode => child !== undefined),
    siblings: parent
      ? childIds(parent)
          .map(lookup)
          .filter((s): s is AnyNode => s !== undefined && s.type === node.type)
      : [],
    sceneNodes: nodes,
  }
}

/** The point at parameter `t` (default 0.5) along a feature, by arc length. */
function featurePoint(feature: MeasurementFeature, reference: FeatureReference): Vec3 | null {
  const t = typeof reference.parameters?.t === 'number' ? reference.parameters.t : 0.5
  const geometry = feature.geometry
  if (geometry.kind === 'point') return geometry.point
  const points = geometry.kind === 'segment' ? [geometry.start, geometry.end] : geometry.points
  const closed =
    geometry.kind === 'polygon' || (geometry.kind === 'path' && geometry.closed === true)
  if (points.length === 0) return null
  const count = closed ? points.length : points.length - 1
  const lengths = Array.from({ length: Math.max(0, count) }, (_, i) => {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
  })
  const total = lengths.reduce((sum, length) => sum + length, 0)
  if (total <= 1e-9) return points[0]!
  let remaining = Math.max(0, Math.min(1, t)) * total
  for (let i = 0; i < count; i++) {
    const length = lengths[i]!
    if (remaining <= length || i === count - 1) {
      const a = points[i]!
      const b = points[(i + 1) % points.length]!
      const u = length <= 1e-9 ? 0 : remaining / length
      return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u]
    }
    remaining -= length
  }
  return points[points.length - 1]!
}

/**
 * A measurement or dimension anchor as the viewer resolves it: a tuple is a
 * free point; a feature anchor follows its referenced node through that kind's
 * registered measurement contribution, and falls back to its stored point when
 * the node or the contribution is missing (`fallback: true`).
 */
function resolveAnchor(anchor: unknown, scene: Scene): { point: Vec3; fallback: boolean } | null {
  if (isVec3(anchor)) return { point: anchor, fallback: false }
  const feature = anchor as { reference?: FeatureReference; fallback?: unknown } | null
  if (!(feature?.reference && isVec3(feature.fallback))) return null
  const reference = feature.reference
  const referenced = scene.nodes[reference.nodeId]
  const contribution = referenced ? nodeRegistry.forNode(referenced)?.measurement : undefined
  if (referenced && contribution) {
    const context = geometryContext(referenced, scene)
    const resolved =
      contribution.resolve?.(referenced as never, context, reference as never) ??
      contribution.features(referenced as never, context).find((c) => c.id === reference.featureId)
    const point = resolved ? featurePoint(resolved, reference) : null
    if (point) return { point, fallback: false }
  }
  return { point: feature.fallback, fallback: true }
}

type AnchorSet = { anchors: unknown[]; shape: 'points' | 'area' | 'volume'; extrusion?: Vec3 }

/** The anchors a measurement or construction dimension draws from. */
function anchorSet(node: AnyNode): AnchorSet | null {
  if (node.type === 'construction-dimension') return { anchors: node.anchors, shape: 'points' }
  if (node.type !== 'measurement') return null
  const m = node.measurement as {
    kind: string
    points?: unknown[]
    base?: unknown[]
    extrusion?: unknown
  }
  if (m.kind === 'distance' || m.kind === 'angle')
    return { anchors: m.points ?? [], shape: 'points' }
  if (m.kind === 'volume' && isVec3(m.extrusion)) {
    return { anchors: m.base ?? [], shape: 'volume', extrusion: m.extrusion }
  }
  return { anchors: m.base ?? [], shape: 'area' }
}

/** Centre of a measurement or dimension: its points' centre, a base's area centroid, a prism's centre. */
function anchorCentre(set: AnchorSet, scene: Scene): Vec3 | null {
  const points = set.anchors
    .map((anchor) => resolveAnchor(anchor, scene)?.point)
    .filter((p): p is Vec3 => p !== undefined)
  if (set.shape === 'points') return boundsCentre(points)
  const base = (measurementCentroid(points) as Vec3 | null) ?? boundsCentre(points)
  if (!base || set.shape === 'area' || !set.extrusion) return base
  return [
    base[0] + set.extrusion[0] / 2,
    base[1] + set.extrusion[1] / 2,
    base[2] + set.extrusion[2] / 2,
  ]
}

/**
 * Centre of the geometry a node stores in its own frame, before its transform:
 * mesh vertices, a segment, a path, a polygon or measurement anchors.
 */
function ownGeometryCentre(node: AnyNode, scene: Scene): Vec3 | null {
  const { nodes } = scene
  const n = node as Record<string, unknown>
  if (node.type === 'block') {
    return boundsCentre(node.topology.vertices.map((v) => v.position as Vec3))
  }
  if (node.type === 'ramp') {
    const bounds = rampBounds(node, true)
    const minY = Math.min(node.startHeight, node.endHeight) - node.thickness
    const maxY = Math.max(node.startHeight, node.endHeight) + node.retainingHeight
    return [(bounds.minX + bounds.maxX) / 2, (minY + maxY) / 2, (bounds.minZ + bounds.maxZ) / 2]
  }
  if (node.type === 'terrain-tile') {
    const field = tileFieldOf(node)
    if (!field) return null
    const x = field.origin[0] + ((field.cols - 1) * field.spacing) / 2
    const z = field.origin[1] + ((field.rows - 1) * field.spacing) / 2
    return [x, heightAt(field, x, z), z]
  }
  if (node.type === 'terrain-break') {
    const site = node.parentId ? nodes[node.parentId] : undefined
    const field = site?.type === 'site' ? persistedTerrainFieldOf(site, nodes) : null
    if (!field) return null
    const facts = terrainBreakFacts(node, field)
    const minY = Math.min(facts.left.minM, facts.right.minM)
    const maxY = Math.max(facts.left.maxM, facts.right.maxM)
    return boundsCentre(
      node.line.flatMap(([x, z]): Vec3[] => [
        [x, minY, z],
        [x, maxY, z],
      ]),
    )
  }
  if (node.type === 'imported-mesh') {
    const points: Vec3[] = []
    for (const primitive of node.primitives) {
      for (let i = 0; i + 2 < primitive.positions.length; i += 3) {
        points.push([
          primitive.positions[i]!,
          primitive.positions[i + 1]!,
          primitive.positions[i + 2]!,
        ])
      }
    }
    return boundsCentre(points)
  }
  if (isNativeSlab(node)) return polygonCentre(node.polygon, node.elevation ?? 0)
  if (node.type === 'site') return polygonCentre(node.polygon?.points, 0)
  if (Array.isArray(n.polygon)) return polygonCentre(n.polygon, 0)
  if (Array.isArray(n.start) && Array.isArray(n.end)) {
    const [x1, z1] = n.start as [number, number]
    const [x2, z2] = n.end as [number, number]
    return [(x1 + x2) / 2, 0, (z1 + z2) / 2]
  }
  if (Array.isArray(n.path)) return boundsCentre((n.path as unknown[]).filter(isVec3))
  const anchors = anchorSet(node)
  return anchors ? anchorCentre(anchors, scene) : null
}

const CORE_KINDS = ANY_NODE_KINDS

const FLOOR_LIFT_UNRESOLVED =
  'floor-lift-unresolved-headless: the viewer lifts this onto the slab or ground under it through a node definition this runtime has not registered; the point is on the level plane'

/**
 * The node on a level that carries `node`'s floor lift (itself or the host it
 * sits on), when only a definition this runtime lacks can tell it: a plugin's,
 * or the robot's, whose footprint comes from its description file.
 */
function unresolvedFloorLiftHost(node: AnyNode, { nodes }: Scene): AnyNode | undefined {
  const seen = new Set<string>()
  let current: AnyNode | undefined = node
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    const parent: AnyNode | undefined = current.parentId ? nodes[current.parentId] : undefined
    if (parent?.type === 'level') {
      if (nodeRegistry.forNode(current)) return undefined
      const unresolved =
        current.type === 'robot' || (!CORE_KINDS.has(current.type) && 'position' in current)
      return unresolved ? current : undefined
    }
    current = parent
  }
  return undefined
}

/**
 * Why a node's point is not where its renderer draws it: kinds whose renderer
 * derives the pose from data this resolver does not model, and floor lifts
 * owned by definitions not registered here. The point is then the stored
 * placement in its host's frame.
 */
function approximationReason(node: AnyNode, scene: Scene): string | undefined {
  if (unresolvedFloorLiftHost(node, scene)) return FLOOR_LIFT_UNRESOLVED
  const anchors = anchorSet(node)
  if (anchors?.anchors.some((anchor) => resolveAnchor(anchor, scene)?.fallback)) {
    return 'anchor-fallback: an anchor follows a referenced node whose measurement features are not registered here (or the node is gone); its stored fallback point is used'
  }
  const parent = node.parentId ? scene.nodes[node.parentId] : undefined
  switch (node.type) {
    case 'downspout':
      if (drainPoint(node, scene)) return
      return 'No mounted outlet, using the host placement'
    case 'gutter':
      if (drainPoint(node, scene)) return
      return 'rendered at the roof segment eave height, not its stored height'
    case 'roof-vent':
      if (!isRidgeVent(node)) return
      return 'rendered along its roof segment ridge; the point is its stored placement'
    case 'fence':
      return 'floor-lift-unresolved-headless: the fence renderer lifts it onto its host slab or the ground; the point is on the level plane'
    case 'solar-panel':
    case 'skylight':
      return parent?.type === 'roof-segment'
        ? 'roof-surface: the viewer seats it on the finished outer roof surface (deck and shingles); the point is on the structural roof surface'
        : undefined
    case 'door':
    case 'window':
      if (!hasNativeTrait(node, 'wallCut')) return
      if (node.roofSegmentId || (isNativeWindow(node) && node.dormerId)) {
        return 'hosted on a roof-segment or dormer wall face; the point ignores the face frame'
      }
      return undefined
    case 'lean-to-extension':
      return isNativeWall(parent)
        ? 'placed along its host wall centreline; the point uses a straight wall frame'
        : undefined
    default:
      return undefined
  }
}

/**
 * A wall's centreline midpoint (mid-arc on a curved wall) at its base, in the wall's own frame:
 * origin at `start`, +X along the chord.
 */
function wallMidpoint(wall: WallNode): Vec3 {
  const { point } = getWallCurveFrameAt(wall, 0.5)
  const dx = point.x - wall.start[0]
  const dz = point.y - wall.start[1]
  const along = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
  const c = Math.cos(along)
  const s = Math.sin(along)
  return [dx * c + dz * s, 0, dz * c - dx * s]
}

/**
 * The centre of the geometry a node stores in its own frame (`worldPose`), or null when it
 * stores none: a wall's or fence's centreline midpoint at its base, otherwise
 * `ownGeometryCentre`.
 */
function ownReferencePoint(node: AnyNode, scene: Scene): Vec3 | null {
  if (isNativeWall(node)) return wallMidpoint(node)
  if (node.type === 'fence') {
    // Arc or spline midpoint on the level plane; its lift is flagged.
    const { point } = getFenceCenterlineFrameAt(node, 0.5)
    return [point.x, 0, point.y]
  }
  return ownGeometryCentre(node, scene)
}

function childIdsOf(id: string, nodes: Nodes): string[] {
  const node = nodes[id]
  const ids = new Set<string>()
  if (node && 'children' in node && Array.isArray(node.children)) {
    for (const child of node.children as unknown[]) {
      const childId = typeof child === 'string' ? child : (child as { id?: unknown } | null)?.id
      if (typeof childId === 'string') ids.add(childId)
    }
  }
  if (node?.type === 'unit') for (const member of node.members) ids.add(member)
  for (const candidate of Object.values(nodes)) {
    if (candidate.parentId === id) ids.add(candidate.id)
  }
  return [...ids].filter((childId) => nodes[childId])
}

/**
 * World-space reference point of any node, in the frame the viewer renders
 * it in (core's `worldPose`):
 * - a positioned node: its origin (an item's or column's base, a door's or
 *   window's centre), inside its host's frame;
 * - a wall or fence: the midpoint of its centreline (arc or spline) at its base;
 * - a grid line: its midpoint;
 * - a slab, ceiling, zone or site: its polygon centroid on its own plane;
 * - a block or imported mesh: the centre of its vertex bounds;
 * - a path or measurement: the centre of its points;
 * - a level: the plan centre of its content on its base plane;
 * - another container (a unit, …): the centre of its descendants' points;
 *   with none, its origin, or its nearest posed ancestor's when it has no pose.
 * Gutter eaves and mounted outlets use the shared drainage geometry. Poses
 * that cannot be resolved headlessly carry an `approximate` reason.
 */
export type NodeWorldPoint = {
  point: Vec3
  /** Set when the renderer derives this kind's pose from data not modelled here. */
  approximate?: string
}

/**
 * `poses` resolves every pose a measurement reads over one unchanged `nodes`: pass one to share
 * it between the endpoints of a measurement.
 */
export function resolveNodeWorldPoint(
  id: string,
  nodes: Nodes,
  poses: WorldPoses = worldPoses(nodes),
): NodeWorldPoint | null {
  const scene = { nodes: poses.nodes, poses }
  const point = worldPoint(id, scene, 0)
  if (!point) return null
  const approximate = approximationReason(scene.nodes[id]!, scene)
  return approximate ? { point, approximate } : { point }
}

function drainPoint(
  node: Extract<AnyNode, { type: 'gutter' | 'downspout' }>,
  { nodes, poses }: Scene,
): Vec3 | null {
  const segment = node.parentId ? nodes[node.parentId] : undefined
  if (segment?.type !== 'roof-segment') return null
  const pose = poses.pose(segment.id)
  if (!pose) return null
  if (node.type === 'gutter')
    return transformPoint(pose, [
      node.position[0],
      resolveGutterFrameEaveY(node, segment, nodes),
      node.position[2],
    ])
  const { gutterId, outletId } = downspoutMount(node)
  const gutter = gutterId ? nodes[gutterId] : undefined
  if (gutter?.type !== 'gutter' || gutter.parentId !== segment.id) return null
  const outlet = resolveGutterOutletById(gutter, outletId)
  return outlet
    ? transformPoint(
        pose,
        outletPosition(gutter, segment, outlet, resolveGutterFrameEaveY(gutter, segment, nodes)),
      )
    : null
}

function worldPoint(id: string, scene: Scene, depth: number): Vec3 | null {
  const { nodes, poses } = scene
  const node = nodes[id]
  if (!node || depth > 32) return null
  if (node.type === 'downspout' || node.type === 'gutter') {
    const point = drainPoint(node, scene)
    if (point) return point
  }
  const pose = poses.pose(id)
  if (pose) {
    if (node.type === 'level') return transformPoint(pose, levelPlanCentre(id, scene))
    const local = ownReferencePoint(node, scene)
    if (local) return transformPoint(pose, local)
    if (isVec3((node as { position?: unknown }).position)) return pose.position
  }
  const points = childIdsOf(id, nodes)
    .map((childId) => worldPoint(childId, scene, depth + 1))
    .filter((p): p is Vec3 => p !== null)
  if (points.length > 0) return boundsCentre(points)
  return pose ? pose.position : ancestorOrigin(id, scene)
}

/**
 * Where a node with no pose of its own (a unit) stands: its nearest posed ancestor's origin, or
 * the site's.
 */
function ancestorOrigin(id: string, { nodes, poses }: Scene): Vec3 {
  const seen = new Set<string>([id])
  let parentId = nodes[id]?.parentId
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const pose = poses.pose(parentId)
    if (pose) return pose.position
    parentId = nodes[parentId]?.parentId
  }
  return [0, 0, 0]
}

/**
 * A level's plan centre on its base plane: the centre of its direct children's
 * level-local points. Read from their stored geometry and own transform only,
 * because resolving every wall's slab support makes a large level take seconds.
 */
function levelPlanCentre(levelId: string, scene: Scene): Vec3 {
  const points: Vec3[] = []
  for (const childId of childIdsOf(levelId, scene.nodes)) {
    const child = scene.nodes[childId]!
    const transform = child as { position?: unknown; rotation?: unknown }
    const position = isVec3(transform.position) ? transform.position : ([0, 0, 0] as Vec3)
    const rotation: Vec3 =
      typeof transform.rotation === 'number'
        ? [0, transform.rotation, 0]
        : isVec3(transform.rotation)
          ? transform.rotation
          : [0, 0, 0]
    const geometry = ownGeometryCentre(child, scene)
    if (geometry) points.push(transformPoint(frame(position, rotation), geometry))
    else if (isVec3(transform.position)) points.push(position)
  }
  const centre = boundsCentre(points)
  return centre ? [centre[0], 0, centre[2]] : [0, 0, 0]
}
