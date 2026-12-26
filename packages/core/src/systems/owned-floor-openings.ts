import { isDevelopmentBuild } from '../lib/build-mode'
import { canonicalOpeningRing } from '../lib/canonical-opening-ring'
import {
  adjacentLevelId,
  createFloorOpeningIndex,
  derivedSides,
  type FloorOpeningSurface,
  floorOpeningTargets,
  isDrawnOwnedOpening,
  isRoomCut,
  openingsOwnedBy,
} from '../lib/floor-opening-intent'
import { openingShape } from '../lib/opening-outline'
import type { Ring } from '../lib/polygon-boolean'
import type { NodePatch } from '../lib/structure-kernel'
import { isImmutableNodeRecord, queryNodes } from '../runtime/node-queries'
import { editRecord, nodeRecordVersion } from '../runtime/record-edits'
import type {
  AnyNode,
  AnyNodeId,
  CeilingNode,
  ElevatorNode,
  FloorOpeningNode,
  LevelNode,
  SlabNode,
  StairNode,
  SurfaceHoleMetadata,
  ZoneNode,
} from '../schema'
import { hasNativeTrait, isNativeSlab } from '../schema/element-base-kinds'
import { FloorOpeningNode as FloorOpeningSchema } from '../schema/nodes/floor-opening'
import { resolveCeilingHeight } from '../services/level-height'
import { getLevelElevations } from '../services/storey'
import { openingSurfaces, sideOf } from './automatic-openings'
import { syncAutoElevatorOpenings } from './elevator/elevator-opening-sync'
import { resolveElevatorServiceLevels } from './elevator/elevator-service'
import { stairBaseElevation } from './stair/stair-base-elevation'
import { type StairFootprintAABB, stairFootprintAABB, stairSegments } from './stair/stair-footprint'
import {
  changedStairOpeningOwners,
  stairSurfaceEnd,
  syncAutoStairOpenings,
} from './stair/stair-opening-sync'
import { resolveStairTotalRise } from './stair/stair-rise-query'

type Source = 'stair' | 'elevator'
type Surface = SlabNode | CeilingNode
type DesiredCut = { source: Source; ownerId: string; surface: Surface; polygon: [number, number][] }
type OwnerPose = {
  position: [number, number, number]
  rotation: number
  width: number
  runLength: number
  /**
   * The stair's footprint in its own frame when the opening was cut: the opening follows it, so an
   * L or U's opening keeps covering its landing and turned flight. A pose without it (cut before)
   * scales by the width and the first flight's run, which fit the straight flight it was cut for.
   */
  footprint?: StairFootprintAABB
}

const isBox = (box: unknown): box is StairFootprintAABB => {
  const { minX, minZ, maxX, maxZ } = (box ?? {}) as Partial<StairFootprintAABB>
  return [minX, minZ, maxX, maxZ].every(Number.isFinite) && maxX! > minX! && maxZ! > minZ!
}

/** Where `value` falls along `from`, at the same place along `to`. */
const rescale = (value: number, from: [number, number], to: [number, number]) =>
  to[0] + ((value - from[0]) / (from[1] - from[0])) * (to[1] - to[0])

function ownerPose(value: unknown): OwnerPose | undefined {
  if (!value || typeof value !== 'object') return
  const pose = value as Partial<OwnerPose>
  if (
    !Array.isArray(pose.position) ||
    pose.position.length !== 3 ||
    !pose.position.every(
      (coordinate) => typeof coordinate === 'number' && Number.isFinite(coordinate),
    ) ||
    typeof pose.rotation !== 'number' ||
    !Number.isFinite(pose.rotation) ||
    typeof pose.width !== 'number' ||
    !Number.isFinite(pose.width) ||
    !(pose.width > 0) ||
    typeof pose.runLength !== 'number' ||
    !Number.isFinite(pose.runLength) ||
    !(pose.runLength > 0)
  )
    return
  const { footprint, ...straight } = pose as OwnerPose
  return isBox(footprint) ? { ...straight, footprint } : straight
}

function hashKey(key: string) {
  let hash = 0xcbf2_9ce4_8422_2325n
  for (const byte of new TextEncoder().encode(key))
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100_0000_01b3n)
  return `floor-opening_${hash.toString(36).padStart(16, '0')}`
}

function ownerFor(metadata: SurfaceHoleMetadata) {
  return metadata.source === 'stair'
    ? metadata.stairId
    : metadata.source === 'elevator'
      ? metadata.elevatorId
      : undefined
}

