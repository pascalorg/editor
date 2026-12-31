import {
  type AnyNode,
  type AnyNodeId,
  type DrawingPlan,
  type DrawnOutline,
  generateId,
  getActiveRoofHeight,
  getLevelElevations,
  getWallThickness,
  defaultI18n as i18n,
  isNativeRoof,
  isNativeWall,
  isRailingWall,
  type LevelNode,
  type PlacementEditPlan,
  queryNodes,
  type RoofFootprintTarget,
  type RoofHostRefusal,
  RoofNode,
  RoofSegmentNode,
  type RoofType,
  RoofType as RoofTypeSchema,
  resolveLevelId,
  resolveRoofWallTopElevation,
  type WallNode,
} from '@pascal-app/core'
import { roofRefusalWords, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { pickConicalRoof } from './conical-roof'
import { MIN_ROOF_FOOTPRINT } from './definition.render'
import {
  drawnRoofLevelTarget,
  drawnRoofSupport,
  roofLevelTarget,
  roofTargetPlan,
  seatedRoofElevation,
  seatedRoofPlan,
} from './roof-level-target'
import {
  bearingWallThickness,
  type RoofCatchLine,
  roofCatchWalls,
  segmentWallLine,
  settleSegmentOnEdges,
} from './wall-catch'

// Rafters bear on the top plate, as standard trusses do; a raised heel is the segment's Wall Height.
const DEFAULT_HEEL_HEIGHT = 0
const DEFAULT_PITCH_DEG = 40

/** The ids a draft keeps from its first preview to its commit. */
type RoofDraftIds = { roof: RoofNode['id']; segment: RoofSegmentNode['id'] }
const newRoofDraftIds = (): RoofDraftIds => ({
  roof: generateId('roof'),
  segment: generateId('rseg'),
})
const draftIds = (roof: RoofNode['id']): RoofDraftIds => ({
  roof,
  segment: `rseg_${roof.slice(roof.indexOf('_') + 1)}`,
})

export const nextRoofName = (nodes: Readonly<Record<AnyNodeId, AnyNode>>) =>
  `Roof ${queryNodes(nodes, { type: 'roof' }).length + 1}`

function drawnRoofType(defaults: Readonly<Record<string, unknown>>): RoofType {
  const parsed = RoofTypeSchema.safeParse(defaults.roofType)
  return parsed.success ? parsed.data : 'gable'
}

/**
 * Whether a segment turns a quarter so its ridge runs along z. A segment's ridge runs along its own
 * x (its width), so a footprint deeper than it is wide turns for the default long-side ridge; a
 * square one keeps x. `turned` runs the ridge across the footprint.
 */
function ridgeQuarterTurn(width: number, depth: number, turned: boolean): boolean {
  const alongDepth = depth > width + 1e-6
  return turned ? !alongDepth : alongDepth
}

function segmentFootprint(
  footprintWidth: number,
  footprintDepth: number,
  turned: boolean,
  parentRotation = 0,
) {
  const quarterTurn = ridgeQuarterTurn(footprintWidth, footprintDepth, turned)
  return {
    width: quarterTurn ? footprintDepth : footprintWidth,
    depth: quarterTurn ? footprintWidth : footprintDepth,
    rotation: -parentRotation + (quarterTurn ? Math.PI / 2 : 0),
  }
}

export function resolveRoofFootprintElevation(
  targetLevelId: LevelNode['id'],
  target: RoofFootprintTarget,
  nodes: Readonly<Record<string, AnyNode>>,
): number {
  const completeNodes = nodes as Record<string, AnyNode>
  const elevations = getLevelElevations(completeNodes)
  // A railing is a guard round a deck or a porch, not a wall: the roof never sits on its top.
  const tops = target.wallIds.flatMap((id) => {
    const wall = nodes[id]
    return isNativeWall(wall) && !isRailingWall(wall)
      ? [resolveRoofWallTopElevation(targetLevelId, wall, completeNodes, elevations)]
      : []
  })
  return tops.length ? Math.max(...tops) : 0
}

/**
 * A drawn segment whose gable and heel walls stand flush on the walls it is drawn over, and whose
 * walls' outer faces stand on the rooms' edges it is drawn out to: a porch's invisible walls, a
 * deck's railings at their outside faces (`settleSegmentOnEdges`).
 */
function onBearingWalls(
  segment: RoofSegmentNode,
  roof: Pick<RoofNode, 'position' | 'rotation'>,
  walls: readonly RoofCatchLine[],
): RoofSegmentNode {
  const thickness = bearingWallThickness(segmentWallLine(roof, segment), walls)
  const bearing = thickness === null ? segment : { ...segment, wallThickness: thickness }
  return { ...bearing, ...settleSegmentOnEdges(roof, bearing, walls) }
}

/**
 * A new roof's place, and its one segment centred in it: the segment settled onto a room's edge
 * (`onBearingWalls`) moves off the roof's centre, so the roof moves with it.
 */
function centredRoof(
  roof: Pick<RoofNode, 'position' | 'rotation'>,
  segment: RoofSegmentNode,
): { center: [number, number]; segment: RoofSegmentNode } {
  const [x, z] = segmentWallLine(roof, segment).center
  return { center: [x, z], segment: { ...segment, position: [0, segment.position[1], 0] } }
}

/**
 * The plan of a drawn roof: a roof group with one default gable segment, or one more segment on
 * the selected roof. The ridge runs
 * along the rectangle's long side; `turned` runs it across.
 */
export function planRoofPlacement(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  levelId: LevelNode['id'],
  corner1: readonly [number, number],
  corner2: readonly [number, number],
  selectedIds: readonly string[],
  turned: boolean,
  ids: RoofDraftIds = newRoofDraftIds(),
): PlacementEditPlan | RoofHostRefusal {
  // A placed roof preset seeds `toolDefaults.roof` with the flattened
  // subtree params (roofType, pitch, wallHeight, overhang, materials, …)
  // before the tool activates. The footprint (width/depth) and placement
  // come from the drawn rectangle and always win; the segment carries the
  // shape/material params, the roof container picks up the materials.
  const defaults = useEditor.getState().toolDefaults.roof ?? {}
  const roofType = drawnRoofType(defaults)

  const centerX = (corner1[0] + corner2[0]) / 2
  const centerZ = (corner1[1] + corner2[1]) / 2
  const footprintWidth = Math.abs(corner2[0] - corner1[0])
  const footprintDepth = Math.abs(corner2[1] - corner1[1])

  // Determine if there is an active roof node we should add to
  let targetRoofId: RoofNode['id'] | null = null
  const selectedId = selectedIds[0]
  if (selectedIds.length === 1 && selectedId) {
    const selectedNode = nodes[selectedId as AnyNodeId]
    if (isNativeRoof(selectedNode)) {
      targetRoofId = selectedNode.id
    } else if (selectedNode?.type === 'roof-segment' && selectedNode.parentId) {
      targetRoofId = selectedNode.parentId as RoofNode['id']
    }
  }

  if (targetRoofId) {
    const targetRoof = nodes[targetRoofId] as RoofNode
    // The corners are in the level's plan, the roof's frame: its own place and turn in it. (Its
    // mesh's world matrix also carries the building's, which would throw the plane off.)
    const dx = centerX - targetRoof.position[0]
    const dz = centerZ - targetRoof.position[2]
    const angle = -targetRoof.rotation
    const localX = dx * Math.cos(angle) - dz * Math.sin(angle)
    const localZ = dx * Math.sin(angle) + dz * Math.cos(angle)

    const placement = segmentFootprint(footprintWidth, footprintDepth, turned, targetRoof.rotation)

    const sibling = targetRoof.children
      .map((id) => nodes[id as AnyNodeId])
      .find((node) => node?.type === 'roof-segment')
    const drawn = RoofSegmentNode.parse({
      roofSystem: sibling?.type === 'roof-segment' ? sibling.roofSystem : undefined,
      glazing: sibling?.type === 'roof-segment' ? sibling.glazing : undefined,
      barrelRise: sibling?.type === 'roof-segment' ? sibling.barrelRise : undefined,
      barrelSegments: sibling?.type === 'roof-segment' ? sibling.barrelSegments : undefined,
      // A wing bears where the roof it joins does: on the plate, or on the same raised heel.
      wallHeight: sibling?.type === 'roof-segment' ? sibling.wallHeight : DEFAULT_HEEL_HEIGHT,
      pitch: DEFAULT_PITCH_DEG,
      roofType: 'gable',
      ...defaults,
      id: ids.segment,
      width: placement.width,
      depth: placement.depth,
      position: [localX, 0, localZ],
      rotation: placement.rotation,
    })
    const segment = onBearingWalls(drawn, targetRoof, roofCatchWalls(nodes, targetRoof.parentId))

    // The new segment is selected at once.
    return seatedRoofPlan(nodes, segment.id, {
      create: [{ node: segment, parentId: targetRoofId as AnyNode['id'] }],
    })
  }

  const roofRotation = typeof defaults.rotation === 'number' ? defaults.rotation : 0
  const placement = segmentFootprint(footprintWidth, footprintDepth, turned, roofRotation)

  // Create the segment first (centered in its new parent)
  const drawnRoof = {
    position: [centerX, 0, centerZ] as [number, number, number],
    rotation: roofRotation,
  }
  const {
    center: [roofX, roofZ],
    segment,
  } = centredRoof(
    drawnRoof,
    onBearingWalls(
      RoofSegmentNode.parse({
        wallHeight: DEFAULT_HEEL_HEIGHT,
        pitch: DEFAULT_PITCH_DEG,
        roofType: 'gable',
        ...defaults,
        id: ids.segment,
        width: placement.width,
        depth: placement.depth,
        position: [0, 0, 0],
        rotation: placement.rotation,
      }),
      drawnRoof,
      roofCatchWalls(nodes, levelId),
    ),
  )

  // Drawn over a storey's walls, the roof goes on the level above them.
  const target = drawnRoofLevelTarget(
    nodes,
    levelId,
    segment.wallHeight + getActiveRoofHeight(segment),
    { center: [centerX, centerZ], width: footprintWidth, depth: footprintDepth, roofType },
  )
  if ('kind' in target) return target
  const support = drawnRoofSupport(target, levelId)
  // Create the roof container. Segment-shaped params (roofType, pitch, …) are
  // dropped by the RoofNode schema; surface materials in `defaults` carry over.
  const placed = RoofNode.parse({
    ...defaults,
    id: ids.roof,
    name: nextRoofName(nodes),
    position: [roofX, 0, roofZ],
    support,
    children: [segment.id],
  })
  const roof =
    support.kind === 'walls'
      ? RoofNode.parse({
          ...placed,
          position: [roofX, seatedRoofElevation(target, placed, [segment]), roofZ],
        })
      : placed
  // Create roof first (so segment can be parented to it), then segment
  return roofTargetPlan(target, [
    { node: roof, parentId: target.levelId },
    { node: segment, parentId: roof.id },
  ])
}

/** A roof over a picked room: the roof and its one segment, on the level above the room's walls. */
export function planRoofFootprint(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  levelId: LevelNode['id'],
  target: RoofFootprintTarget,
  turned: boolean,
  ids: RoofDraftIds = newRoofDraftIds(),
): PlacementEditPlan | RoofHostRefusal {
  const quarterTurn = ridgeQuarterTurn(target.width, target.depth, turned)
  const defaults = useEditor.getState().toolDefaults.roof ?? {}
  const walls = target.wallIds
    .map((id) => nodes[id])
    .filter((node): node is WallNode => isNativeWall(node))
  const picked = RoofSegmentNode.parse({
    pitch: DEFAULT_PITCH_DEG,
    roofType: 'gable',
    ...defaults,
    id: ids.segment,
    // Its gable and heel walls stand flush on the room's walls.
    ...(walls.length > 0 && { wallThickness: Math.max(...walls.map(getWallThickness)) }),
    wallHeight: 0,
    width: quarterTurn ? target.depth : target.width,
    depth: quarterTurn ? target.width : target.depth,
    position: [0, 0, 0],
    rotation: quarterTurn ? Math.PI / 2 : 0,
  })
  // A roof belongs to the level above the walls it covers, whichever level the tool was armed
  // on: over the top floor, the building's roof level.
  const firstWall = walls[0]
  const wallsLevelId = (target.levelId ??
    (firstWall ? resolveLevelId(firstWall, nodes) : levelId)) as LevelNode['id']
  // Over a porch, deck or patio, the roof's walls stand their outer faces on the room's outside
  // edge, as a house roof's stand on the walls' outside faces.
  const pickedRoof = {
    position: [target.center[0], 0, target.center[1]] as [number, number, number],
    rotation: target.rotation,
  }
  const { center, segment } = centredRoof(pickedRoof, {
    ...picked,
    ...settleSegmentOnEdges(pickedRoof, picked, roofCatchWalls(nodes, wallsLevelId)),
  })
  const level = roofLevelTarget(nodes, wallsLevelId, getActiveRoofHeight(segment))
  if ('kind' in level) return level
  const roof = RoofNode.parse({
    ...defaults,
    id: ids.roof,
    name: nextRoofName(nodes),
    position: [
      center[0],
      resolveRoofFootprintElevation(level.levelId, target, level.nodes),
      center[1],
    ],
    rotation: target.rotation,
    support: { kind: 'walls' },
    children: [segment.id],
  })
  return roofTargetPlan(level, [
    { node: roof, parentId: level.levelId },
    { node: segment, parentId: roof.id },
  ])
}

/**
 * What the drawn outline builds, for the draw-area family's preview and its commit alike: a cone
 * over a picked curved wall, a roof over a picked room, or one over the drawn rectangle (a segment
 * more on the selected roof). Refuses with the reason shown beside the cursor.
 */
export function planDrawnRoof(
  seed: RoofNode,
  nodes: Readonly<Record<string, AnyNode>>,
  outline: DrawnOutline | undefined,
): DrawingPlan<RoofNode> {
  const levelId = seed.parentId as LevelNode['id']
  const ids = draftIds(seed.id)
  if (!outline) return { node: seed }
  let plan: DrawingPlan | RoofHostRefusal | null
  if (outline.source === 'arc') {
    const wall = nodes[outline.wallId as AnyNodeId]
    plan = isNativeWall(wall) ? pickConicalRoof(wall, nodes, levelId, ids) : null
    if (!plan) {
      throw Error(
        i18n._({
          id: 'node.roof.draw.curvedWallHasRoof',
          message: 'This wall already has a conical roof',
        }),
      )
    }
  } else if (outline.room) {
    if (!outline.room.rectangular)
      throw Error(
        i18n._({
          id: 'editor.toolHint.notARectangleDrawThisRoof.100pa5g',
          message: 'Not a rectangle: draw this roof instead',
        }),
      )
    plan = planRoofFootprint(nodes, levelId, outline.room, outline.turned, ids)
  } else {
    const [first, , opposite] = outline.polygon
    if (!first || !opposite) return { node: seed }
    if (
      Math.min(Math.abs(opposite[0] - first[0]), Math.abs(opposite[1] - first[1])) <
      MIN_ROOF_FOOTPRINT - 1e-6
    )
      throw Error(i18n._({ id: 'node.roof.draw.atLeastOneMetre', message: 'At least 1 m' }))
    plan = planRoofPlacement(
      nodes,
      levelId,
      first,
      opposite,
      useViewer.getState().selection.selectedIds,
      outline.turned,
      ids,
    )
  }
  if ('kind' in plan) throw Error(roofRefusalWords(plan))
  return plan as DrawingPlan<RoofNode>
}
