import { getFloorPlacedFootprints } from '../hooks/spatial-grid/floor-placed-footprints'
import { createElementTransformResolver } from '../lib/element-transform'
import { floorConstructionLift, liftedManualSlab } from '../lib/floor-construction-lift'
import { floorFinishTopAt } from '../lib/floor-script'
import {
  getSlabSupportElevationForFootprint,
  pointInSolidSlab,
  selectSlabSupportForItem,
} from '../lib/item-slab-support'
import { getOpeningWallPlacement, getOpeningWallPlanPlacement } from '../lib/opening-floor-datum'
import { getRenderableSlabPolygon, prepareSlabPolygonContext } from '../lib/slab-polygon'
import { levelBaseElevationAt } from '../lib/terrain-support-query'
import { coreDefinition } from '../registry/core-definitions'
import { capabilityOf } from '../registry/registry'
import type { FrameContext } from '../registry/types'
import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import {
  isNativeRoofSegment,
  isNativeSlab,
  isNativeStair,
  isNativeStairSegment,
  isNativeWall,
  isNativeWindow,
} from '../schema/element-base-kinds'
import { getBlockFaceFrame } from '../schema/nodes/block'
import type { CabinetModuleNode, CabinetNode } from '../schema/nodes/cabinet'
import type { CeilingNode } from '../schema/nodes/ceiling'
import type { ChimneyNode } from '../schema/nodes/chimney'
import type { DoorNode } from '../schema/nodes/door'
import { getDormerWallFaceFrame } from '../schema/nodes/dormer'
import type { ElementLike } from '../schema/nodes/element'
import type { ItemNode } from '../schema/nodes/item'
import type { LevelNode } from '../schema/nodes/level'
import { getRoofSegmentSurfaceY } from '../schema/nodes/roof-segment'
import { getRoofWallFaceFrame, roofFacePointToSegment } from '../schema/nodes/roof-segment-walls'
import type { ShelfNode } from '../schema/nodes/shelf'
import type { SkylightNode } from '../schema/nodes/skylight'
import type { SlabNode } from '../schema/nodes/slab'
import type { SolarPanelNode } from '../schema/nodes/solar-panel'
import type { StairSegmentNode } from '../schema/nodes/stair-segment'
import type { WallNode } from '../schema/nodes/wall'
import type { WindowNode } from '../schema/nodes/window'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { resolveCeilingHeight } from '../services/level-height'
import { getLevelElevations } from '../services/storey'
import { hasSlabSlope } from '../systems/slab/slab-slope'
import { computeWallSlabSupport } from '../systems/slab/slab-support'
import { computeSegmentTransforms } from '../systems/stair/stair-footprint'
import { getWallLocalFaceZ, getWallMountedItemZ } from '../systems/wall/wall-frame'
import type { ProceduralItemNode } from './node'
import type { QueryNodes } from './query'
import { evaluateRecipe, type Vec3 } from './recipe'
import { composeFrames, type Frame, frame, IDENTITY_FRAME, transformPoint } from './spatial'

/*
 * Each built-in kind's frame: where its own geometry and its hosted children are expressed, in its
 * parent's frame, as the viewer places its object. Pure functions of the scene a FrameContext
 * carries, so a headless host resolves them with no definitions registered; each built-in
 * definition contributes the same function as its `frame`. See wiki/architecture/frames.md.
 */

/**
 * True while `nodeLevelFrame`'s plan-only walk runs: heights that need the rest of the scene (a
 * support, a ceiling height, a floor lift) are taken as 0. Only the walk sets it, for its
 * synchronous duration, so a contribution can neither see nor forge it.
 */
let planOnlyWalk = false

/** Runs a walk in plan-only mode or not, restoring the mode of an enclosing walk after it. */
export function inPlanMode<T>(planOnly: boolean, walk: () => T): T {
  const enclosing = planOnlyWalk
  planOnlyWalk = planOnly
  try {
    return walk()
  } finally {
    planOnlyWalk = enclosing
  }
}

/** Objects that compose their local placement with the frame of another furnishing. */
export function isFurnishing(
  node: AnyNode | undefined | null,
): node is ItemNode | ProceduralItemNode {
  return node?.type === 'item' || node?.type === 'procedural-item'
}

export function isProceduralItem(node: unknown): node is ProceduralItemNode {
  return Boolean(
    node && typeof node === 'object' && 'type' in node && node.type === 'procedural-item',
  )
}
function ownNode(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  id: string | null | undefined,
): AnyNode | undefined {
  return typeof id === 'string' && Object.hasOwn(nodes, id) ? nodes[id] : undefined
}

