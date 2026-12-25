import {
  type AnyNode,
  type AnyNodeId,
  createSizedStairFlight,
  DEFAULT_STAIR_ATTACHMENT_SIDE,
  DEFAULT_STAIR_RAILING_MODE,
  defaultI18n,
  editRecord,
  getFloorStackedPosition,
  getLevelFloorToFloorHeight,
  getLocale,
  type LevelNode,
  type PlacementDefinition,
  type PlacementEditPlan,
  type PlacementNotice,
  placementSurface,
  planStairCreation,
  planStairSizing,
  queryNodes,
  resolveFrozenFloorPlacementPatch,
  resolveStairSurfaceSnap,
  resolveSupportSlabPatch,
  type StairNode,
  type StairSegmentNode,
  stairClimbsToNoStorey,
  useScene,
} from '@pascal-app/core'
import { localizedLevelName, resolveStairDestinationLevel, useEditor } from '@pascal-app/editor'
import {
  newStairStructure,
  pickedStairRailingMode,
  surfaceFlightRailingMode,
} from './placement-defaults'

type Nodes = Readonly<Record<string, AnyNode>>
type Placement = PlacementDefinition<StairNode>
const i18n = defaultI18n

/** The flight a new stair comes with: the same one for its ghost, its checks and its commit. */
export const newFlightId = (stair: StairNode) =>
  `sseg_${stair.id.replace(/^stair_/, '')}` as StairSegmentNode['id']

/** The floor a stair brings when there is none above: the same one for every proposal of it. */
const newLevelId = (stair: StairNode) =>
  `level_${stair.id.replace(/^stair_/, '')}` as LevelNode['id']

const pickedRailing = () =>
  pickedStairRailingMode(useEditor.getState().toolDefaults.stair?.railingMode)

/** What a new stair is before it is put down: straight, guarded and built, cut through above. */
export const newStairFields = (stair: StairNode): Partial<StairNode> => ({
  uniformRisers: true,
  slabOpeningMode: 'destination',
  railingMode: pickedRailing() ?? DEFAULT_STAIR_RAILING_MODE,
  structure: newStairStructure(stair.structure),
})

const storeyRise = (levelId: string | null | undefined, nodes: Nodes) =>
  levelId ? getLevelFloorToFloorHeight(levelId, nodes as Record<string, AnyNode>) : 0

/** The first flight of a stair: what a deck edge takes up. */
const flightOf = (stair: StairNode, nodes: Nodes) =>
  (stair.children ?? [])
    .map((id) => nodes[id])
    .find(
      (child): child is StairSegmentNode =>
        child?.type === 'stair-segment' && child.segmentType === 'stair',
    )

/**
 * Where a stair put down or moved comes to rest: on the floor pointed at, or on what stands there,
 * and up to the edge of a deck, patio or landing near its high end, fitted to it. Off that edge
 * again it keeps the climb it had.
 */
export const landStair: NonNullable<Placement['placeOnHost']> = (placed, { host, nodes, free }) => {
  const { surfaceBinding, ...stair } = placed as StairNode & { surfaceBinding?: unknown }
  const stored = nodes[stair.id] as StairNode | undefined
  const levelId = stair.parentId
  const flight = flightOf(stair, nodes)
  const elevation = stair.position[1]
  const onTop = !!surfaceBinding && placementSurface(host) === 'item'
  const standing = { ...stair, supportSlabId: undefined } as StairNode
  const at: [number, number, number] = [
    stair.position[0],
    onTop ? 0 : (stored?.position[1] ?? 0),
    stair.position[2],
  ]
  const record = nodes as Record<string, AnyNode>
  const rested = {
    ...standing,
    position: at,
    ...(onTop
      ? resolveFrozenFloorPlacementPatch({ ...standing, position: at }, record, {
          position: at,
          rotation: stair.rotation,
          elevation,
        })
      : // The floor under the pointer, not a deck that hangs over it.
        resolveSupportSlabPatch({ ...standing, position: at }, record, {
          maxElevation: elevation,
        })),
  } as StairNode
  const rise = storeyRise(levelId, nodes)
  const snap =
    free || !(rise > 0)
      ? null
      : resolveStairSurfaceSnap(
          rested,
          nodes,
          rested.position,
          flight?.length ?? planStairSizing(rise).length,
          getFloorStackedPosition({
            node: rested,
            nodes: record,
            position: rested.position,
            rotation: rested.rotation,
            levelId: levelId as AnyNodeId | null,
          })[1],
          useScene.getState().installedPlugins,
        )
  if (!snap)
    return {
      node: {
        ...rested,
        ...(rested.destinationSurfaceId && { destinationSurfaceId: undefined }),
      },
      valid: true,
    }
  const { totalRise, stepCount, length } = snap
  return {
    node: {
      ...rested,
      position: snap.position,
      rotation: snap.rotation,
      totalRise,
      stepCount,
      slabOpeningMode: 'none',
      destinationSurfaceId: snap.surfaceId,
      toLevelId: null,
      top: undefined,
      // A stair that stands already keeps its guards; a new one takes what its height asks for.
      ...(!stored && { railingMode: surfaceFlightRailingMode(snap, pickedRailing()) }),
    },
    valid: true,
    changes: [
      { id: flight?.id ?? newFlightId(stair), data: { height: totalRise, length, stepCount } },
    ],
  }
}

