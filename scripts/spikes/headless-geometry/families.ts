// Per family: which builder makes the triangles, where they are placed, and what is refused.
//
// Placement follows `worldPose` (with the stair definitions registered) wherever it agrees with
// what the viewer draws, and the viewer's own rule where it does not; every disagreement is
// recorded with its size. Everything here runs inside `withSpatialGrid` over a snapshot grid of
// the document, so the support queries the builders make read the document, never the editor's
// singleton grid.
import {
  type AnyNode,
  calculateLevelMiters,
  computeSegmentTransforms,
  createStairFlightFromStair,
  type DoorNode,
  getDoorOpeningSize,
  getFloorStackedPosition,
  getOpeningWallCut,
  getWallBodyCenterOffset,
  isRailingWall,
  measureStairDetail,
  openingHostFacing,
  resolveLevelId,
  type SlabNode,
  type StairNode,
  type StairSegmentNode,
  sceneRegistry,
  stairSegmentConstructionError,
  stairSegmentDetailError,
  type WallMiterData,
  type WallNode,
} from '@pascal-app/core'
import { activeSpatialGrid } from '@pascal-app/core/spatial-grid'
import * as THREE from 'three'
import { buildDoorPreviewMesh } from './door-geometry'
import { buildGeometryContext } from './geometry-context'
import { composeFrame, type Frame, frameGap, frameMatrix, pointIn, TriangleSink } from './mesh'
import type { Family, Opening, Part } from './output'
import type { Nodes } from './scene'
import { buildSlabGeometry } from './slab-geometry'
import { buildStairSegmentGeometry } from './stair-geometry'
import { HeadlessUnsupported } from './unsupported'
import { buildWallGeometry } from './wall-geometry'

/** Frames closer than this (metres, and unit-axis components) are the same placement. */
const SAME_PLACEMENT = 1e-6

export type Built = {
  status: 'ok'
  sink: TriangleSink
  producedBy: string
  parts?: Part[]
  opening?: Opening
}
export type Refused = { status: 'none' | 'unsupported'; reason: string }
export type Outcome = Built | Refused

export class BuildContext {
  /** Node id → how far `worldPose` is from where the viewer draws it (metres), where they differ. */
  readonly disagreements = new Map<string, number>()
  private readonly miters = new Map<string, WallMiterData>()
  private readonly wallFrames = new Map<string, Frame>()
  private readonly stairFrames = new Map<string, Frame>()

  constructor(
    readonly nodes: Nodes,
    readonly materials: Readonly<Record<string, unknown>>,
    /** `worldPose` of every node, resolved before any builder ran. */
    private readonly poses: ReadonlyMap<string, Frame | null>,
  ) {}

  pose(id: string): Frame {
    const pose = this.poses.get(id)
    if (!pose) throw new HeadlessUnsupported(`no world pose for ${id}`)
    return pose
  }

  /** `worldPose` where it agrees with the viewer's frame, else the viewer's (recorded). */
  placed(id: string, viewer: Frame): Frame {
    const pose = this.poses.get(id)
    const gap = pose ? frameGap(pose, viewer) : Number.POSITIVE_INFINITY
    if (pose && gap <= SAME_PLACEMENT) return pose
    this.disagreements.set(id, gap)
    return viewer
  }

  levelMiters(levelId: string): WallMiterData {
    let miters = this.miters.get(levelId)
    if (!miters) {
      const level = this.nodes[levelId]
      const walls =
        level?.type === 'level'
          ? level.children
              .map((id) => this.nodes[id])
              .filter((node): node is WallNode => node?.type === 'wall')
          : []
      miters = calculateLevelMiters(walls)
      this.miters.set(levelId, miters)
    }
    return miters
  }

  /** As `WallSystem.updateWallGeometry` asks it, from the grid in scope. */
  wallSupport(wall: WallNode) {
    return activeSpatialGrid().getSlabSupportForWall(
      resolveLevelId(wall, this.nodes as Record<string, AnyNode>),
      wall.start,
      wall.end,
      wall.curveOffset ?? 0,
      wall.thickness,
      wall.supportSlabId,
      undefined,
      wall.supportOffset,
      wall.justification,
    )
  }

