import {
  type AnyNode,
  canHostOnTop,
  canHostSurfaceChild,
  cutsHost,
  GROUND,
  hasNoOpeningChart,
  linkPorts,
  nodeRegistry,
  openingHostNormalComponent,
  openingHostPlanDistance,
  opensHost,
  type PlacementDefinition,
  placementHitHost,
  placementNeeds,
  placementSurfaceHosts,
  type Surface,
  type SurfaceNeed,
  type SurfaceOffer,
  standsOnGround,
  surfaceMeets,
  surfaceNear,
  surfaceOf,
  surfacePlanContains,
  surfacesOf,
  TUNING,
} from '@pascal-app/core'
import { authoredPlacementPoint } from './placement-presentation'
import { footprintSize, insideOutline } from './placement-room'
import {
  crossing,
  dot,
  floorIn,
  less,
  meetPlane,
  type Nodes,
  nearby,
  type Point,
  poseOf,
  toLocal,
  toWorld,
  turnedIn,
} from './placement-scene'
import { quantize } from './placement-snap'

/** How far beside an upright surface the pointer may be, with nothing else to say what it means. */
const REACH = 0.5
/** What stands on the floor is taken to a face this far past touching it. */
const BACK_REACH = 0.15
/** Brought this much nearer to a wall, a thing is being taken to it. */
const NEARER = 0.05
/** Half of the thickest wall: how far its face may be from the line that says where it is. */
const THICK = 0.5

type CurveSpot = { host: AnyNode; feature: string; point: Point; u: number }

const boundSurface = (node: AnyNode, nodes: Nodes) => {
  const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  const host = binding && nodes[binding.target]
  return host && surfaceOf(host, binding.feature, (id) => nodes[id])
}

/** What a node goes on: what its kind asks for, and what already holds it. */
export function needsOf(
  node: AnyNode,
  definition: PlacementDefinition | undefined,
  nodes: Nodes,
): readonly SurfaceNeed[] {
  const needs = placementNeeds(definition, node)
  const held = boundSurface(node, nodes)
  const takes = held?.takes[0]
  return !takes || surfaceMeets(held, needs)
    ? needs
    : [...needs, { dim: held.dim, facing: held.facing, takes }]
}

/** A face to put a back to: that of what runs along a line in plan (a wall), from the floor up. */
export const isBackdrop = (host: AnyNode, surface: SurfaceOffer | undefined) =>
  surface?.facing === 'side' &&
  surface.takes.includes('fixing') &&
  Number.isFinite(openingHostPlanDistance(host, [0, 0, 0]))

/** Whether a kind that stands on the floor puts its back to the upright face pointed at. */
export function putsBack(
  node: AnyNode,
  definition: PlacementDefinition | undefined,
  nodes: Nodes,
): boolean {
  if (!definition || definition.family || !definition.snapTo?.includes('back')) return false
  return (
    boundSurface(node, nodes)?.facing !== 'side' && standsOnGround(placementNeeds(definition, node))
  )
}

/**
 * The curve a kind goes on that is nearest a world point: of the host pointed at (the eave of a
 * roof), else of what hangs on it (a gutter). `across` is how far to its side the point may be.
 */
export function nearestCurve(
  hosts: readonly AnyNode[],
  needs: readonly SurfaceNeed[],
  world: Point,
  nodes: Nodes,
  step = 0,
  across = Number.POSITIVE_INFINITY,
  /** Where what is moved along one stood, in the authored world. */
  from?: Point,
): CurveSpot | null {
  const curves = needs.filter((need) => need.dim === 'curve')
  if (!curves.length) return null
  const get = (id: string) => nodes[id]
  const search = (candidates: readonly AnyNode[], ownOnes: boolean) => {
    let nearest: CurveSpot | null = null
    let reach = Number.POSITIVE_INFINITY
    for (const host of candidates) {
      if (host.visible === false) continue
      for (const curve of surfacesOf(host, get)) {
        if (!surfaceMeets(curve, curves)) continue
        const point = toLocal(world, host.id, nodes)
        const at = curve.at(point)
        const ends = curve.boundary().map((end) => end.u)
        const clamp = (u: number) =>
          ends.length ? Math.max(Math.min(...ends), Math.min(Math.max(...ends), u)) : u
        const beyond = Math.abs(at.u - clamp(at.u))
        if (!ownOnes && (Math.abs(at.v) > across || beyond > TUNING.host.member)) continue
        const u = clamp(quantize(at.u, step, from && curve.at(toLocal(from, host.id, nodes)).u))
        const [x, , z] = curve.frame(u, 0).position
        const distance = Math.hypot(x - point[0], z - point[2])
        if (distance >= reach) continue
        reach = distance
        nearest = { host, feature: curve.id, point, u }
      }
    }
    return nearest
  }
  return (
    search(hosts, true) ??
    search(
      hosts.flatMap((host) =>
        'children' in host ? (host.children as string[]).flatMap((id) => nodes[id] ?? []) : [],
      ),
      false,
    )
  )
}

