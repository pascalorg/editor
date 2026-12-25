import {
  type AnyNode,
  evaluateSurface,
  openingHostCoordinates,
  openingHostFeatures,
  openingHostFields,
  openingHostFrame,
  type PlacementDefinition,
  placementSurface,
  relativeSurfaceFrame,
  roofSurfaceFeatureAt,
  surfaceBoundary,
  surfaceCoordinates,
  surfaceFeatures,
  surfacePlanContains,
  surfacePlanElevation,
  surfaceRegionContainsPoint,
  worldPoses,
} from '@pascal-app/core'
import { frame } from '@pascal-app/core/procedural-items'

type Vec3 = [number, number, number]
type Nodes = Readonly<Record<string, AnyNode>>

/** The pointer in the authored world: along its ray in 3D, at a point in plan. */
export type PlacePointer = { origin: Vec3; direction: Vec3 } | { at: Vec3 }

/** Whether a pointer is where another was: in plan at the same point, in 3D on the same ray. */
export function isSamePointer(a: PlacePointer, b: PlacePointer): boolean {
  const apart = (from: Vec3, to: Vec3) => Math.hypot(...from.map((value, i) => value - to[i]!))
  if ('at' in a || 'at' in b) return 'at' in a && 'at' in b && apart(a.at, b.at) < 1e-3
  return apart(a.origin, b.origin) < 1e-3 && apart(a.direction, b.direction) < 1e-4
}

/** Where on a face something is: along it, up it, and how far off it. */
export type FaceReading = { u: number; v: number; across: number; away: number }

/** The face a stored node stands on, and where on it, in its host's own coordinates. */
export type HeldPlace = {
  hostId: string
  feature: string
  /** Its host's opening chart is used, not its surface chart. */
  opening: boolean
  side?: 'front' | 'back'
  u: number
  v: number
}

/** This far past the end of its face, or off it, the pointer has clearly left it. */
const LEAVES = 0.5
/** What stands on the very edge of its face is still on it. */
const EDGE = [
  [0, 0],
  [0.1, 0],
  [-0.1, 0],
  [0, 0.1],
  [0, -0.1],
]
/** This far to the other side of what it is in, the plan's pointer means that side. */
const OTHER_SIDE = 0.25

const dot = (a: readonly number[], b: readonly number[]) =>
  a.reduce((sum, value, i) => sum + value * b[i]!, 0)

function poseOf(id: string, nodes: Nodes) {
  return worldPoses(nodes, { explicitParents: true }).pose(id) ?? frame([0, 0, 0])
}
const within = (point: Vec3, pose: ReturnType<typeof frame>): Vec3 =>
  relativeSurfaceFrame(frame(point), pose).position

/** Where a pointer meets the plane through `point`, facing `normal`. */
export function pointerOnPlane(
  pointer: PlacePointer,
  point: readonly number[],
  normal: readonly number[],
): Vec3 | null {
  if ('at' in pointer) return pointer.at
  const facing = dot(normal, pointer.direction)
  if (Math.abs(facing) < 1e-6) return null
  const distance =
    dot(
      normal,
      point.map((value, i) => value - pointer.origin[i]!),
    ) / facing
  if (distance < 0) return null
  return pointer.origin.map((value, i) => value + distance * pointer.direction[i]!) as Vec3
}

function faceAt({ hostId, feature, opening }: HeldPlace, nodes: Nodes, u: number, v: number) {
  const host = nodes[hostId]!
  const get = (id: string) => nodes[id]
  return opening
    ? openingHostFrame(host, feature, u, v, get)
    : evaluateSurface(host, feature, u, v, get)
}

function coordinatesOn({ hostId, feature, opening }: HeldPlace, nodes: Nodes, point: Vec3) {
  const host = nodes[hostId]!
  if (opening) {
    const [u, v, across] = openingHostCoordinates(host, feature, point)
    return { u, v, across }
  }
  const { u, v, offset } = surfaceCoordinates(host, feature, point, (id) => nodes[id])
  return { u, v, across: offset }
}

/**
 * Where a node stands that keeps it in no `position`: its own landing says which field it writes
 * the place along the host to, and that field is read back.
 */