export function proceduralLocalPose(node: ProceduralItemNode, nodes: QueryNodes) {
  const position = [...node.position] as Vec3,
    rotation = [...node.rotation] as Vec3
  if (
    node.recipe.mounting?.attachTo === 'ceiling' &&
    node.parentId &&
    ownNode(nodes, node.parentId)?.type === 'ceiling'
  ) {
    const reference = evaluateRecipe(node.recipe, node.parameters).surfaces.find(
      (s) => s.id === node.recipe.mounting?.reference,
    )
    if (!reference) throw new Error('Missing mounting reference')
    const offset = transformPoint(frame([0, 0, 0], rotation), reference.position)
    for (let i = 0; i < 3; i++) position[i] = position[i]! - offset[i]!
    return { position, rotation }
  }
  if (!node.wallId) return { position, rotation }
  const wall = ownNode(nodes, node.wallId)
  if (!isNativeWall(wall)) throw new Error('Missing wall host')
  const reference = evaluateRecipe(node.recipe, node.parameters).surfaces.find(
    (s) => s.id === node.recipe.mounting?.reference,
  )
  if (!reference) throw new Error('Missing mounting reference')
  const sign = node.side === 'back' ? -1 : 1
  rotation[1] = sign < 0 ? Math.PI : 0
  position[0] -= reference.position[0] * sign
  position[1] -= reference.position[1]
  position[2] =
    sign *
    (getWallLocalFaceZ(wall, sign > 0 ? 'a' : 'b') * sign -
      reference.position[2] +
      node.position[2])
  return { position, rotation }
}

import { proceduralFootprint } from './footprint'

export { proceduralFootprint }

type LevelSurfaces = {
  slabs: SlabNode[]
  walls: WallNode[]
  /** The slabs at their construction height, and each one's outline as it is drawn. */
  supports: () => { slabs: SlabNode[]; outline: (slab: SlabNode) => [number, number][] }
}
const surfacesMemo = new WeakMap<object, { version: number; byLevel: Map<string, LevelSurfaces> }>()

function readLevelSurfaces(nodes: FrameContext['nodes'], levelId: string): LevelSurfaces {
  // An indexed read: frames resolve per pose, never by enumerating the scene.
  const siblings = queryNodes(nodes, { type: ['slab', 'wall'], parentId: levelId })
  const slabs = siblings.filter((n): n is SlabNode => isNativeSlab(n) && Array.isArray(n.polygon))
  const walls = siblings.filter((n): n is WallNode => isNativeWall(n) && Array.isArray(n.start))
  let supports: ReturnType<LevelSurfaces['supports']> | undefined
  return {
    slabs,
    walls,
    supports: () => {
      if (supports) return supports
      const lifted = slabs.map((slab) => liftedManualSlab(nodes, slab))
      const outlines = new Map<SlabNode, [number, number][]>()
      let prepared: ReturnType<typeof prepareSlabPolygonContext> | undefined
      supports = {
        slabs: lifted,
        outline: (slab) => {
          let outline = outlines.get(slab)
          if (!outline) {
            prepared ??= prepareSlabPolygonContext({ walls, siblingSlabs: lifted })
            outline = getRenderableSlabPolygon(slab, prepared)
            outlines.set(slab, outline)
          }
          return outline
        },
      }
      return supports
    },
  }
}

/** A level's floors and walls, read once for every pose asked of the same unchanged record. */
function levelSurfaces(nodes: FrameContext['nodes'], levelId: string): LevelSurfaces {
  const version = nodeRecordVersion(nodes)
  if (version === undefined) return readLevelSurfaces(nodes, levelId)
  let entry = surfacesMemo.get(nodes)
  if (!entry || entry.version !== version) {
    entry = { version, byLevel: new Map() }
    surfacesMemo.set(nodes, entry)
  }
  let surfaces = entry.byLevel.get(levelId)
  if (!surfaces) {
    surfaces = readLevelSurfaces(nodes, levelId)
    entry.byLevel.set(levelId, surfaces)
  }
  return surfaces
}

