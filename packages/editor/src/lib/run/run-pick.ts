import {
  type AnyNode,
  type AnyNodeId,
  type GridEvent,
  getRegistryVersion,
  mayJoin,
  sceneRegistry,
  TUNING,
} from '@pascal-app/core'
import { Vector3 } from 'three'
import { isSnappingOff } from '../../store/use-editor'
import type { DrawingInput, DrawingPoint, DrawingPreview } from '../drawing-family'
import type { Anchor, LegSample } from '../drawing-recipe'
import { storeyPointer } from '../family-surface-point'
import { getGridEventScreenProjection } from '../grid-event-presentation'
import { dot, less } from '../placement-scene'
import { quantize } from '../placement-snap'
import {
  offsetRunPointFromSurface,
  type RunPoint,
  type RunSurfaceTarget,
} from './distribution-run-contract'
import { collectScenePorts, findNearestRunBody, type ScenePort } from './ports'
import { resolveRunCursorPlane } from './run-cursor'
import {
  type RunDirectionMode,
  run3DDirectionCandidates,
  runHorizontalDirectionCandidates,
  runPointedDirectionCandidates,
} from './run-direction-feedback'
import {
  createRunSurfaceFrame,
  isSameRunWallSurface,
  pointsAtWallFace,
  projectRunPointToSurface,
  projectRunToCameraDirection,
  projectRunToDirection,
  projectRunToSurfaceAngleLock,
  type RunConnection,
  runDistanceSquared,
  snapRunLength,
  snapRunPointToSurface,
  surfacePointFromEvent,
  wallForStart,
} from './run-geometry'
import { findScreenPort, type PortScreenPoint } from './run-port-snap'

type Nodes = Readonly<Record<string, AnyNode>>
type Settings = Readonly<Record<string, unknown>>

/** Physical properties of a section. The drawing family owns the projection and the pick. */
export type RunSection = {
  systems: readonly string[]
  sizes: readonly number[]
  radius: number
  /** Pick sides at their own elevation in plan, excluding the run this branch leaves. */
  allHeightsInPlan?: boolean
  minimum: number
  clearance: (options: Settings, wall: boolean) => number
  freeEnd: (
    start: RunPoint,
    end: RunPoint,
    port: ScenePort | null,
    nodes: Nodes,
    options: Settings,
  ) => RunPoint
  accepts: (port: ScenePort, nodes: Nodes) => boolean
}

export type RunGuide = {
  mode: RunDirectionMode
  source: ScenePort['direction'] | null
  direction?: RunPoint
  screen?: PortScreenPoint
  snap?: PortScreenPoint
  port?: ScenePort | null
  body?: boolean
  select?: (direction: RunPoint) => void
}

export function stepDirection(guide: RunGuide, back: boolean) {
  const dirs = guide.source
    ? run3DDirectionCandidates(guide.source)
    : runHorizontalDirectionCandidates(null)
  const i = dirs.findIndex((d) => guide.direction && runDistanceSquared(d, guide.direction) < 1e-6)
  return dirs[(i + (back ? dirs.length - 1 : 1)) % dirs.length]
}

// Each tool follows one storey at a time. A late provider invalidates its port list too.
const ports = new WeakMap<
  Nodes,
  { section: RunSection; levelId: string; revision: number; found: ScenePort[] }
>()
function portsFor(nodes: Nodes, levelId: AnyNodeId, section: RunSection) {
  const old = ports.get(nodes),
    revision = getRegistryVersion()
  if (old?.section === section && old.levelId === levelId && old.revision === revision)
    return old.found
  const found = collectScenePorts({ systems: section.systems, levelId }, nodes).filter((port) =>
    section.accepts(port, nodes),
  )
  ports.set(nodes, { section, levelId, revision, found })
  return found
}

function projection(event: GridEvent, levelId: AnyNodeId, three: DrawingInput['canvas']) {
  const plan = getGridEventScreenProjection(event)
  const level = sceneRegistry.nodes.get(levelId)
  const rect = three?.gl.domElement.getBoundingClientRect()
  const eye = three?.camera.getWorldPosition(new Vector3())
  const limit =
    event.surfaceHit && eye ? new Vector3(...event.position).distanceTo(eye) + 0.03 : Infinity
  return (point: readonly number[], occlude = true): PortScreenPoint | null => {
    if (plan) {
      const [a, b, c, d, e, f] = plan.localToScreen
      return {
        x: a * point[0]! + c * point[2]! + e,
        y: b * point[0]! + d * point[2]! + f,
        depth: -point[1]!,
      }
    }
    if (!three || !rect || !eye) return null
    const p = new Vector3(...point)
    level?.localToWorld(p)
    const depth = p.distanceTo(eye)
    if (occlude && depth > limit) return null
    p.project(three.camera)
    if (Math.abs(p.z) > 1) return null
    return {
      x: rect.left + ((p.x + 1) * rect.width) / 2,
      y: rect.top + ((1 - p.y) * rect.height) / 2,
      depth,
    }
  }
}