  /**
   * The viewer's wall mesh: in its level, at `start` on the elected support, turned to its chord
   * (`updateWallGeometry`: `mesh.position.set(start.x, slabElevation, start.z)`,
   * `mesh.rotation.y = -angle`).
   */
  wallFrame(wall: WallNode): Frame {
    let frame = this.wallFrames.get(wall.id)
    if (!frame) {
      const level = this.pose(resolveLevelId(wall, this.nodes as Record<string, AnyNode>))
      const angle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
      const viewer = composeFrame(
        level,
        [wall.start[0], this.wallSupport(wall).elevation, wall.start[1]],
        [0, -angle, 0],
      )
      frame = this.placed(wall.id, viewer)
      this.wallFrames.set(wall.id, frame)
    }
    return frame
  }

  /**
   * The viewer's stair group: at its stored x and z, lifted onto its floor on a level
   * (`StairSystem.syncStairGroupElevation`: `getFloorStackedPosition`), turned by its yaw.
   */
  stairFrame(stair: StairNode): Frame {
    let frame = this.stairFrames.get(stair.id)
    if (!frame) {
      const parent = stair.parentId ? this.nodes[stair.parentId] : undefined
      const y =
        parent?.type === 'level'
          ? getFloorStackedPosition({
              node: stair,
              nodes: this.nodes as Record<string, AnyNode>,
              position: stair.position,
              rotation: stair.rotation,
            })[1]
          : stair.position[1]
      const viewer = composeFrame(
        this.pose(stair.parentId ?? ''),
        [stair.position[0], y, stair.position[2]],
        [0, stair.rotation, 0],
      )
      frame = this.placed(stair.id, viewer)
      this.stairFrames.set(stair.id, frame)
    }
    return frame
  }
}

const unsupported = (reason: string): Refused => ({ status: 'unsupported', reason })
const none = (reason: string): Refused => ({ status: 'none', reason })

function nonStandardWall(wall: WallNode): string | null {
  if (wall.wallType === 'curtain')
    return 'curtain wall: drawn through the geometry adapter in packages/nodes/src/wall/curtain-wall-adapter.ts, which imports the @pascal-app/viewer root'
  if (isRailingWall(wall))
    return 'railing wall: drawn through the geometry adapter in packages/nodes/src/wall/railing-wall-adapter.ts, which imports the @pascal-app/viewer root'
  return null
}

// ---------------------------------------------------------------------------------------------
// Walls: `generateExtrudedWall` (copied), placed in the viewer's wall frame.

export function buildWall(ctx: BuildContext, wall: WallNode): Outcome {
  const refused = nonStandardWall(wall)
  if (refused) return unsupported(refused)
  for (const childId of wall.children ?? []) {
    const child = ctx.nodes[childId]
    if (child?.type === 'item')
      return unsupported(
        `hosts item ${child.id}: an item's wall cutter is the "cutout" mesh of its loaded model, read from sceneRegistry (collectCutoutBrushes); no model is loaded headless`,
      )
    if ((child?.type === 'door' || child?.type === 'window') && child.source)
      return unsupported(
        `hosts scripted ${child.type} ${child.id}: its cutter is the "cutout" mesh of its compiled artifact, read from sceneRegistry`,
      )
  }
  const levelId = resolveLevelId(wall, ctx.nodes as Record<string, AnyNode>)
  const miters = ctx.levelMiters(levelId)
  const frame = ctx.wallFrame(wall)

  // Shim: `collectCutoutBrushes` returns no cutter at all unless the wall's mesh is registered in
  // core's `sceneRegistry` (it reads the mesh's world matrix to bring item cutters into the wall's
  // frame). A bare mesh placed as `updateWallGeometry` places it stands in while the wall builds.
  const support = ctx.wallSupport(wall)
  const shim = new THREE.Mesh()
  shim.position.set(wall.start[0], support.elevation, wall.start[1])
  shim.rotation.y = -Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
  sceneRegistry.nodes.set(wall.id, shim)
  let geometry: THREE.BufferGeometry
  try {
    geometry = buildWallGeometry(wall, ctx.nodes, miters).geometry
  } finally {
    sceneRegistry.nodes.delete(wall.id)
  }
  const sink = new TriangleSink()
  sink.add(geometry, frameMatrix(frame))
  geometry.dispose()
  if (sink.triangleCount === 0)
    return none('generateExtrudedWall builds an empty geometry for it (no length or no height)')
  return {
    status: 'ok',
    sink,
    producedBy:
      'generateExtrudedWall (packages/viewer/src/systems/wall/wall-system.tsx), copied; inputs as updateWallGeometry gathers them, support from a snapshot spatial grid',
  }
}