function writtenPlace(
  node: AnyNode,
  { placeOnHost }: PlacementDefinition,
  host: AnyNode,
  nodes: Nodes,
): [number, number] | null {
  const landed = (u: number) =>
    placeOnHost?.(node, { host, point: [u, 0, 0], nodes, free: true, gridStep: 0 })
      ?.node as unknown as Record<string, unknown> | undefined
  const [here, there] = [landed(0), landed(1)]
  const field = here && there && Object.keys(there).find((k) => here[k] === 0 && there[k] === 1)
  const along = field && (node as unknown as Record<string, unknown>)[field]
  return typeof along === 'number' ? [along, 0] : null
}

/**
 * The face a stored node is held by. Null for what stands on the floor or the ground: that goes
 * wherever the pointer leads, onto other things too.
 */
export function heldPlace(
  node: AnyNode,
  definition: PlacementDefinition,
  nodes: Nodes,
): HeldPlace | null {
  const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  const host = nodes[binding?.target ?? node.parentId ?? '']
  if (!host) return null
  const get = (id: string) => nodes[id]
  if (definition.family === 'hosted-opening' && !binding) {
    const features = openingHostFeatures(host)
    const stands =
      'position' in node && Array.isArray(node.position)
        ? node.position
        : writtenPlace(node, definition, host, nodes)
    const goesInWalls = definition.options.hosts.some((on) => on !== 'roof')
    if (goesInWalls && features.length && stands) {
      const stored = node as unknown as Record<string, unknown>
      const feature =
        features.find((name) =>
          Object.entries(openingHostFields(host, name)).every(
            ([field, value]) => value === undefined || stored[field] === value,
          ),
        ) ?? features[0]!
      const side = stored.side === 'front' || stored.side === 'back' ? stored.side : undefined
      return { hostId: host.id, feature, opening: true, side, u: stands[0], v: stands[1] }
    }
  }
  const category = placementSurface(host)
  if (category === 'floor') return null
  const features = surfaceFeatures(host, get)
  if (binding && features.includes(binding.feature))
    return {
      hostId: host.id,
      feature: binding.feature,
      opening: false,
      u: binding.u,
      v: binding.v,
    }
  if (!features.length || !('position' in node)) return null
  const point = within(poseOf(node.id, nodes).position, poseOf(host.id, nodes))
  const off = (name: string) => Math.abs(surfaceCoordinates(host, name, point, get).offset)
  const feature =
    category === 'roof'
      ? roofSurfaceFeatureAt(host, point)
      : features.reduce((best, name) => (off(name) < off(best) ? name : best))
  if (!feature) return null
  const { u, v } = surfaceCoordinates(host, feature, point, get)
  return { hostId: host.id, feature, opening: false, u, v }
}

/**
 * What stands above its storey's floor with nothing on record under it: a grip keeps it at that
 * height, for nothing says where else it would come down.
 */
export function standsFree(node: AnyNode, levelId: string, nodes: Nodes): boolean {
  if ('surfaceBinding' in node && node.surfaceBinding) return false
  const level = nodes[levelId]
  const at = poseOf(node.id, nodes).position
  if (!level || !('children' in level) || within(at, poseOf(levelId, nodes))[1] < 0.05) return false
  const get = (id: string) => nodes[id]
  return !level.children.some((id) => {
    const floor = nodes[id]
    if (!floor || placementSurface(floor) !== 'floor' || !surfaceFeatures(floor, get).length)
      return false
    const over = within(at, poseOf(floor.id, nodes))
    return (
      surfacePlanContains(floor, over, get) &&
      Math.abs(surfacePlanElevation(floor, over, get) - over[1]) < 0.05
    )
  })
}