function withoutOwnedCuts(nodes: Record<string, AnyNode>) {
  const stripped = editRecord(nodes)
  for (const node of openingSurfaces(nodes)) {
    const kept = (node.holes ?? []).flatMap((hole, index) => {
      const metadata = node.holeMetadata?.[index]
      if (metadata?.source === 'stair' || metadata?.source === 'elevator') return []
      if (metadata?.source === 'floor-opening' && metadata.openingId) {
        const opening = nodes[metadata.openingId]
        if (
          (!opening && !isRoomCut(metadata.openingId)) ||
          (opening?.type === 'floor-opening' &&
            (opening.source === 'stair' || opening.source === 'elevator'))
        )
          return []
      }
      return [{ hole, metadata: metadata ?? { source: 'manual' as const } }]
    })
    if (kept.length !== (node.holes ?? []).length)
      stripped[node.id] = {
        ...node,
        holes: kept.map((entry) => entry.hole),
        holeMetadata: kept.map((entry) => entry.metadata),
      } as Surface
  }
  return stripped
}

function desiredCuts(nodes: Record<string, AnyNode>, source?: Source) {
  const has = (type: Source) => queryNodes(nodes, { type }).length > 0
  if (source && !has(source)) return []
  let draft = withoutOwnedCuts(nodes)
  // Lifts first: a stair under a shaft finds its floor open.
  for (const [type, derive] of [
    ['elevator', syncAutoElevatorOpenings],
    ['stair', syncAutoStairOpenings],
  ] as const) {
    const updates = has(type) ? derive(draft) : []
    if (!updates.length) continue
    draft = editRecord(draft)
    for (const { id, data } of updates) draft[id] = { ...draft[id], ...data } as AnyNode
  }
  return cutsFromSurfaces(draft, nodes)
}

function cutsFromSurfaces(surfaces: Record<string, AnyNode>, owners: Record<string, AnyNode>) {
  const cuts: DesiredCut[] = []
  for (const surface of openingSurfaces(surfaces)) {
    for (const [index, polygon] of (surface.holes ?? []).entries()) {
      const metadata = surface.holeMetadata?.[index]
      if (metadata?.source !== 'stair' && metadata?.source !== 'elevator') continue
      const ownerId = ownerFor(metadata)
      const owner = ownerId && owners[ownerId]
      if (owner && owner.type === metadata.source)
        cuts.push({ source: metadata.source, ownerId, surface, polygon })
    }
  }
  return cuts
}

/** The pose a hand-drawn opening follows: its stair's, or its lift's by the shaft it runs in. */
function currentOwnerPose(
  nodes: Readonly<Record<string, AnyNode>>,
  source: Source,
  node: AnyNode,
  previous?: OwnerPose,
): OwnerPose {
  if (source === 'elevator') {
    const lift = node as ElevatorNode
    return {
      position: lift.position,
      rotation: lift.rotation,
      width: Math.max(lift.shaftWidth ?? lift.width, lift.width),
      runLength: Math.max(lift.shaftDepth ?? lift.depth, lift.depth),
    }
  }
  const stair = node as StairNode
  const segment = stairSegments(stair, nodes)[0]
  // With its segments hidden or missing, the stair keeps the footprint it last had. A pose cut
  // before footprints were recorded stays without one.
  const box =
    previous && !previous.footprint
      ? null
      : (stairFootprintAABB({ ...stair, position: [0, 0, 0], rotation: 0 }, nodes) ??
        previous?.footprint)
  return {
    position: stair.position,
    rotation: stair.rotation,
    width: stair.width,
    runLength: segment?.length ?? previous?.runLength ?? 1,
    ...(isBox(box) ? { footprint: box } : {}),
  }
}

/** The opening an automatic hole comes from and what owns it; null for a hole nothing owns. */
export function surfaceHoleOwner(
  nodes: Record<string, AnyNode>,
  surface: {
    type?: string
    parentId: string | null
    holeMetadata?: readonly SurfaceHoleMetadata[]
  },
  index: number,
): { opening: FloorOpeningNode | null; source: Source | null; ownerId: string | null } | null {
  const metadata = surface.holeMetadata?.[index]
  if (!metadata) return null
  const openings = (filter: (opening: FloorOpeningNode) => boolean) => {
    const found = (
      queryNodes(nodes, {
        type: 'floor-opening',
        ...(surface.parentId ? { parentId: surface.parentId } : {}),
      }) as FloorOpeningNode[]
    ).filter(filter)
    // A storey a stair passes can hold two: its floor's, and its ceiling's once one is reshaped.
    return found.find((opening) => derivedSides(opening).includes(sideOf(surface))) ?? found[0]
  }
  const ownerId = ownerFor(metadata)
  if (ownerId)
    return {
      opening: openings((opening) => opening.ownerId === ownerId) ?? null,
      source: metadata.source as Source,
      ownerId,
    }
  // An opening drawn on the storey above or below cuts this surface too.
  const opening = metadata.openingId
    ? (nodes[metadata.openingId] as FloorOpeningNode | undefined)
    : undefined
  if (!opening) return null
  const owned = (opening.source === 'stair' || opening.source === 'elevator') && opening.ownerId
  return {
    opening,
    source: owned ? (opening.source as Source) : null,
    ownerId: owned ? opening.ownerId! : null,
  }
}