export const verticalRoute = (options: Settings, rise: number | null | undefined, alt?: boolean) =>
  options.routingMode === 'vertical' || (rise !== undefined && !alt)

export function pickLeg(
  input: DrawingInput,
  section: RunSection,
  { kind, parentId }: { kind: string; parentId: string },
  nodes: Nodes,
  options: Settings,
  anchor: Anchor | null,
  guide: RunGuide,
  previous: DrawingPreview | null,
  rise: number | null | undefined,
): LegSample {
  let forced = guide.direction
  const levelId = parentId as AnyNodeId
  const { gridStep: step, angleSnap, alt, length } = input
  const event = input.event
  const start = anchor?.point
  const source = anchor?.connection?.port ?? null
  const vertical = guide.mode === 'vertical'
  const explicit = options.routingMode === 'horizontal' || vertical
  const elevation = start?.[1] ?? Number(options.elevation ?? 0)
  const pointer = input.screen
  const result = (
    point: DrawingPoint,
    surface: RunSurfaceTarget | null,
    connection?: RunConnection,
  ) => {
    if (connection) {
      guide.mode = 'snap'
      guide.port = connection.port
      guide.body = !!connection.body
    } else if (start && length != null && !vertical) {
      const axis = new Vector3(...point).sub(new Vector3(...start))
      if (!axis.lengthSq()) axis.fromArray(forced ?? guide.source ?? [1, 0, 0])
      point = axis
        .setLength(length)
        .add(new Vector3(...start))
        .toArray()
    }
    // Test the final endpoints, including a typed length or an end snapped to a port.
    if (start && surface && 'bounds' in surface) {
      const { origin, normal } = surface.frame
      const gap = (p: RunPoint) => Math.abs(dot(less(p, origin), normal))
      const required = section.clearance(options, true)
      if ([start, point].some((p) => Math.abs(gap(p) - required) > 1e-4)) surface = null
    }
    return { ...input.sample!, point, surface, connection }
  }
  if (start && vertical) {
    const dy = rise == null ? 0 : rise - (input.screenY ?? rise)
    const y =
      Math.abs(dy) < 1
        ? Number(options.targetElevation ?? 3)
        : start[1] + quantize(dy / TUNING.run.risePxPerMetre, step)
    return result([start[0], y, start[2]], null)
  }
  if (!event) return result(input.point, null)
  const hit = surfacePointFromEvent(event, levelId)
  const plan = section.allHeightsInPlan && getGridEventScreenProjection(event)
  const branch = plan ? anchor?.connection?.body : null
  const excludeNodeId = plan ? (branch ?? source)?.nodeId : undefined
  // In plan the pointer has no height. Measure angles and lengths on the starting plane.
  if (plan && start) {
    hit.point[1] = elevation
    hit.frame.origin[1] = elevation
  }
  const ray = event.localRay
  const held = wallForStart(anchor?.surface)
  const lock = !explicit && held && nodes[held.hostId] ? held : null
  const sameWall = lock && isSameRunWallSurface(lock, event.surfaceHit)
  const leave = lock && !sameWall && ray && !pointsAtWallFace(lock, ray)
  const wall = leave ? null : lock
  // A ray projected onto the working plane has already had its clearance.
  const working = start ?? previous?.cursor
  const onSurface = !explicit && !leave && (!working || !!event.surfaceHit || !ray)
  const target = wall ?? (onSurface ? hit.target : null)
  const clearance = target ? section.clearance(options, 'bounds' in target) : 0
  const { point: raw, frame } = resolveRunCursorPlane({
    hit: wall
      ? sameWall
        ? { point: hit.point, frame: wall.frame }
        : null
      : onSurface
        ? hit
        : null,
    working: wall
      ? { ...wall.frame, origin: offsetRunPointFromSurface(wall.frame.origin, wall, clearance) }
      : createRunSurfaceFrame([0, explicit ? elevation : (working?.[1] ?? elevation), 0]),
    ray,
    clearance,
    fallback: explicit ? [...hit.point] : (start ?? hit.point),
  })
  if (explicit) raw[1] = elevation
  let surface: RunSurfaceTarget | null = explicit ? { kind: 'surface', levelId, frame } : target
  const free = (point: RunPoint) =>
    start ? section.freeEnd(start, point, source, nodes, options) : point
  const routeHeight = (p: readonly number[]) => free([p[0]!, elevation, p[2]!])[1]
  const onRoute = (p: readonly number[]) =>
    (!explicit || Math.abs(p[1]! - routeHeight(p)) < 1e-4) &&
    (!start || length == null || Math.abs(Math.hypot(...less(p, start)) - length) < 1e-6)
  const project = pointer ? projection(event, levelId, input.canvas) : () => null
  const off = isSnappingOff()
  const aim = off ? storeyPointer(event, levelId, nodes, input.sample?.view === '2d') : null
  if (pointer && !alt) {
    const ports = portsFor(nodes, levelId, section).filter(
      ({ position, nodeId }) =>
        nodeId !== excludeNodeId &&
        onRoute(position) &&
        (!aim ||
          mayJoin(
            { end: { position: raw } },
            { end: { position } },
            { nodes, within: TUNING.wall.touch, pointer: aim },
          )),
    )
    const caught = findScreenPort(ports, pointer, project, source)
    if (caught) {
      guide.snap = caught.screen
      return result([...caught.port.position], surface, { port: caught.port, body: null })
    }
  }
  const bodyAt = (point: RunPoint) => {
    if (alt || off || !pointer || options.crossingMode === 'cross') return
    const body = findNearestRunBody(
      explicit ? [point[0], routeHeight(point), point[2]] : point,
      plan
        ? TUNING.run.joinedPx / Math.hypot(plan.localToScreen[0], plan.localToScreen[1])
        : section.radius,
      { kinds: [kind], levelId, excludeNodeId },
      nodes,
      !!plan,
    )
    if (!body || !onRoute(body.point)) return
    if (body.nodeId === source?.nodeId) {
      const owner = nodes[body.nodeId]
      if (
        !owner ||
        !('path' in owner) ||
        body.segmentIndex === (source.id === 'start' ? 0 : (owner.path as RunPoint[]).length - 2)
      )
        return
    }
    const at = project(body.point)
    if (at && Math.hypot(at.x - pointer[0], at.y - pointer[1]) <= TUNING.run.joinedPx) {
      if (plan) guide.snap = at
      return result(body.point, surface, { port: null, body })
    }
  }
  const body = bodyAt(raw)
  if (body) return body
  if (!start) return result(snapRunPointToSurface(raw, frame, step), surface)
  const constrained = target && ('bounds' in target || target.kind === 'ceiling')
  let point = raw
  if (explicit && forced && Math.abs(forced[1]) > 1e-6) forced = undefined
  if (forced) {
    point = projectRunToDirection(start, raw, forced)
  } else if (
    angleSnap &&
    runDistanceSquared(start, projectRunPointToSurface(start, frame)) < 1e-6
  ) {
    point = projectRunToSurfaceAngleLock(start, raw, frame)
    // A branch cannot leave its starting segment along the segment's own axis.
    const owner = branch && nodes[branch.nodeId]
    if (branch && owner && 'path' in owner) {
      const path = owner.path as RunPoint[]
      const [x, , z] = less(path[branch.segmentIndex + 1]!, path[branch.segmentIndex]!)
      const [dx, , dz] = less(point, start)
      if (Math.abs(x * dz - z * dx) < 1e-8) point = raw
    }
  }
  if (step) point = snapRunLength(start, point, step)
  if (ray && !alt && (forced || angleSnap)) {
    const dirs = forced
      ? [forced]
      : guide.source && (constrained || pointer)
        ? run3DDirectionCandidates(guide.source)
        : runPointedDirectionCandidates(guide.source)
    const picked = projectRunToCameraDirection(
      start,
      ray,
      guide.source ?? [1, 0, 0],
      section.minimum,
      step,
      dirs,
      constrained && !forced ? frame : undefined,
      !forced && pointer
        ? {
            pointer,
            previous: previous?.guide?.direction ?? null,
            clearance: constrained ? 0 : section.clearance(options, false),
            project: (p) => {
              const screen = project(p, false)
              return screen ? [screen.x, screen.y] : null
            },
          }
        : undefined,
    )
    if (picked) {
      guide.direction = picked.direction
      guide.mode = 'angle'
      point = picked.point
      const body = bodyAt(point)
      if (body) return body
      if (forced || (Math.abs(picked.direction[1]) > 1e-6 && target?.kind === 'floor'))
        surface = null
    }
  }
  if (
    target?.kind !== 'ceiling' &&
    (guide.direction ? Math.abs(guide.direction[1]) < 1e-6 : Math.abs(frame.normal[1]) > 0.98)
  )
    point = free(point)
  if (!guide.direction && runDistanceSquared(start, point) > 1e-8)
    guide.direction = new Vector3(...point)
      .sub(new Vector3(...start))
      .normalize()
      .toArray()
  return result(point, surface)
}