/** A host with no charted surface that something can still rest on: what lands is its child. */
const RESTS: SurfaceOffer = { dim: 'surface', facing: 'up', takes: ['load'], carries: true }

/** What `host` offers a node where it is pointed at; what holds it already goes on holding it. */
export const offerOf = (
  host: AnyNode,
  surface: Surface | undefined,
  node: AnyNode,
): SurfaceOffer | undefined =>
  surface ??
  (!surfacesOf(host).length && (canHostOnTop(host) || node.parentId === host.id)
    ? RESTS
    : undefined)

/** Whether the node may become a child of `host` there. */
const carriesNode = (host: AnyNode, offer: SurfaceOffer, node: AnyNode) =>
  offer.facing !== 'up' ||
  !offer.carries ||
  (canHostOnTop(host) && canHostSurfaceChild(host, node.type, node.id))

/** The ground, or a parent that is all ground: a storey, a building, a site. */
export const isGround = (parent: AnyNode | undefined) =>
  !parent || surfacesOf(parent)[0]?.endless === true

/** One class of surface: moving in plan never takes a node to another. */
export const sameClass = (a: SurfaceOffer, b: SurfaceOffer) =>
  a.facing === b.facing && a.carries === b.carries

/** What a stored node is on now. */
export function heldBy(node: AnyNode, nodes: Nodes): AnyNode | undefined {
  const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  return nodes[binding?.target ?? node.parentId ?? '']
}

/** The surface a stored node is on now; undefined on the ground. */
export function heldSurface(
  node: AnyNode,
  needs: readonly SurfaceNeed[],
  nodes: Nodes,
): SurfaceOffer | undefined {
  const get = (id: string) => nodes[id]
  const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  const host = heldBy(node, nodes)
  if (!host) return
  if (binding) return surfaceOf(host, binding.feature, get)
  return surfacesOf(host, get).find((surface) => surfaceMeets(surface, needs)) ?? RESTS
}

/**
 * What a point in plan means for a kind, among what stands on its storey: the highest surface under
 * it that it goes on, or the upright one it is nearest to. Undefined is the ground.
 */