type OpeningPatch = { id: AnyNodeId; data: Partial<FloorOpeningNode> }

/**
 * A stair's or lift's opening reshaped by hand: every cut that stands for the same void takes the
 * one shape and becomes an opening its owner holds as drawn, so the plates and ceilings are cut by
 * that shape (not the derived rectangle) and keep it when the owner is reselected or re-synced.
 * A lift's void is its shaft, through every storey it serves. A stair's is where it goes through
 * one floor: that floor and the ceiling under it, at either end of the stair or at a storey it
 * passes. `side` is the surface the shape was given on, for a storey's opening that still cuts both
 * its floor and its ceiling (two voids of a stair that goes on); the other keeps following the
 * stair. The owner's current pose is recorded so a drawn shape still follows it when it moves or
 * resizes. Returns the patches, all but the shape; empty when `openingId` is not an opening its owner cut.
 */
function ownedOpeningCuts(
  nodes: Readonly<Record<string, AnyNode>>,
  openingId: string,
  side?: FloorOpeningSurface,
): OpeningPatch[] {
  const opening = nodes[openingId] as FloorOpeningNode | undefined
  const source = opening?.source as Source
  if ((source !== 'stair' && source !== 'elevator') || !opening?.ownerId || !opening.parentId)
    return []
  const owner = nodes[opening.ownerId]
  if (owner?.type !== source) return []
  const pose = currentOwnerPose(nodes, source, owner)
  const owned = openingsOwnedBy(nodes, owner.id)
  const drawn = (
    node: FloorOpeningNode,
    drawnOn: FloorOpeningSurface,
    cutsAdjacent: boolean,
    metadata: FloorOpeningNode['metadata'],
  ) => ({
    id: node.id as AnyNodeId,
    data: {
      drawnOn,
      surfaceId: undefined,
      legacyPlateCuts: undefined,
      legacyCeilingCuts: undefined,
      cutsPrimary: true,
      cutsAdjacent,
      metadata: { ...metadata, ownerPose: pose },
    } satisfies Partial<FloorOpeningNode>,
  })
  if (source === 'elevator')
    // A lift's shaft is one void: each floor it passes also opens the ceiling under it.
    return owned.map((node) => drawn(node, node.drawnOn, node.drawnOn === 'floor', node.metadata))

  const stair = owner as StairNode
  const on = side ?? opening.drawnOn
  const next = adjacentLevelId(nodes, opening.parentId, on === 'floor' ? -1 : 1)
  const cuts: { levelId: string; side: FloorOpeningSurface }[] = [
    { levelId: opening.parentId, side: on },
    ...(next ? [{ levelId: next, side: on === 'floor' ? 'ceiling' : 'floor' } as const] : []),
  ]
  const patches = new Map<string, OpeningPatch>()
  for (const cut of cuts) {
    const end = stairSurfaceEnd(stair, cut.levelId, cut.side, nodes)
    if (!end) continue
    const held = owned.filter(
      (node) =>
        isDrawnOwnedOpening(node) &&
        floorOpeningTargets(nodes, node).some(
          ({ levelId, surface }) => levelId === cut.levelId && surface === cut.side,
        ),
    )
    if (held.length) {
      // Drawn before: only the shape changes. One node can hold both surfaces of the void, or two
      // can each hold both.
      for (const node of held)
        patches.set(node.id, drawn(node, node.drawnOn, node.cutsAdjacent, node.metadata))
      continue
    }
    const derived = owned.find(
      (node) =>
        !isDrawnOwnedOpening(node) &&
        node.parentId === cut.levelId &&
        derivedSides(node).includes(cut.side),
    )
    if (derived)
      patches.set(
        derived.id,
        drawn(derived, cut.side, false, { ...derived.metadata, ownerOpeningTarget: end }),
      )
  }
  return [...patches.values()]
}