// ---------------------------------------------------------------------------------------------
// Slabs: the slab definition's `geometry` (`buildSlabGeometry`, copied without its materials),
// which calls the viewer's `generateSlabGeometry` as it is.

export function buildSlab(ctx: BuildContext, slab: SlabNode): Outcome {
  const context = buildGeometryContext(
    slab,
    ctx.nodes as Record<string, AnyNode>,
    undefined,
    ctx.materials as never,
  )
  const group = buildSlabGeometry(slab, context)
  const viewer = ctx.pose(slab.parentId ?? '')
  const frame = ctx.placed(slab.id, viewer)
  const sink = new TriangleSink()
  sink.addObject(group, frameMatrix(frame))
  group.traverse((object) => (object as THREE.Mesh).geometry?.dispose())
  if (sink.triangleCount === 0)
    return none('buildSlabGeometry emits no mesh for it (its polygon collapses or is fully holed)')
  return {
    status: 'ok',
    sink,
    producedBy:
      'buildSlabGeometry (packages/nodes/src/slab/geometry.ts), copied without materials; it calls generateSlabGeometry (packages/viewer/src/systems/slab/slab-system.tsx) as it is',
  }
}

// ---------------------------------------------------------------------------------------------
// Doors: the viewer's door builder (copied), in the wall frame at `getOpeningWallPlacement`.

/** `frame`: on the door's root (jambs, head, stops, threshold, casing, hinge jamb parts, tracks). */
function doorPart(mesh: THREE.Object3D, root: THREE.Object3D): Part['name'] {
  let top = mesh
  while (top.parent && top.parent !== root) top = top.parent
  if (top === mesh) return 'frame'
  // Sidelights and transom: their frame members are the opening's frame, their glass fills it.
  if (top.name === 'door-fixed-lights') return mesh.userData.slotId === 'frame' ? 'frame' : 'leaf'
  // Every other group on the root is a leaf: swing leaves (`pascalSwingLeaf`), sliding, pocket,
  // barn, folding, sectional and tilt-up panels, the roll-up curtain.
  return 'leaf'
}

export function buildDoor(ctx: BuildContext, door: DoorNode): Outcome {
  if (door.source)
    return unsupported(
      'scripted door: the viewer draws its compiled artifact (packages/viewer/src/lib/scripted-opening.ts), a model this spike does not load',
    )
  if (door.roofSegmentId)
    return unsupported(
      'door on a roof segment: placed by RoofFaceHostFrame (packages/nodes/src/shared/roof-face-host.tsx), a React component',
    )
  const wall = door.parentId ? ctx.nodes[door.parentId] : undefined
  if (wall?.type !== 'wall')
    return unsupported('no wall host: the spike builds doors in walls only')
  const refused = nonStandardWall(wall)
  if (refused) return unsupported(`its wall is a ${refused}`)

  const root = buildDoorPreviewMesh(door, ctx.nodes)
  const wallFrame = ctx.wallFrame(wall)
  const viewer = composeFrame(wallFrame, root.position.toArray() as Frame['position'], [
    root.rotation.x,
    root.rotation.y,
    root.rotation.z,
  ])
  const site = frameMatrix(ctx.placed(door.id, viewer))
  const frame = new TriangleSink()
  const leaf = new TriangleSink()
  frame.addObject(root, site, (mesh) => doorPart(mesh, root) === 'frame')
  leaf.addObject(root, site, (mesh) => doorPart(mesh, root) === 'leaf')
  root.traverse((object) => (object as THREE.Mesh).geometry?.dispose())
  const parts: Part[] = []
  if (frame.triangleCount > 0)
    parts.push({ name: 'frame', firstTriangle: 0, triangleCount: frame.triangleCount })
  if (leaf.triangleCount > 0)
    parts.push({
      name: 'leaf',
      firstTriangle: frame.triangleCount,
      triangleCount: leaf.triangleCount,
    })
  frame.append(leaf)
  if (frame.triangleCount === 0)
    return none('the viewer draws nothing for it (an opening with no casing)')

  // The rough opening the wall's cutter removes (`createOpeningCutoutBrush`), on the body's mid-plane.
  const support = ctx.wallSupport(wall)
  const cut = getOpeningWallCut(wall, door, ctx.nodes as never, support)
  const size = getDoorOpeningSize(door)
  const x = door.position[0] - size.leafOffsetX * openingHostFacing(door)
  const opening: Opening = {
    wallId: wall.id,
    center: pointIn(wallFrame, [
      x,
      (cut.bottom + cut.top) / 2 - support.elevation,
      getWallBodyCenterOffset(wall),
    ]),
    axis: wallFrame.axes[0],
    normal: wallFrame.axes[2],
    width: size.width,
    height: cut.top - cut.bottom,
    clearWidth: door.openingKind === 'opening' ? size.width : size.width - 2 * door.frameThickness,
    operationState: door.operationState ?? 0,
  }
  return {
    status: 'ok',
    sink: frame,
    parts,
    opening,
    producedBy:
      'buildDoorPreviewMesh / updateDoorMesh (packages/viewer/src/systems/door/door-system.tsx), copied with placeholder materials and the document passed in place of the editor store; posed at rest at its stored operationState',
  }
}