function pickAtPoint(args: {
  node: AnyNode
  definition: PlacementDefinition
  /** The pointer, in the authored world. */
  world: Point
  storey: string
  nodes: Nodes
  /** The node stays on this class of surface. */
  held?: SurfaceOffer
  /** Where it was taken by its grip: a wall it is not brought nearer to does not pull it in. */
  from?: Point
  /** The view tells no height: slopes are found by the point, and backs go to near faces. */
  plan: boolean
  free: boolean
  /** Only the tops that carry: tables, shelves, countertops. */
  tops?: boolean
}): { host?: AnyNode; feature?: string; unopenable?: boolean } {
  const { node, definition, world, nodes, held, plan } = args
  const get = (id: string) => nodes[id]
  const needs = needsOf(node, definition, nodes)
  const local = (host: AnyNode, at = world) => toLocal(at, host.id, nodes)
  const wanted = (surface: SurfaceOffer) =>
    surfaceMeets(surface, needs) && (!held || sameClass(surface, held))
  const depth = footprintSize(node, nodes)[2]
  const at = toLocal(world, args.storey, nodes)
  const hosts = nearby(args.storey, at, Math.max(REACH, depth / 2 + BACK_REACH) + THICK, nodes)
    .concat(plan ? crossing(args.storey, nodes) : [])
    .filter((host) => host.id !== node.id)

  const upright = (accepts: (s: Surface) => boolean, reachOf: (host: AnyNode) => number) => {
    let nearest: AnyNode | undefined
    let distance = Number.POSITIVE_INFINITY
    for (const host of hosts) {
      const away = openingHostPlanDistance(host, local(host))
      // A curved wall is not reached in plan.
      if (
        hasNoOpeningChart(host) ||
        away >= Math.min(distance, reachOf(host)) ||
        !surfacesOf(host, get).some(accepts)
      )
        continue
      nearest = host
      distance = away
    }
    return nearest
  }

  if (plan && !args.tops && !args.free && putsBack(node, definition, nodes) && !held?.carries) {
    const wall = upright(
      (surface) => surface.facing === 'side' && surface.takes.includes('fixing'),
      (host) =>
        Math.min(
          backReach(host, depth),
          args.from ? openingHostPlanDistance(host, local(host, args.from)) - NEARER : Infinity,
        ),
    )
    if (wall) return { host: wall }
  }

  const lying = plan ? hosts.flatMap((host) => placementSurfaceHosts(host, get)) : hosts
  if (plan && !args.tops) {
    const curve = nearestCurve(
      lying.filter((host) => !surfacesOf(host, get).some((s) => s.dim === 'curve' && wanted(s))),
      needs,
      world,
      nodes,
      0,
      TUNING.host.member,
    )
    if (curve) return curve
  }
  let highest: { host: AnyNode; feature?: string } | undefined
  let height = Number.NEGATIVE_INFINITY
  for (const host of lying) {
    const point = local(host)
    for (const surface of surfacesOf(host, get)) {
      if (!surface.facing || surface.facing === 'side' || !wanted(surface)) continue
      const top = surface.facing === 'up' && surface.carries
      if (top !== !!args.tops) continue
      // The plan reads what can stand as standing: not as hung from the ceiling over it.
      if (surface.facing === 'down' && standsOnGround(needs)) continue
      if (surface.facing === 'slope' && !plan) continue
      if (!surface.over(point)) continue
      const at = surface.at(point)
      if (top && !(carriesNode(host, surface, node) && insideOutline(surface, at))) continue
      const elevation = poseOf(host.id, nodes).position[1] + surface.frame(at.u, at.v).position[1]
      if (elevation <= height || (surface.facing === 'down' && elevation <= world[1])) continue
      height = elevation
      highest = { host, feature: surface.dim === 'surface' ? surface.id : undefined }
    }
  }
  if (highest || args.tops) return highest ?? {}
  if (standsOnGround(needs) && !(held?.facing === 'side')) return {}
  const host = upright(wanted, () => REACH)
  if (host) return { host }
  return {
    unopenable:
      cutsHost(needs) &&
      hosts.some((h) => hasNoOpeningChart(h) && openingHostPlanDistance(h, local(h)) < REACH),
  }
}

/** Where a point is over a face, past its ends too: a face may hold what it is asked to itself. */
export function unheld(surface: Surface, point: Point) {
  const { u, v, offset } = surface.at(point)
  const { position, axes } = surface.frame(u, v)
  const past = [dot(less(point, position), axes[0]), dot(less(point, position), axes[2])] as const
  return { u: u + past[0], v: v + past[1], offset, past }
}

/** What is pointed at: a face of a host, or a place in the authored world. */
export type Picked = {
  /** The pointer has gone past the end of the face, and it stays within it. */
  beyond?: boolean
  host?: AnyNode
  feature?: string
  /** In the host's frame; in the world with no host. */
  point: Point
  /** The side of the host it is on; without one the node keeps its own. */
  side?: 'front' | 'back'
  unopenable?: boolean
  unsupported?: boolean
  /** What is under that, for what has no room on it. */
  under?: Picked
  /** Not a place for it: something else under the pointer may be. */
  refused?: boolean
  /** What it is pointed at can take it in: a run of its own system. */
  joins?: boolean
  /** The height it goes back to where nothing takes it. */
  height?: number
  /** Where it stood when its grip was taken, on this same face; in the world. */
  from?: Point
  /** The pointer is where it took the node: nothing has moved. */
  still?: boolean
}