/** What makes `polygon` the shape of a stair's or lift's opening: see `ownedOpeningCuts`. */
export function authorStairOpeningPatches(
  nodes: Readonly<Record<string, AnyNode>>,
  openingId: string,
  polygon: [number, number][],
  side?: FloorOpeningSurface,
): OpeningPatch[] {
  const ring = openingShape(polygon)
  return ownedOpeningCuts(nodes, openingId, side).map(({ id, data }) => ({
    id,
    data: { ...data, polygon: ring },
  }))
}

/**
 * What a new outline of an opening is written to, whoever cut it: every cut of a stair's or lift's
 * void, which then is the person's; an opening of its own alone. The outline is added to each.
 */
export function openingShapeCuts(
  nodes: Readonly<Record<string, AnyNode>>,
  openingId: string,
  side?: FloorOpeningSurface,
): OpeningPatch[] {
  const owned = ownedOpeningCuts(nodes, openingId, side)
  return owned.length ? owned : [{ id: openingId as AnyNodeId, data: {} }]
}

/**
 * The floors and ceilings that take the outline written to `cuts`. A storey's opening that cuts both
 * lets go of the one the shape was not given on.
 */
export function openingShapeSides(
  nodes: Readonly<Record<string, AnyNode>>,
  cuts: readonly OpeningPatch[],
) {
  return cuts.flatMap(({ id, data }) =>
    floorOpeningTargets(nodes, { ...nodes[id], ...data } as FloorOpeningNode),
  )
}

/**
 * Whether what cut an opening, and every outline a new shape of it is written to, are as they were:
 * a shape drawn on it then still fits.
 */
export function openingStands(
  before: Readonly<Record<string, AnyNode>>,
  nodes: Readonly<Record<string, AnyNode>>,
  openingId: string,
  side?: FloorOpeningSurface,
): boolean {
  if (before === nodes) return true
  const standing = (scene: Readonly<Record<string, AnyNode>>) => {
    const opening = scene[openingId] as FloorOpeningNode | undefined
    if (!opening) return null
    const owner = opening.ownerId ? scene[opening.ownerId] : undefined
    const pose =
      owner && owner.type === opening.source
        ? currentOwnerPose(scene, opening.source as Source, owner)
        : null
    const written = openingShapeCuts(scene, openingId, side).map(({ id }) => {
      const { polygon, parentId, drawnOn } = scene[id] as FloorOpeningNode
      return [id, polygon, parentId, drawnOn]
    })
    return JSON.stringify([written.sort(([a], [b]) => (a! < b! ? -1 : 1)), pose])
  }
  const now = standing(nodes)
  return now !== null && now === standing(before)
}

export function turnedOffOpening(previous: AnyNode | undefined, next: AnyNode | undefined) {
  return (
    previous &&
    next &&
    'slabOpeningMode' in next &&
    next.slabOpeningMode === 'none' &&
    !('slabOpeningMode' in previous && previous.slabOpeningMode === 'none')
  )
}

/** The stair and lift openings of a scene. */
const ownedOpenings = (nodes: Record<string, AnyNode>) =>
  queryNodes<FloorOpeningNode>(nodes, { type: 'floor-opening' }).filter(
    (o) => o.ownerId && (o.source === 'stair' || o.source === 'elevator'),
  )

/** Whether a scene has a stair or lift, or an opening of one. */
export const cutsFloors = (nodes: Record<string, AnyNode>) =>
  queryNodes(nodes, { type: ['stair', 'elevator'] }).some((n) =>
    hasNativeTrait(n, 'verticalTravel'),
  ) || ownedOpenings(nodes).length > 0

/**
 * The same of the scene before an edit, which every pass over that edit asks for: kept while that
 * scene stays as it is.
 */
const cutsBefore = new WeakMap<object, Map<Source | undefined, DesiredCut[]>>()
function desiredCutsBefore(nodes: Record<string, AnyNode>, source?: Source) {
  if (!isImmutableNodeRecord(nodes)) return desiredCuts(nodes, source)
  const known = cutsBefore.get(nodes) ?? new Map<Source | undefined, DesiredCut[]>()
  cutsBefore.set(nodes, known)
  const cuts = known.get(source) ?? desiredCuts(nodes, source)
  known.set(source, cuts)
  return cuts
}