/** The height of the slab or ground under a node that stands directly on a level. */
function floorLift(node: AnyNode, nodes: FrameContext['nodes'], builtinOnly = false): number {
  if (!node.parentId || ownNode(nodes, node.parentId)?.type !== 'level' || !('position' in node))
    return 0
  const levelId = node.parentId
  const nodesRecord = nodes as Record<string, AnyNode>
  const position = node.position as Vec3
  const supportSlabId = (node as { supportSlabId?: string }).supportSlabId
  const capability = builtinOnly
    ? coreDefinition(node).floorPlaced
    : capabilityOf(node, 'floorPlaced')
  const ground =
    levelBaseElevationAt(nodesRecord, levelId, position[0], position[2]) +
    floorConstructionLift(nodesRecord, node)
  if (supportSlabId === 'ground') return ground
  const supports = levelSurfaces(nodes, levelId).supports()
  const supportSlabs = supports.slabs.map((slab) => liftedManualSlab(nodesRecord, slab))
  if (!capability) return 0
  const footprints = getFloorPlacedFootprints(capability, node, { nodes: nodesRecord })
  const pinnedSlab =
    supportSlabId && footprints.length > 1
      ? supportSlabs.find((slab) => slab.id === supportSlabId)
      : undefined
  let pinnedOriginCap: number | undefined
  if (pinnedSlab && hasSlabSlope(pinnedSlab)) {
    const pinnedOutline = supports.outline(pinnedSlab)
    let originMax = Number.NEGATIVE_INFINITY
    for (const footprint of footprints) {
      const resolvedFootprint = { ...footprint, position: footprint.position ?? position }
      if (
        !pointInSolidSlab(
          resolvedFootprint.position[0],
          resolvedFootprint.position[2],
          pinnedOutline,
          pinnedSlab.holes,
        )
      ) {
        continue
      }
      const elev = getSlabSupportElevationForFootprint(pinnedSlab, resolvedFootprint, pinnedOutline)
      if (elev > originMax) originMax = elev
    }
    if (originMax !== Number.NEGATIVE_INFINITY) pinnedOriginCap = originMax
  }
  const supportFor = (footprint: { position: Vec3; dimensions: Vec3; rotation: Vec3 }) =>
    selectSlabSupportForItem(supportSlabs, footprint, supports.outline, {
      preferredSlabId: supportSlabId,
      originFloorCap: pinnedOriginCap,
    })
  const onSlab = (
    slab: SlabNode,
    footprint: { position: Vec3; dimensions: Vec3; rotation: Vec3 },
  ) => {
    const at = footprint.position
    const finished = floorFinishTopAt(nodesRecord, levelId, slab.id, at[0], at[2])
    return Number.isFinite(finished)
      ? finished!
      : getSlabSupportElevationForFootprint(slab, footprint, supports.outline(slab))
  }
  const elected = footprints.map((footprint) => {
    const resolvedFootprint = { ...footprint, position: footprint.position ?? position }
    return { slab: supportFor(resolvedFootprint), footprint: resolvedFootprint }
  })
  const preferred = ownNode(nodes, supportSlabId)
  const prefersBase = isNativeSlab(preferred) && preferred.plateRole === 'base'
  let pinned = Number.NEGATIVE_INFINITY
  for (const { slab, footprint: fp } of elected) {
    if (slab && (slab.id === supportSlabId || (prefersBase && slab.plateRole === 'platform'))) {
      const elevation = onSlab(slab, fp)
      if (elevation > pinned) pinned = elevation
    }
  }
  if (pinned !== Number.NEGATIVE_INFINITY) return pinned
  return elected.length
    ? Math.max(...elected.map(({ slab, footprint: fp }) => (slab ? onSlab(slab, fp) : ground)))
    : ground
}

/** `local` set on the surface of a procedural-item parent that attaches the node, if one does. */
function onAttachmentSurface(node: AnyNode, { parent }: FrameContext, local: Frame): Frame {
  if (
    !(
      parent?.type === 'procedural-item' &&
      parent.attachments &&
      Object.hasOwn(parent.attachments, node.id) &&
      parent.attachments[node.id] !== undefined
    )
  )
    return local
  const surface = evaluateRecipe(parent.recipe, parent.parameters).surfaces.find(
    (s) => s.id === parent.attachments[node.id],
  )
  if (!surface) throw new Error('Missing attachment surface')
  return composeFrames(frame(surface.position, surface.rotation), local)
}

/** Hosted elements store their pose in a surface chart, relative to one host placement. */
export function elementFrame(node: ElementLike, ctx: FrameContext): Frame {
  if (node.surfaceBinding) return frame(node.position, node.rotation)
  if (!node.hostedBy) return frame(node.position, node.rotation)
  const matrix = createElementTransformResolver({
    get: (id) => ctx.nodes[id],
    query: () => [],
    view: () => ({ nodes: ctx.nodes }),
  }).relativeToParent(node.id)
  return {
    position: [matrix[12]!, matrix[13]!, matrix[14]!],
    axes: [
      [matrix[0]!, matrix[1]!, matrix[2]!],
      [matrix[4]!, matrix[5]!, matrix[6]!],
      [matrix[8]!, matrix[9]!, matrix[10]!],
    ],
  }
}