/** The side of a line that a host-local point is on. */
const sideOf = (line: Surface, point: Point) => (line.at(point).offset >= 0 ? 'front' : 'back')
const sideAt = (offset: number) => (offset >= 0 ? 'front' : 'back')

/** What a mesh hit means for a kind; null where the node hit has no place for it. */
export function pickFace(args: {
  node: AnyNode
  definition: PlacementDefinition
  hit: { node: AnyNode; world: Point; normal?: Point; ray?: { origin: Point; direction: Point } }
  /** From where the node goes to the pointer. */
  offset: Point
  nodes: Nodes
}): Picked | null {
  const { node, definition, hit, offset, nodes } = args
  if (!definition.family && definition.snapTo?.includes('run') && linkPorts(hit.node))
    return { point: less(hit.world, offset), joins: true }
  const get = (id: string) => nodes[id]
  const needs = needsOf(node, definition, nodes)
  const opens = opensHost(needs)
  const cuts = cutsHost(needs)
  const backs = putsBack(node, definition, nodes)
  const accepts = (surface: SurfaceOffer) =>
    surfaceMeets(surface, needs) ||
    // A line of a roof is gone on from anywhere over it.
    needs.some(({ dim, facing }) => dim === 'curve' && facing && facing === surface.facing)
  // A door in the wall is the wall, for what stands with its back to it.
  const parent = hit.node.parentId ? nodes[hit.node.parentId] : undefined
  const on = backs && parent && isCutFrom(hit.node, parent, nodes) ? parent : hit.node
  const promoted = placementHitHost(on, hit.world, nodes, cuts)
  // A curve is gone on where it runs, not on what it hangs from: a gutter, not its eave.
  const curve =
    promoted.host.id !== on.id &&
    surfacesOf(on, get).find((s) => s.dim === 'curve' && surfaceMeets(s, needs))
  const { host, feature: member } = curve ? { host: on, feature: curve.id } : promoted
  const at = toLocal(hit.world, host.id, nodes)
  let point = toLocal(less(hit.world, offset), host.id, nodes)
  const surface = member
    ? surfaceOf(host, member, get)
    : surfaceNear(host, at, get, cuts ? accepts : undefined)
  const offer = offerOf(host, surface, node)
  if (
    !opens &&
    (!offer ||
      !(accepts(offer) || (backs && isBackdrop(host, offer))) ||
      !carriesNode(host, offer, node))
  )
    return null
  const normal = hit.normal && turnedIn(hit.normal, host.id, nodes)
  if (cuts) {
    // It opens a face pointed at squarely: neither an edge, nor a face it cannot open.
    const facing = surface && normal && openingHostNormalComponent(host, surface.id, normal)
    const line = surface?.dim === 'curve'
    // Past the end of what was a longer wall when it was pointed at.
    if (surface && !line && Math.hypot(...unheld(surface, at).past) > 0.05) return null
    if (
      !surface ||
      (!line && facing !== undefined && (Math.abs(normal![1]) > 0.1 || Math.abs(facing) < 0.9))
    )
      return {
        point: less(hit.world, offset),
        unopenable: hasNoOpeningChart(host),
        refused: true,
      }
    return {
      host,
      feature: surface.id,
      point,
      side: line ? sideOf(surface, at) : sideAt(facing ?? at[2]),
    }
  }
  const over = surfaceNear(host, point, get)
  const feature = over?.facing === 'slope' && !curve ? over.id : surface?.id
  if (!opens && !curve) {
    const landing = feature ? surfaceOf(host, feature, get) : undefined
    const faceAt = (p: Point) => {
      const { u, v } = landing!.at(p)
      return landing!.frame(u, v)
    }
    if (landing && hit.ray) {
      const { position, axes } = faceAt(point)
      const origin = toLocal(authoredPlacementPoint(hit.ray.origin, host.id, nodes), host.id, nodes)
      const direction = turnedIn(hit.ray.direction, host.id, nodes)
      const met = meetPlane({ origin, direction }, position, axes[1])?.point
      if (met) point = toLocal(less(toWorld(met, host.id, nodes), offset), host.id, nodes)
    }
    if (
      normal &&
      on === hit.node &&
      dot(landing ? faceAt(point).axes[1] : [0, 1, 0], normal) < 0.75
    )
      return null
  }
  return { host, feature, point, side: sideAt(at[2]) }
}