/** The flight a new stair climbs by, sized for where it stands. */
export function sizeNewFlight(stair: StairNode, nodes: Nodes): StairSegmentNode | null {
  const rise = storeyRise(stair.parentId, nodes)
  if (!(rise > 0)) return null
  const id = newFlightId(stair)
  const seed = createSizedStairFlight(rise, {
    width: stair.width,
    attachmentSide: DEFAULT_STAIR_ATTACHMENT_SIDE,
    fillToFloor: stair.fillToFloor,
    thickness: stair.thickness,
  })
  const record = nodes as Record<string, AnyNode>
  const withSeed = editRecord(record)
  withSeed[id] = { ...seed, id, parentId: stair.id }
  const base = getFloorStackedPosition({
    node: { ...stair, children: [id] },
    nodes: withSeed,
    position: stair.position,
    rotation: stair.rotation,
    levelId: stair.parentId as AnyNodeId | null,
  })[1]
  try {
    const { flight } = planStairCreation(
      stair,
      record,
      {
        width: seed.width,
        attachmentSide: seed.attachmentSide,
        fillToFloor: seed.fillToFloor,
        thickness: seed.thickness,
      },
      base,
    )
    return { ...flight, id }
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
}

/**
 * The storey a new stair climbs to, and that floor itself when the building has none above. Fitted
 * to a deck it climbs to that, on its own floor; steps made to reach no storey stay as they are.
 */
export const stairArrival: NonNullable<Placement['arrive']> = (stair, { nodes }) => {
  const record = nodes as Record<string, AnyNode>
  if (stair.toLevelId || stairClimbsToNoStorey(stair, record)) return { node: stair }
  const from = stair.parentId as LevelNode['id'] | null
  const destination = stair.destinationSurfaceId
    ? null
    : resolveStairDestinationLevel({ createMissing: true, fromLevelId: from, nodes: record })
  const created = destination?.createdLevel && {
    ...destination.createdLevel,
    id: newLevelId(stair),
  }
  return {
    node: {
      ...stair,
      fromLevelId: from,
      toLevelId: created?.id ?? destination?.toLevel.id ?? null,
    },
    creates:
      created && destination?.buildingId
        ? [{ node: created, parentId: destination.buildingId }]
        : [],
    changes: destination?.liftedLevels ?? [],
  }
}

/** A stair with its flight. */
export function planPlacedStair(stair: StairNode, nodes: Nodes): PlacementEditPlan<StairNode> {
  const named = {
    ...stair,
    name: `Staircase ${queryNodes(nodes, { type: 'stair' }).length + 1}`,
  }
  const flight = sizeNewFlight(named, nodes)
  if (!flight) return { node: named }
  return {
    node: { ...named, stepCount: flight.stepCount, children: [flight.id] },
    creates: [{ node: flight, parentId: stair.id }],
  }
}

/** Why a stair cannot go here; null when it can. */
export function stairPlacementProblem(stair: StairNode, nodes: Nodes): string | null {
  if (stair.children?.length || nodes[stair.id]) return null
  return storeyRise(stair.parentId, nodes) > 0
    ? i18n._({
        id: 'node.stair.placement.noFit',
        message: 'No flight fits between this floor and where it would arrive.',
      })
    : i18n._({
        id: 'node.stair.placement.noStorey',
        message: 'This level has no height to climb.',
      })
}

/** Says that a stair in hand brings the floor it climbs to with it. */
export function stairPlacementNotice(
  stair: StairNode,
  { nodes, sceneNodes: scene = nodes }: { nodes: Nodes; sceneNodes?: Nodes },
): PlacementNotice | null {
  const level = stair.toLevelId ? nodes[stair.toLevelId] : undefined
  if (level?.type !== 'level' || scene[level.id]) return null
  return {
    line: i18n._({
      id: 'node.stair.placement.addsLevel',
      message: 'Adds {level} above',
      values: { level: localizedLevelName(level, i18n, getLocale()) },
    }),
  }
}
