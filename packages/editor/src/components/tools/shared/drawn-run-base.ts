import {
  type AnyNode,
  type AnyNodeId,
  type DrawnRunBase,
  GROUND_SUPPORT_ID,
  type GridEvent,
  levelBaseElevationAt,
  sceneRegistry,
  spatialGridManager,
  terrainSupportLift,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Plane, Ray, Vector3 } from 'three'
import { drawingSurface } from '../../../lib/drawing-surface'
import {
  type HorizontalConstructionPlane,
  resampleTerrainConstructionPlane,
  resolveEventConstructionPlane,
  resolveLevelConstructionPlane,
} from './horizontal-construction-plane'
import { type PointerSupportSurface, resolvePointerSupportSurface } from './pointer-support-cap'

/** The base of a joined run with the plane its pointer rides on; no plane in the plan view. */
export type DrawnRunPlane = DrawnRunBase & { plane: HorizontalConstructionPlane | null }

const world = new Vector3()
const local = new Vector3()
const pointerRay = new Ray()
const drawnOn = new Plane(new Vector3(0, 1, 0))

/** Where the pointer meets what the armed tool draws on instead of a floor; null on a floor. */
function pointedDrawingSurface(ray: Ray): PointerSupportSurface | null {
  const surface = drawingSurface()
  if (!surface) return null
  const { buildingId } = useViewer.getState().selection
  const building = buildingId ? sceneRegistry.nodes.get(buildingId as AnyNodeId) : undefined
  world.set(0, surface.levelElevation + surface.elevation, 0)
  building?.localToWorld(world)
  const worldY = world.y
  drawnOn.constant = -worldY
  if (!ray.intersectPlane(drawnOn, world)) return null
  local.copy(world)
  building?.worldToLocal(local)
  return {
    elevation: surface.elevation,
    sourceNodeId: surface.id as PointerSupportSurface['sourceNodeId'],
    supportSlabId: null,
    localPoint: [local.x, local.y, local.z],
    worldY,
    worldPoint: [world.x, world.y, world.z],
  }
}

/** The surface a canvas event points at, tops of nodes included; null in the plan view. */
export function pointedRunSurface({
  localRay,
  localFrameId,
  position,
}: GridEvent): PointerSupportSurface | null {
  if (!localRay) return null
  const ray = pointerRay.set(world.fromArray(localRay.origin), local.fromArray(localRay.direction))
  const frame = localFrameId ? sceneRegistry.nodes.get(localFrameId) : undefined
  if (frame) ray.applyMatrix4(frame.matrixWorld)
  if (drawingSurface()) return pointedDrawingSurface(ray)
  return resolvePointerSupportSurface(null, position, {
    includeNodeTopSurfaces: true,
    pointerRay: ray,
  })
}

/** The plane the walls an end landed on stand at; null when they disagree or are not drawn yet. */
function joinedPlane(
  ids: readonly string[],
  nodes: Readonly<Record<string, AnyNode>>,
): HorizontalConstructionPlane | null {
  const { buildingId, levelId } = useViewer.getState().selection
  const building = buildingId ? sceneRegistry.nodes.get(buildingId as AnyNodeId) : undefined
  const level = levelId ? sceneRegistry.nodes.get(levelId as AnyNodeId) : undefined
  let found: HorizontalConstructionPlane | null = null
  for (const id of ids) {
    const wall = nodes[id] as (AnyNode & { supportSlabId?: string | null }) | undefined
    const mesh = sceneRegistry.nodes.get(id as AnyNodeId)
    if (!wall || wall.parentId !== levelId || !mesh) continue
    mesh.getWorldPosition(world)
    local.copy(world)
    building?.worldToLocal(local)
    const localY = local.y
    local.copy(world)
    level?.worldToLocal(local)
    const supportSlabId = wall.supportSlabId ?? null
    if (
      found &&
      (Math.abs(found.worldY - world.y) > 1e-4 ||
        Math.abs((found.elevation ?? local.y) - local.y) > 1e-4 ||
        found.supportSlabId !== supportSlabId)
    )
      return null
    found = {
      localY,
      worldY: world.y,
      elevation: local.y,
      supportSlabId,
      sourceNodeId: wall.id as AnyNodeId,
    }
  }
  return found
}

const onPlane = (plane: HorizontalConstructionPlane, flat = false): DrawnRunPlane => ({
  elevation: plane.elevation,
  supportSlabId: plane.supportSlabId,
  sourceNodeId: plane.sourceNodeId,
  flat,
  plane,
})

/** Where a run started at `point` stands. The plan view reads the ground alone. */
export function drawnRunPlane(
  point: readonly [number, number],
  targetIds: readonly string[],
  canvas: { event: GridEvent; pointed: PointerSupportSurface | null } | null,
): DrawnRunPlane {
  const nodes = useScene.getState().nodes
  if (canvas) {
    const { event, pointed } = canvas
    const joined = pointed?.sourceNodeId ? null : joinedPlane(targetIds, nodes)
    return onPlane(
      resampleTerrainConstructionPlane(
        joined ?? resolveEventConstructionPlane(event, pointed),
        point,
      ),
      pointed?.sourceNodeId != null,
    )
  }
  const { levelId } = useViewer.getState().selection
  return {
    elevation: levelId ? terrainSupportLift(nodes, levelId, point[0], point[1]) : null,
    supportSlabId: null,
    sourceNodeId: null,
    flat: false,
    plane: null,
  }
}

/** Where a line started at `point` in the plan view stands: on the highest floor there. */
export function floorRunBase([x, z]: readonly [number, number]): DrawnRunBase {
  const { levelId } = useViewer.getState().selection
  const pointed = levelId
    ? spatialGridManager.getPointedSupportSurface(levelId, [x, 10_000, z], [0, -1, 0])
    : null
  return {
    elevation: pointed?.slabId
      ? pointed.elevation
      : levelId
        ? levelBaseElevationAt(useScene.getState().nodes, levelId, x, z)
        : null,
    supportSlabId: pointed?.slabId ?? GROUND_SUPPORT_ID,
    sourceNodeId: null,
    flat: false,
  }
}

/** Where a run pulled out of `sourceId` stands: on what the source stands on. */
export function pulledRunPlane(
  sourceId: string,
  start: readonly [number, number],
  canvas: boolean,
): DrawnRunPlane {
  const plane = canvas
    ? (joinedPlane([sourceId], useScene.getState().nodes) ?? resolveLevelConstructionPlane())
    : null
  return plane ? onPlane(plane) : drawnRunPlane(start, [], null)
}

/** A run on open ground keeps the ground it started on, whatever its last click points at. */
export const holdsGround = (base: DrawnRunBase) => base.supportSlabId === GROUND_SUPPORT_ID