/** Where the middle of what hangs on a wall goes when nothing says how high. */
const EYE_LEVEL = 1.5

/** What a place in the authored world means for a kind, with no mesh to answer for it. */
export function pickAround(args: {
  node: AnyNode
  definition: PlacementDefinition
  world: Point
  storey: string
  /** The storey worked on when it was picked up. */
  pickedOn?: string | null
  nodes: Nodes
  /** It is one that stands somewhere already: one not put down yet goes where a new one does. */
  moving: boolean
  plan: boolean
  free: boolean
  /** Where it was taken by its grip. */
  from?: Point
  /** The host the canvas saw there. */
  seen?: AnyNode
}): Picked {
  const { node, definition, world, nodes, moving, plan } = args
  const get = (id: string) => nodes[id]
  const needs = needsOf(node, definition, nodes)
  const opens = opensHost(needs)
  const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  const held =
    moving && plan && (binding || node.parentId)
      ? (heldSurface(node, needs, nodes) ?? GROUND)
      : undefined
  const at = (host: AnyNode | undefined, feature: string | undefined): Picked => {
    if (!host) return { point: world }
    const point = toLocal(world, host.id, nodes)
    if (plan && held?.facing === 'up' && held.carries)
      point[1] = toLocal(poseOf(node.id, nodes).position, host.id, nodes)[1]
    const surface = feature ? surfaceOf(host, feature, get) : surfaceNear(host, point, get)
    // The plan gives no height: a new one hangs with its middle at eye level.
    if (plan && !opens && surface?.facing === 'side' && 'position' in node) {
      const foot = binding?.v ?? (moving ? (node.position as Point)[1] : undefined)
      point[1] =
        floorIn(host, args.storey, nodes) +
        (foot === undefined
          ? Math.max(0, EYE_LEVEL - footprintSize(node, nodes)[1] / 2)
          : foot - floorIn(heldBy(node, nodes), args.pickedOn, nodes))
    }
    return {
      host,
      feature: feature ?? surface?.id,
      point,
      side: surface?.dim === 'curve' ? sideOf(surface, point) : sideAt(point[2]),
    }
  }
  let host = args.seen
  let feature: string | undefined
  let unopenable: boolean | undefined
  if (host) {
    const on = host
    const backs = putsBack(node, definition, nodes)
    const near = surfaceNear(
      on,
      toLocal(world, on.id, nodes),
      get,
      (surface) => surfaceMeets(surface, needs) || (backs && isBackdrop(on, surface)),
    )
    if (near) feature = near.id
    else host = undefined
  }
  // On a shelf or a wall a node stays on the one it is on: the plan tells no other height.
  const own = held?.carries ? heldBy(node, nodes) : undefined
  // A side fixed by its parent (without a separate binding) slides on that parent in plan.
  if (plan && own && held?.facing === 'side' && !binding && !opens) return at(own, undefined)
  if (
    own &&
    (held?.facing === 'up' || (binding && held?.facing !== 'slope')) &&
    surfacePlanContains(own, toLocal(world, own.id, nodes), get)
  ) {
    host = own
    feature = binding?.feature
  } else if (!host) {
    const pick = pickAtPoint({ ...args, held })
    const top = plan ? pickAtPoint({ ...args, held, tops: true }) : undefined
    if (top?.host) return { ...at(top.host, top.feature), under: at(pick.host, pick.feature) }
    // An opening is still in its wall away from every other.
    host = pick.host ?? (opens && held?.facing !== 'slope' ? own : undefined)
    feature = pick.feature
    unopenable = pick.unopenable
  }
  return { ...at(host, feature), unopenable }
}

/** How far from the middle of a face what stands on the floor is still taken to it. */
const backReach = (host: AnyNode, depth: number) =>
  ('thickness' in host && typeof host.thickness === 'number' ? host.thickness : 0.2) / 2 +
  depth / 2 +
  BACK_REACH

/** Whether `node` is an opening in an upright face of `host`. */
const isCutFrom = (node: AnyNode, host: AnyNode, nodes: Nodes) =>
  cutsHost(placementNeeds(nodeRegistry.forNode(node)?.placement, node)) &&
  surfacesOf(host, (id) => nodes[id]).some(({ facing }) => facing === 'side')