/**
 * The default frame, for a kind that contributes none: the node's stored placement on its parent.
 * `position` (absent: the origin) turned by `rotation` (a number: a yaw about +Y; a 3-tuple: an
 * XYZ Euler; absent: none), raised by the floor lift when it stands directly on a level and its
 * kind's `floorPlaced` applies (or it declares none), on its parent's attachment surface if any.
 */
export function storedPlacementFrame(node: AnyNode, ctx: FrameContext): Frame {
  const transform = node as { position?: Vec3; rotation?: Vec3 | number }
  const rotation =
    typeof transform.rotation === 'number'
      ? ([0, transform.rotation, 0] as Vec3)
      : transform.rotation
  const position = [...(transform.position ?? [0, 0, 0])] as Vec3
  const capability = ctx.builtinOnly
    ? coreDefinition(node).floorPlaced
    : capabilityOf(node, 'floorPlaced')
  if (
    !('surfaceBinding' in node && node.surfaceBinding) &&
    (!capability?.applies || capability.applies(node))
  ) {
    if (!planOnlyWalk)
      position[1] += ctx.floorLift?.(node) ?? floorLift(node, ctx.nodes, ctx.builtinOnly)
  }
  return onAttachmentSurface(node, ctx, frame(position, rotation ?? [0, 0, 0]))
}

/** A level stands on its building at its stacked base Y, construction displacement included. */
export function stackedLevelFrame(node: LevelNode, { nodes }: FrameContext): Frame {
  return frame([
    0,
    getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(node.id)?.baseY ?? 0,
    0,
  ])
}

/**
 * A wall's frame starts at `start` on its support (the slab or ground under it, `supportOffset`
 * included, as the wall system places the wall) and runs +X along its chord to `end`, +Y up.
 */
export function wallFrame(node: WallNode, ctx: FrameContext): Frame {
  const rotation: Vec3 = [
    0,
    -Math.atan2(node.end[1] - node.start[1], node.end[0] - node.start[0]),
    0,
  ]
  if (planOnlyWalk) return frame([node.start[0], 0, node.start[1]], rotation)
  const { nodes } = ctx
  const levelId = node.parentId ?? ''
  const { slabs, walls } = levelSurfaces(nodes, levelId)
  const ground = levelBaseElevationAt(
    nodes as Record<string, AnyNode>,
    levelId,
    node.start[0],
    node.start[1],
  )
  const support = computeWallSlabSupport(
    node,
    slabs,
    walls,
    node.supportSlabId,
    undefined,
    ground,
    nodes,
  )
  return frame([node.start[0], support.elevation, node.start[1]], rotation)
}

/**
 * A ceiling's frame is its underside: its level raised to the ceiling height, less the renderer's
 * 1 cm inset.
 */
export function ceilingFrame(node: CeilingNode, ctx: FrameContext): Frame {
  if (planOnlyWalk) return IDENTITY_FRAME
  return frame([0, resolveCeilingHeight(node, ctx.nodes as Record<AnyNodeId, AnyNode>) - 0.01, 0])
}

/** A slab's polygon and `elevation` are its level's data: it is placed in its parent's frame. */
export function slabFrame(): Frame {
  return IDENTITY_FRAME
}

/**
 * A door or window in a wall stands where the wall cuts it (`getOpeningWallPlacement`): on the wall
 * body's mid-plane, on the arc of a curved wall, seated on the floor under it. On a roof segment's
 * wall or a dormer's wall, the face frame followed by the stored placement.
 */
export function openingFrame(node: DoorNode | WindowNode, ctx: FrameContext): Frame {
  const { parent } = ctx
  const face =
    isNativeRoofSegment(parent) && node.roofFace
      ? getRoofWallFaceFrame(parent, node.roofFace)
      : parent?.type === 'dormer' && isNativeWindow(node)
        ? getDormerWallFaceFrame(parent, node.dormerFace ?? 'front')
        : null
  if (face)
    return composeFrames(frame(face.origin, [0, face.yaw, 0]), storedPlacementFrame(node, ctx))
  if (!isNativeWall(parent) || node.roofSegmentId) return storedPlacementFrame(node, ctx)
  const placement = planOnlyWalk
    ? getOpeningWallPlanPlacement(parent, node)
    : getOpeningWallPlacement(parent, node, ctx.nodes)
  return placement ? frame(placement.position, placement.rotation) : storedPlacementFrame(node, ctx)
}