/** Where the pointer is on the held face, whatever stands before it. */
export function readFace(
  place: HeldPlace,
  pointer: PlacePointer,
  nodes: Nodes,
): FaceReading | null {
  if (!nodes[place.hostId]) return null
  const pose = poseOf(place.hostId, nodes)
  const plan = 'at' in pointer
  const local: PlacePointer = plan
    ? { at: within(pointer.at, pose) }
    : {
        origin: within(pointer.origin, pose),
        direction: pose.axes.map((axis) => dot(axis, pointer.direction)) as Vec3,
      }
  let at = faceAt(place, nodes, place.u, place.v)
  let read: FaceReading | null = null
  // A curved face is met by the planes it touches, nearer each time.
  for (let i = 0; i < (plan ? 1 : 4); i++) {
    const point: Vec3 | null = at && pointerOnPlane(local, at.position, at.axes[1])
    if (!point) return read
    const { u, v, across } = coordinatesOn(place, nodes, point)
    const near = faceAt(place, nodes, u, v)
    if (!near) return read
    const off = near.position.map((value, axis) => value - point[axis]!)
    const settled = read && Math.hypot(u - read.u, v - read.v) < 1e-6
    read = { u, v, across, away: plan ? Math.hypot(off[0]!, off[2]!) : Math.hypot(...off) }
    if (settled) break
    at = near
  }
  return read
}

function onFace(place: HeldPlace, node: AnyNode, definition: PlacementDefinition, nodes: Nodes) {
  const host = nodes[place.hostId]!
  const get = (id: string) => nodes[id]
  const { u, v, feature } = place
  const outline = surfaceFeatures(host, get).includes(feature)
    ? surfaceBoundary(host, feature, get).map((corner) => {
        const at = surfaceCoordinates(host, feature, corner, get)
        return [at.u, at.v] as [number, number]
      })
    : []
  if (outline.length > 2)
    return EDGE.some(([du, dv]) =>
      surfaceRegionContainsPoint({ kind: 'polygon', points: outline }, [u + du!, v + dv!]),
    )
  if (outline.length) {
    const along = outline.map(([end]) => end)
    return u >= Math.min(...along) && u <= Math.max(...along)
  }
  if (!place.opening) return true
  // A face without an outline of its own ends where the kind can no longer be held in it.
  const clamped = definition.clamp?.(node, host, [u, v, 0], nodes, feature)?.position
  if (clamped) return Math.hypot(clamped[0] - u, clamped[1] - v) < LEAVES
  const frameThere = faceAt(place, nodes, u, v)
  return !!frameThere && Math.abs(coordinatesOn(place, nodes, frameThere.position).u - u) < 1e-3
}

/**
 * The one rule of a grip: what is held starts from where it stands and goes as far as the pointer
 * went since the press, along the face it stands on. `stays` is false once that leads off the face.
 */
export function followFace(
  place: HeldPlace,
  grab: FaceReading,
  pointer: PlacePointer,
  node: AnyNode,
  definition: PlacementDefinition,
  nodes: Nodes,
): { point: Vec3; from: Vec3; side?: 'front' | 'back'; stays: boolean } | null {
  const read = readFace(place, pointer, nodes)
  if (!read) return null
  const next = { ...place, u: place.u + read.u - grab.u, v: place.v + read.v - grab.v }
  const pointAt = ({ u, v }: HeldPlace): Vec3 =>
    place.opening ? [u, v, 0] : faceAt(place, nodes, u, v)!.position
  const across = read.across - grab.across
  return {
    point: pointAt(next),
    from: pointAt(place),
    side:
      'at' in pointer && place.opening && Math.abs(across) > OTHER_SIDE
        ? across > 0
          ? 'front'
          : 'back'
        : place.side,
    // An outline that does not hold where it stands says nothing about where it goes.
    stays:
      read.away - grab.away < LEAVES &&
      (onFace(next, node, definition, nodes) || !onFace(place, node, definition, nodes)),
  }
}

/** Whether what the pointer hit is the held face itself. */
export function isHeldFace(place: HeldPlace, hostId: string, world: Vec3, nodes: Nodes): boolean {
  if (hostId !== place.hostId) return false
  const local = within(world, poseOf(hostId, nodes))
  return Math.abs(coordinatesOn(place, nodes, local).across) < (place.opening ? 0.4 : 0.15)
}

/** Whether going from `start` to `end` means going into a wall, not staying before it. */
export function goesThrough(host: AnyNode, start: Vec3, end: Vec3, nodes: Nodes): boolean {
  const pose = poseOf(host.id, nodes)
  const [a, b] = [within(start, pose), within(end, pose)]
  const get = (id: string) => nodes[id]
  const off = (feature: string, point: Vec3) => surfaceCoordinates(host, feature, point, get).offset
  return surfaceFeatures(host, get).some((feature) => off(feature, a) > 0 && off(feature, b) <= 0)
}