/** Whose cuts a room with a height of its own changes, as it gets one, loses it or takes another shape. */
function besideRaisedRooms(before: Record<string, AnyNode>, nodes: Record<string, AnyNode>) {
  const raised = (scene: Record<string, AnyNode>) =>
    queryNodes<ZoneNode>(scene, { type: 'zone' }).some((room) => room.top)
  if (!raised(before) && !raised(nodes)) return []
  // Whether the stair climbs that far is asked apart: the outline can be the same where it does not.
  const reached = (scene: Record<string, AnyNode>, cuts: DesiredCut[]) => {
    const reaches = reachOf(scene)
    return cuts.filter((cut) => reaches(scene[cut.ownerId] as StairNode, cut.surface))
  }
  const was = reached(before, desiredCutsBefore(before, 'stair'))
  const now = reached(nodes, desiredCuts(nodes, 'stair'))
  const said = (cuts: DesiredCut[], id: string) =>
    cuts
      .filter((cut) => cut.ownerId === id)
      .map(({ surface, polygon }) => `${surface.parentId} ${sideOf(surface)} ${polygon}`)
      .join()
  return [...was, ...now].flatMap(({ ownerId: id }) =>
    said(was, id) !== said(now, id) ? [id] : [],
  )
}

/** Whether a stair climbs as far as a floor or ceiling. */
function reachOf(nodes: Record<string, AnyNode>) {
  const elevations = getLevelElevations(nodes)
  // Read once for a stair, however many floors and ceilings it is asked about.
  const climbs = new Map<StairNode, { rise: number; base: number }>()
  const climbOf = (stair: StairNode) => {
    const climb = climbs.get(stair) ?? {
      rise: resolveStairTotalRise(stair, nodes),
      base: stairBaseElevation(stair, nodes, stair.parentId),
    }
    climbs.set(stair, climb)
    return climb
  }
  return (stair: StairNode, surface: Surface) => {
    const from = elevations.get(stair.fromLevelId ?? stair.parentId ?? '')
    const target = elevations.get(surface.parentId ?? '')
    if (!from || !target || from.buildingId !== target.buildingId) return true
    const { rise, base } = climbOf(stair)
    const height = isNativeSlab(surface)
      ? (surface.elevation ?? 0.05)
      : resolveCeilingHeight(surface, nodes)
    const needed = target.baseY - from.baseY + height - base
    return rise + Math.max(0.35, (rise / Math.max(stair.stepCount, 1)) * 2) >= needed
  }
}

/** A shape as it lies once its owner stands at another pose or has another size. */
function follow(ring: Ring, from: OwnerPose, to: OwnerPose): Ring {
  const [was, box] = [from.footprint, to.footprint]
  const [cosOld, sinOld] = [Math.cos(from.rotation), Math.sin(from.rotation)]
  const [cos, sin] = [Math.cos(to.rotation), Math.sin(to.rotation)]
  return ring.map(([x, z]): [number, number] => {
    const dx = x - from.position[0]
    const dz = z - from.position[2]
    const oldX = dx * cosOld - dz * sinOld
    const oldZ = dx * sinOld + dz * cosOld
    const [localX, localZ] =
      was && box
        ? [
            rescale(oldX, [was.minX, was.maxX], [box.minX, box.maxX]),
            rescale(oldZ, [was.minZ, was.maxZ], [box.minZ, box.maxZ]),
          ]
        : [oldX * (to.width / from.width), oldZ * (to.runLength / from.runLength)]
    return [
      to.position[0] + localX * cos + localZ * sin,
      to.position[2] - localX * sin + localZ * cos,
    ]
  })
}

/**
 * The stair and lift openings a scene owes. Since `previous`, the cuts of a stair that did not change
 * stay as they are, save one thing: a floor or ceiling that comes to lie over it is opened.
 * `ownerIds` names who changed instead; `placing` who is still being placed and cuts nothing yet.
 */