/**
 * Items, shelves, cabinets, cabinet modules and procedural items: the stored pose (a procedural
 * item's mounting pose on its wall or ceiling) on the roof segment's wall face it stands on
 * (`roofFace`), on the block face it stands on (`blockFaceId`, origin at the face centroid, x
 * horizontal, z the outward normal), or on its parent, its attachment surface if any, raised by
 * the floor lift when the parent is a level. A wall-mounted item stands at the depth the item
 * system seats it at (`getWallMountedItemZ`): a wall item off the wall body's mid-plane, a
 * wall-side item on the face of the wall or roof segment wall it hangs from.
 */
export function itemFrame(
  node: ItemNode | ShelfNode | CabinetNode | CabinetModuleNode | ProceduralItemNode,
  ctx: FrameContext,
): Frame {
  if (
    'surfaceBinding' in node &&
    node.surfaceBinding &&
    !(node?.type === 'procedural-item' && node.recipe.mounting)
  )
    return frame(node.position, node.rotation)
  const { nodes, parent } = ctx
  const pose =
    node?.type === 'procedural-item'
      ? proceduralLocalPose(node, nodes)
      : {
          position: [...node.position] as Vec3,
          rotation:
            typeof node.rotation === 'number' ? ([0, node.rotation, 0] as Vec3) : node.rotation,
        }
  if (!parent) return frame(pose.position, pose.rotation)
  if (node?.type === 'item') {
    pose.position[2] = getWallMountedItemZ(node, parent) ?? pose.position[2]
    if (isNativeRoofSegment(parent) && node.roofFace) {
      const face = getRoofWallFaceFrame(parent, node.roofFace)
      const local = frame(
        roofFacePointToSegment(parent, node.roofFace, pose.position),
        pose.rotation,
      )
      local.axes = composeFrames(
        frame([0, 0, 0], [0, face.yaw, 0]),
        frame([0, 0, 0], pose.rotation),
      ).axes
      return local
    }
    if (parent.type === 'block' && node.blockFaceId) {
      const face = getBlockFaceFrame(parent.topology, node.blockFaceId)
      if (face) {
        return composeFrames(
          { position: face.origin, axes: [face.xAxis, face.yAxis, face.normal] },
          frame(pose.position, pose.rotation),
        )
      }
      // A deleted blockFaceId on valid topology falls back to raw block-local pose (not a resolved
      // face pose; clearance checks drop unresolved blockFaceId items via hasInvalidItemFaceRef).
    }
  }
  if (parent?.type === 'level' && !planOnlyWalk)
    pose.position[1] += ctx.floorLift?.(node) ?? floorLift(node, nodes, ctx.builtinOnly)
  return onAttachmentSurface(node, ctx, frame(pose.position, pose.rotation))
}

/**
 * A stair segment stands where its stair's attachment chain puts it (`computeSegmentTransforms`),
 * not at its stored `position`, as the stair renders it.
 */
export function stairSegmentFrame(node: StairSegmentNode, ctx: FrameContext): Frame {
  const { nodes, parent } = ctx
  if (isNativeStair(parent)) {
    const segments = (parent.children ?? [])
      .map((id) => nodes[id])
      .filter((n): n is StairSegmentNode => isNativeStairSegment(n))
    const transform =
      computeSegmentTransforms(segments)[segments.findIndex((segment) => segment.id === node.id)]
    if (transform) return frame(transform.position, [0, transform.rotation, 0])
  }
  return storedPlacementFrame(node, ctx)
}

/**
 * A chimney on a roof segment stands on the segment's base (y 0) at its plan position, turned by
 * its yaw: the renderer ignores its stored height.
 */
export function chimneyFrame(node: ChimneyNode, ctx: FrameContext): Frame {
  if (!isNativeRoofSegment(ctx.parent)) return storedPlacementFrame(node, ctx)
  const [x, , z] = node.position
  return frame([x, 0, z], [0, node.rotation ?? 0, 0])
}

/**
 * A solar panel or skylight on a roof segment sits on the segment's structural roof surface at its
 * plan position, turned by its yaw: the renderer ignores its stored height. The renderer's tilt onto
 * the slope and the finished surface (deck and shingles) are not part of the frame.
 */
export function roofSurfaceFrame(node: SolarPanelNode | SkylightNode, ctx: FrameContext): Frame {
  const { parent } = ctx
  if (!isNativeRoofSegment(parent)) return storedPlacementFrame(node, ctx)
  const [x, , z] = node.position
  const y = planOnlyWalk ? 0 : getRoofSegmentSurfaceY(parent, x, z)
  return frame([x, y, z], [0, node.rotation ?? 0, 0])
}

/** A unit groups member zones, often on several levels, and stores no placement: it has no pose. */
export function unitFrame(): null {
  return null
}