// ---------------------------------------------------------------------------------------------
// Stairs and their segments: the viewer's segment generator (copied), along the stair's chain.

function stairSegments(ctx: BuildContext, stair: StairNode): StairSegmentNode[] {
  return (stair.children ?? [])
    .map((id) => ctx.nodes[id])
    .filter((node): node is StairSegmentNode => node?.type === 'stair-segment')
}

const SEGMENT_PRODUCER =
  'generateStairSegmentGeometry (packages/viewer/src/systems/stair/stair-system.tsx), copied; one segment of updateMergedStairGeometry, in its frame along the stair chain'

export function buildStair(ctx: BuildContext, stair: StairNode): Outcome {
  if (stair.stairType === 'curved' || stair.stairType === 'spiral')
    return unsupported(
      `${stair.stairType} stair: its body is CurvedStairBody in packages/nodes/src/stair/renderer.tsx, a React component`,
    )
  if (stairSegments(ctx, stair).length > 0)
    return none(
      'a straight stair is drawn as its segments (the merged-stair mesh is their geometry along the chain); railings, guards, the walking line and a surface transition are not built (out of scope)',
    )
  // A straight stair with no segments draws the flight its own fields describe.
  const flight = createStairFlightFromStair(stair, ctx.nodes as never)
  if (measureStairDetail(stair, [flight]).error)
    return none(`the viewer draws it empty: ${measureStairDetail(stair, [flight]).error}`)
  const [transform] = computeSegmentTransforms([flight])
  const geometry = buildStairSegmentGeometry(flight, transform!.position[1], stair)
  const sink = new TriangleSink()
  sink.add(
    geometry,
    frameMatrix(
      composeFrame(ctx.stairFrame(stair), transform!.position, [0, transform!.rotation, 0]),
    ),
  )
  return { status: 'ok', sink, producedBy: `${SEGMENT_PRODUCER}; the stair's own flight` }
}

export function buildStairSegment(ctx: BuildContext, segment: StairSegmentNode): Outcome {
  const stair = segment.parentId ? ctx.nodes[segment.parentId] : undefined
  if (stair?.type !== 'stair') return unsupported('no stair parent')
  if (stair.stairType === 'curved' || stair.stairType === 'spiral')
    return none(`the viewer does not draw the segments of a ${stair.stairType} stair`)
  const segments = stairSegments(ctx, stair)
  const detail = measureStairDetail(stair, segments).error
  if (detail) return none(`the viewer draws its stair empty: ${detail}`)
  const error = stairSegmentDetailError(segment) || stairSegmentConstructionError(segment, stair)
  if (error) return none(`the viewer draws it empty: ${error}`)
  const index = segments.findIndex((candidate) => candidate.id === segment.id)
  const transform = computeSegmentTransforms(segments)[index]!
  const geometry = buildStairSegmentGeometry(segment, transform.position[1], stair)
  const viewer = composeFrame(ctx.stairFrame(stair), transform.position, [0, transform.rotation, 0])
  const sink = new TriangleSink()
  sink.add(geometry, frameMatrix(ctx.placed(segment.id, viewer)))
  geometry.dispose()
  if (sink.triangleCount === 0) return none('its generated geometry draws no triangle')
  return { status: 'ok', sink, producedBy: SEGMENT_PRODUCER }
}

export const BUILDERS: Record<Family, (ctx: BuildContext, node: never) => Outcome> = {
  wall: buildWall,
  slab: buildSlab,
  door: buildDoor,
  stair: buildStair,
  'stair-segment': buildStairSegment,
}