export function planOwnedFloorOpenings(
  nodes: Record<string, AnyNode>,
  options: {
    previous?: Readonly<Record<string, AnyNode>>
    source?: Source
    ownerIds?: ReadonlySet<string>
    placing?: Iterable<string>
    skipExistingSurfaces?: boolean
    enforceReach?: boolean
    materializedNodes?: Record<string, AnyNode>
  } = {},
): NodePatch[] {
  // Owners and their openings first: a scene with none has nothing to plan.
  if (!cutsFloors(nodes)) return []
  const openings = ownedOpenings(nodes)
  const existing = openings.filter((o) => !isDrawnOwnedOpening(o))
  const authored = openings.filter(isDrawnOwnedOpening)
  const placing = new Set(options.placing)
  const previous = options.previous as Record<string, AnyNode> | undefined
  // What was read of it is kept: a writer that goes on in the same record would not be seen.
  if (previous && nodeRecordVersion(previous) === undefined && isDevelopmentBuild())
    Object.freeze(previous)
  const owners =
    options.ownerIds ??
    (previous && options.source !== 'elevator' && !options.skipExistingSurfaces
      ? new Set([
          ...changedStairOpeningOwners(previous, nodes),
          // Drawn anew, or without the surface that it was cut in.
          ...openings.flatMap((o) => (o.surfaceId || previous[o.id] === o ? [] : [o.ownerId!])),
          ...besideRaisedRooms(previous, nodes),
        ])
      : undefined)
  const ofSource = (source: string) => !options.source || source === options.source
  const eligible = ({ ownerId, source }: { ownerId?: string; source: string }) =>
    ofSource(source) &&
    (!owners || owners.has(ownerId!) || (!options.ownerIds && source === 'elevator'))
  // What a person's shape already cuts, by owner.
  const drawnFor = new Set<string>()
  if (authored.length) {
    const index = createFloorOpeningIndex(nodes)
    for (const opening of authored)
      for (const { levelId, surface } of floorOpeningTargets(nodes, opening, index))
        drawnFor.add(JSON.stringify([opening.source, opening.ownerId, levelId, surface]))
  }
  /** Whether an opening that still follows its owner cuts that side of the level. */
  const followedOn = (
    source: string,
    ownerId: string | undefined,
    levelId: string | null,
    side: FloorOpeningSurface,
  ) =>
    existing.some(
      (opening) =>
        opening.source === source &&
        opening.ownerId === ownerId &&
        opening.parentId === levelId &&
        derivedSides(opening).includes(side),
    )
  let cutsThen: DesiredCut[] | undefined
  const before = ({ ownerId, source }: DesiredCut) => {
    cutsThen ??= desiredCutsBefore(previous!, options.source)
    return cutsThen.filter((cut) => cut.source === source && cut.ownerId === ownerId)
  }
  /** Whether the owner passed that storey's floor or ceiling without an opening: somebody took it away. */
  const takenAway = (cut: DesiredCut) => {
    const { parentId } = cut.surface
    const side = sideOf(cut.surface)
    return (
      !followedOn(cut.source, cut.ownerId, parentId, side) &&
      before(cut).some((was) => was.surface.parentId === parentId && sideOf(was.surface) === side)
    )
  }
  /** Whether a cut of an unchanged owner is on a surface that was not over it before. */
  const newlyOver = (cut: DesiredCut) => {
    const { ownerId, source, surface } = cut
    if (!previous || options.skipExistingSurfaces || !ofSource(source)) return false
    const { id } = surface
    if (
      existing.some(
        (o) => o.ownerId === ownerId && (o.legacyPlateCuts?.[id] || o.legacyCeilingCuts?.[id]),
      )
    )
      return false
    return !before(cut).some((was) => was.surface.id === id) && !takenAway(cut)
  }
  const byLevel = new Map<string, DesiredCut[]>()
  const reaches = options.enforceReach === false ? undefined : reachOf(nodes)
  for (const cut of options.materializedNodes
    ? cutsFromSurfaces(options.materializedNodes, nodes)
    : desiredCuts(nodes, options.source)) {
    if (placing.has(cut.ownerId)) continue
    const owner = nodes[cut.ownerId]
    if (!eligible(cut) && !newlyOver(cut)) continue
    const level = cut.surface.parentId ? nodes[cut.surface.parentId] : undefined
    if (
      options.skipExistingSurfaces &&
      level?.metadata?.legacyAutoOpeningsMigrated === true &&
      !existing.some(
        (opening) => opening.ownerId === cut.ownerId && opening.source === cut.source,
      ) &&
      !(nodes[cut.surface.id] as Surface | undefined)?.holeMetadata?.some(
        (metadata) => metadata.source === cut.source && ownerFor(metadata) === cut.ownerId,
      )
    )
      continue
    if (cut.source === 'stair' && reaches && !reaches(owner as StairNode, cut.surface)) continue
    if (
      options.skipExistingSurfaces &&
      existing.some((opening) => opening.ownerId === cut.ownerId && opening.source === cut.source)
    )
      continue
    const side = sideOf(cut.surface)
    if (
      drawnFor.has(JSON.stringify([cut.source, cut.ownerId, cut.surface.parentId, side])) &&
      !followedOn(cut.source, cut.ownerId, cut.surface.parentId, side)
    )
      continue
    // A lift is planned whole on every edit, so that its notches follow the floors they are in.
    if (
      cut.source === 'elevator' &&
      previous &&
      previous[cut.ownerId] === owner &&
      !options.skipExistingSurfaces &&
      takenAway(cut)
    )
      continue
    if (!cut.surface.parentId) continue
    const key = JSON.stringify([cut.source, cut.ownerId, cut.surface.parentId])
    // A floor or ceiling that took the place of another takes over what the stair cut in it.
    const gone = eligible(cut)
      ? undefined
      : before(cut).find(
          ({ surface, polygon }) =>
            !nodes[surface.id] &&
            surface.parentId === cut.surface.parentId &&
            sideOf(surface) === side &&
            String(polygon) === String(cut.polygon),
        )?.surface.id
    const saved = existing.flatMap((o) =>
      gone && o.ownerId === cut.ownerId
        ? (o.legacyPlateCuts?.[gone] ?? o.legacyCeilingCuts?.[gone] ?? [])
        : [],
    )
    const rings = saved.length ? saved : [cut.polygon]
    byLevel.set(key, [
      ...(byLevel.get(key) ?? []),
      ...rings.map((polygon) => ({ ...cut, polygon })),
    ])
  }
  const patches: NodePatch[] = []
  const retained = new Set<string>()
  const [addedByLevel, deletedByLevel] = [new Map<string, string[]>(), new Map<string, string[]>()]
  const note = (list: Map<string, string[]>, levelId: string | null | undefined, id: string) => {
    if (levelId) list.set(levelId, [...(list.get(levelId) ?? []), id])
  }
  const remove = (opening: FloorOpeningNode) => {
    patches.push({ op: 'delete', id: opening.id })
    note(deletedByLevel, opening.parentId, opening.id)
  }
  for (const opening of authored) {
    if (!eligible(opening)) continue
    const owner = nodes[opening.ownerId!]
    if (
      !owner ||
      owner.type !== opening.source ||
      (owner.visible === false && !options.skipExistingSurfaces) ||
      turnedOffOpening(options.previous?.[owner.id], owner) ||
      followedOn(opening.source, opening.ownerId, opening.parentId, opening.drawnOn)
    ) {
      remove(opening)
      continue
    }
    const source = opening.source as Source
    const oldPose = ownerPose(opening.metadata.ownerPose)
    if (source === 'elevator') {
      if (!oldPose && options.skipExistingSurfaces) continue
      // It goes through a floor above its first stop and a ceiling under its last.
      const stops = resolveElevatorServiceLevels(owner as ElevatorNode, nodes)
      const through = opening.drawnOn === 'floor' ? stops.slice(1) : stops.slice(0, -1)
      if (!through.some((level) => level.id === opening.parentId)) {
        remove(opening)
        continue
      }
      if (!oldPose) continue
    }
    const start = oldPose ?? { position: [0, 0, 0], rotation: 0, width: 1, runLength: 1 }
    const pose = currentOwnerPose(nodes, source, owner, start)
    const between = source === 'stair' && opening.metadata.ownerOpeningTarget === 'between'
    // Drawn on a storey the stair passed, and no longer passes: that storey heals.
    if (
      between &&
      stairSurfaceEnd(owner as StairNode, opening.parentId ?? '', opening.drawnOn, nodes) !==
        'between'
    ) {
      remove(opening)
      continue
    }
    const target =
      source === 'elevator' || between
        ? opening.parentId
        : opening.metadata.ownerOpeningTarget === 'source' || opening.drawnOn === 'ceiling'
          ? (owner as StairNode).fromLevelId
          : (owner as StairNode).toLevelId
    const parentId = target && nodes[target] ? target : opening.parentId
    const poseChanged = oldPose && JSON.stringify(oldPose) !== JSON.stringify(pose)
    const polygon = poseChanged
      ? canonicalOpeningRing(follow(opening.polygon, oldPose, pose))
      : opening.polygon
    const metadata = { ...opening.metadata, ownerPose: pose }
    const data: Partial<FloorOpeningNode> = {}
    if (JSON.stringify(polygon) !== JSON.stringify(opening.polygon)) data.polygon = polygon
    if (parentId !== opening.parentId) {
      data.parentId = parentId
      note(deletedByLevel, opening.parentId, opening.id)
      note(addedByLevel, parentId, opening.id)
    }
    if (JSON.stringify(metadata) !== JSON.stringify(opening.metadata)) data.metadata = metadata
    if (Object.keys(data).length) patches.push({ op: 'update', id: opening.id, data })
  }
  // Different writers can insert the same owners in different orders. Keep
  // each owner's surface order and append its new openings consistently.
  const groups = [...byLevel].sort(([, a], [, b]) => {
    const left = a[0]!.ownerId
    const right = b[0]!.ownerId
    return left < right ? -1 : left > right ? 1 : 0
  })
  for (const [key, cuts] of groups) {
    const [source, ownerId, levelId] = JSON.parse(key) as [Source, string, string]
    const siblings = existing
      .filter(
        (node) => node.source === source && node.ownerId === ownerId && node.parentId === levelId,
      )
      .sort((a, b) => a.id.localeCompare(b.id))
    cuts.sort(
      (a, b) =>
        sideOf(b.surface).localeCompare(sideOf(a.surface)) ||
        a.surface.id.localeCompare(b.surface.id) ||
        JSON.stringify(a.polygon).localeCompare(JSON.stringify(b.polygon)),
    )
    const added = !eligible({ ownerId, source })
    const old =
      siblings[0] ??
      (added
        ? undefined
        : existing.find(
            (node) =>
              node.source === source &&
              node.ownerId === ownerId &&
              node.drawnOn === sideOf(cuts[0]!.surface) &&
              !retained.has(node.id) &&
              !byLevel.has(JSON.stringify([source, ownerId, node.parentId])),
          ))
    // The level's own id stays with the opening a person reshaped there.
    const fresh = hashKey(JSON.stringify([source, ownerId, levelId]))
    const id =
      old?.id ??
      (nodes[fresh]
        ? hashKey(JSON.stringify([source, ownerId, levelId, sideOf(cuts[0]!.surface)]))
        : fresh)
    // What an unchanged owner already cuts there stays as it is.
    const held = (cuts: Record<string, [number, number][][]> | undefined) =>
      Object.fromEntries(Object.entries((added && cuts) || {}).filter(([id]) => nodes[id]))
    const legacyPlateCuts = held(old?.legacyPlateCuts)
    const legacyCeilingCuts = held(old?.legacyCeilingCuts)
    const heldPrimary = added && old && nodes[old.surfaceId!] ? old : undefined
    for (const cut of cuts) {
      const map = sideOf(cut.surface) === 'floor' ? legacyPlateCuts : legacyCeilingCuts
      const rings = map[cut.surface.id] ?? []
      if (!rings.some((ring) => JSON.stringify(ring) === JSON.stringify(cut.polygon)))
        map[cut.surface.id] = [...rings, cut.polygon]
    }
    const primary = cuts[0]!
    const candidate = FloorOpeningSchema.parse({
      ...old,
      id,
      parentId: levelId,
      name: source === 'stair' ? 'Stair opening' : 'Elevator opening',
      polygon: heldPrimary?.polygon ?? canonicalOpeningRing(primary.polygon),
      source,
      ownerId,
      surfaceId: heldPrimary?.surfaceId ?? primary.surface.id,
      drawnOn: heldPrimary?.drawnOn ?? sideOf(primary.surface),
      cutsPrimary: true,
      cutsAdjacent: false,
      legacyPlateCuts: Object.keys(legacyPlateCuts).length ? legacyPlateCuts : undefined,
      legacyCeilingCuts: Object.keys(legacyCeilingCuts).length ? legacyCeilingCuts : undefined,
    })
    retained.add(id)
    if (old) {
      const data: Record<string, unknown> = {}
      for (const property of [
        'parentId',
        'surfaceId',
        'polygon',
        'legacyPlateCuts',
        'legacyCeilingCuts',
        'drawnOn',
      ])
        if (
          JSON.stringify(old[property as keyof FloorOpeningNode]) !==
          JSON.stringify(candidate[property as keyof FloorOpeningNode])
        )
          data[property] = candidate[property as keyof FloorOpeningNode]
      if (Object.keys(data).length)
        patches.push({ op: 'update', id: old.id, data: data as Partial<AnyNode> })
      if (old.parentId !== candidate.parentId) {
        note(deletedByLevel, old.parentId, old.id)
        note(addedByLevel, candidate.parentId, old.id)
      }
    } else {
      patches.push({ op: 'create', node: candidate })
      note(addedByLevel, candidate.parentId, id)
    }
  }
  for (const opening of existing) {
    if (!eligible(opening) || retained.has(opening.id) || options.skipExistingSurfaces) continue
    remove(opening)
  }
  for (const levelId of new Set([...addedByLevel.keys(), ...deletedByLevel.keys()])) {
    const level = nodes[levelId] as LevelNode | undefined
    if (!level) continue
    const children = [
      ...level.children.filter((id) => !deletedByLevel.get(levelId)?.includes(id)),
      ...(addedByLevel.get(levelId) ?? []),
    ] as AnyNodeId[]
    if (JSON.stringify(children) !== JSON.stringify(level.children))
      patches.push({ op: 'update', id: level.id, data: { children } })
  }
  return patches
}
