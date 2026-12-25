import { resolveAllSteps } from '../intent/graph'
import { automaticFloorHeight, floorPlateHoldsUnderside } from '../lib/floor-foundation-datum'
import { upperStoreyFootprints } from '../lib/floor-foundation-stack'
import { area, intersection } from '../lib/polygon-boolean'
import type { SceneNodes } from '../lib/structure-kernel'
import type { AnyNode, CeilingNode, SlabNode } from '../schema'
import { isNativeSlab, isNativeStair } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { planOwnedFloorOpenings } from '../systems/owned-floor-openings'
import { ensureSceneOpenings } from './ensure-scene-openings'
import { migrateExteriorThresholds } from './exterior-threshold-migration'
import { migrateFootprintFollowing } from './floor-follow-migration'
import { migrateFloorOpeningNodes } from './floor-opening-migration'
import { preserveLegacyWallDatums } from './legacy-wall-datums'
import { loadNodeViewSteps, loadStepMigration } from './load-migration'
import {
  materializeLegacyAutoOpenings,
  migrateOwnedFloorOpenings,
  reclaimOwnedFloorOpeningHoles,
} from './owned-floor-opening-migration'
import { reconcileStructureWithStableIdSteps } from './structure-id'

function roomHoles(slab: SlabNode | CeilingNode) {
  return (slab.holes ?? []).filter((_, i) => slab.holeMetadata?.[i]?.source === 'room')
}

function discardOrphanLegacySlabCuts(source: Record<string, unknown>) {
  let nodes = source
  for (const value of Object.values(source)) {
    const slab = value as SlabNode | CeilingNode
    if ((!isNativeSlab(slab) && slab.type !== 'ceiling') || !slab.holes?.length) continue
    const kept = slab.holes.flatMap((hole, index) => {
      const metadata = slab.holeMetadata?.[index]
      const ownerId = metadata?.source === 'stair' ? metadata.stairId : metadata?.elevatorId
      const orphan =
        (metadata?.source === 'stair' || metadata?.source === 'elevator') &&
        (!ownerId || (source[ownerId] as AnyNode | undefined)?.type !== metadata.source)
      if (orphan) return []
      return [{ hole, metadata: metadata ?? { source: 'manual' as const } }]
    })
    if (kept.length === slab.holes.length) continue
    if (nodes === source) nodes = { ...source }
    nodes[slab.id] = {
      ...slab,
      holes: kept.map((entry) => entry.hole),
      holeMetadata: kept.map((entry) => entry.metadata),
    }
  }
  return nodes
}

function rehomeRetiredPlateCuts(source: Record<string, AnyNode>, legacy: Record<string, AnyNode>) {
  let nodes = source
  const plates = Object.values(source).filter(
    (node): node is SlabNode => isNativeSlab(node) && node.plateRole !== undefined,
  )
  for (const opening of Object.values(source)) {
    if (opening.type !== 'floor-opening' || !opening.legacyPlateCuts) continue
    let cuts: typeof opening.legacyPlateCuts | undefined
    for (const [sourceId, rings] of Object.entries(opening.legacyPlateCuts)) {
      if (isNativeSlab(source[sourceId])) continue
      const former = legacy[sourceId]
      if (!isNativeSlab(former)) continue
      const target = plates
        .filter(
          (plate) =>
            plate.parentId === former.parentId &&
            Math.abs(plate.elevation - former.elevation) < 0.005 &&
            rings.some((ring) => area(intersection(ring, plate.polygon)) > 1e-4),
        )
        .map((plate) => ({
          plate,
          overlap: area(intersection(former.polygon, plate.polygon)),
        }))
        .sort((a, b) => b.overlap - a.overlap || a.plate.id.localeCompare(b.plate.id))[0]?.plate
      if (!target) continue
      cuts ??= { ...opening.legacyPlateCuts }
      delete cuts[sourceId]
      cuts[target.id] = [...(cuts[target.id] ?? []), ...rings]
    }
    if (!cuts) continue
    if (nodes === source) nodes = { ...source }
    nodes[opening.id] = { ...opening, legacyPlateCuts: cuts }
  }
  return nodes
}

export function alignLegacyStairCuts(source: Record<string, AnyNode>) {
  let nodes = source
  const openings = Object.values(source).filter((node) => node.type === 'floor-opening')
  for (const opening of openings) {
    if (opening.source !== 'stair' || !opening.legacyPlateCuts) continue
    const stair = opening.ownerId ? source[opening.ownerId] : undefined
    if (!isNativeStair(stair)) continue
    const ceilings = openings.filter((other) => {
      if (
        other === opening ||
        other.source !== 'stair' ||
        other.parentId !== opening.parentId ||
        !other.ownerId ||
        other.ownerId.localeCompare(opening.ownerId ?? '') >= 0
      )
        return false
      const owner = other.ownerId ? source[other.ownerId] : undefined
      return (
        isNativeStair(owner) &&
        owner.fromLevelId === stair.fromLevelId &&
        owner.toLevelId === stair.toLevelId &&
        other.legacyCeilingCuts !== undefined
      )
    })
    if (!ceilings.length) continue
    let cuts: typeof opening.legacyPlateCuts | undefined
    for (const [plateId, rings] of Object.entries(opening.legacyPlateCuts)) {
      const matched = rings.map((ring) => {
        const size = area([{ outer: ring, holes: [] }])
        const candidate = ceilings
          .flatMap((ceiling) => Object.values(ceiling.legacyCeilingCuts ?? {}).flat())
          .map((hole) => ({ hole, shared: area(intersection(ring, hole)) }))
          .sort((a, b) => b.shared - a.shared)[0]
        return candidate && candidate.shared >= size * 0.6 ? candidate.hole : ring
      })
      if (JSON.stringify(matched) === JSON.stringify(rings)) continue
      cuts ??= { ...opening.legacyPlateCuts }
      cuts[plateId] = matched
    }
    if (!cuts) continue
    if (nodes === source) nodes = { ...source }
    nodes[opening.id] = { ...opening, legacyPlateCuts: cuts }
  }
  return nodes
}

function* reconcileStructureOnView(
  storedNodes: Record<string, unknown>,
  legacyNodes: Record<string, unknown>,
  options: { legacyOpeningsPrepared?: boolean },
) {
  // A saved link carries no value, and the rooms and ceilings depend on where a linked wall ends.
  const sourceNodes = yield* resolveAllSteps(storedNodes)
  const legacyOpeningsPrepared =
    options.legacyOpeningsPrepared ||
    Object.values(sourceNodes).some(
      (node) =>
        (node as AnyNode).type === 'level' &&
        (node as AnyNode & { metadata?: { legacyAutoOpeningsMigrated?: boolean } }).metadata
          ?.legacyAutoOpeningsMigrated === true,
    )
  const materialized = legacyOpeningsPrepared
    ? sourceNodes
    : materializeLegacyAutoOpenings(sourceNodes)
  const legacyRecessed = Object.values(materialized).filter((node): node is SlabNode => {
    const slab = node as SlabNode
    return (
      isNativeSlab(slab) && slab.recessed === true && slab.autoFromWalls === true && !slab.boundary
    )
  })
  const openings = migrateFloorOpeningNodes(reclaimOwnedFloorOpeningHoles(materialized).nodes)
  let input = legacyRecessed.length ? { ...openings.nodes } : openings.nodes
  input = ensureSceneOpenings(input).nodes
  for (const node of Object.values(sourceNodes)) {
    yield
    const plate = node as SlabNode
    if (
      !isNativeSlab(plate) ||
      plate.plateRole !== 'base' ||
      plate.floorHeight === undefined ||
      !floorPlateHoldsUnderside(sourceNodes as Record<string, AnyNode>, plate)
    )
      continue
    const restingUnderside =
      automaticFloorHeight(sourceNodes as Record<string, AnyNode>, plate) - DEFAULT_SLAB_ELEVATION
    const { floorHeight, ...withoutLift } = plate
    if (input === openings.nodes) input = { ...openings.nodes }
    input[plate.id] = {
      ...withoutLift,
      elevation: floorHeight,
      thickness: Math.max(plate.thickness, floorHeight - restingUnderside),
      ...(plate.foundation?.type === 'solid'
        ? { foundation: { ...plate.foundation, type: 'none' } }
        : {}),
    }
  }
  // M4 deliberately leaves these authored recesses intact. Let their coverage
  // identify the room whose floor they supply without making them candidates for retirement.
  for (const slab of legacyRecessed) {
    yield
    input[slab.id] = { ...slab, autoFromWalls: false }
    for (const zone of Object.values(input)) {
      yield
      if (
        (zone as AnyNode).type !== 'zone' ||
        (zone as import('../schema').ZoneNode).parentId !== slab.parentId
      )
        continue
      const room = zone as import('../schema').ZoneNode
      if (room.floor?.sourceSlabId || room.hasFloor === false) continue
      const covered = area(intersection(room.polygon, slab.polygon))
      if (covered < area([{ outer: room.polygon, holes: room.holes }]) * 0.95) continue
      input[room.id] = { ...room, floor: { ...room.floor, sourceSlabId: slab.id } }
    }
  }
  input = migrateOwnedFloorOpenings(input).nodes
  input = rehomeRetiredPlateCuts(
    input as Record<string, AnyNode>,
    legacyNodes as Record<string, AnyNode>,
  )
  let result = yield* reconcileStructureWithStableIdSteps({ nodes: input as SceneNodes })
  if (
    result.patches.some(
      (patch) =>
        patch.op === 'update' &&
        (input[patch.id] as AnyNode | undefined)?.type === 'slab' &&
        'zoneIds' in patch.data,
    )
  ) {
    for (let pass = 0; pass < 2; pass++) {
      const settled = yield* reconcileStructureWithStableIdSteps({ nodes: result.nodes })
      if (!settled.patches.length) break
      result = settled
    }
  }
  let restoredNodes: Record<string, AnyNode> | undefined
  if (legacyRecessed.length) {
    restoredNodes = { ...result.nodes }
    for (const slab of legacyRecessed) restoredNodes[slab.id] = { ...slab, autoFromWalls: false }
  }
  for (const id in result.nodes) {
    yield
    const node = result.nodes[id]!
    const before = input[id] as SlabNode | CeilingNode | undefined
    if (
      node === before ||
      (!isNativeSlab(node) && node.type !== 'ceiling') ||
      before?.type !== node.type ||
      node.boundary !== 'auto' ||
      before.boundary !== 'auto' ||
      node.holeMetadata?.some((entry) => entry.source === 'floor-opening') ||
      before.holeMetadata?.some((entry) => entry.source === 'floor-opening') ||
      JSON.stringify([
        node.polygon,
        isNativeSlab(node) ? node.zoneIds : node.zoneId,
        roomHoles(node),
      ]) !==
        JSON.stringify([
          before.polygon,
          isNativeSlab(before) ? before.zoneIds : before.zoneId,
          roomHoles(before),
        ])
    )
      continue
    // Loading an unchanged plate must not clip or quantise saved user/stair holes.
    const metadataKey = (metadata: unknown) =>
      JSON.stringify(metadata && Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b)))
    const savedHoles = before.holes ?? []
    const savedMetadata = before.holeMetadata ?? []
    const derivedMetadata = node.holeMetadata ?? []
    const oldCuts = new Set(savedMetadata.map(metadataKey))
    const added = (node.holes ?? []).flatMap((hole, index) =>
      oldCuts.has(metadataKey(derivedMetadata[index]))
        ? []
        : [{ hole, metadata: derivedMetadata[index] ?? { source: 'manual' as const } }],
    )
    const restored = {
      ...node,
      holes: [...savedHoles, ...added.map((entry) => entry.hole)],
      holeMetadata: [...savedMetadata, ...added.map((entry) => entry.metadata)],
    }
    restoredNodes ??= { ...result.nodes }
    restoredNodes[id] = JSON.stringify(restored) === JSON.stringify(before) ? before : restored
  }
  const cleaned = discardOrphanLegacySlabCuts(restoredNodes ?? result.nodes)
  const materializedOwned = legacyOpeningsPrepared
    ? cleaned
    : materializeLegacyAutoOpenings(cleaned)
  const owned = migrateOwnedFloorOpenings(materializedOwned)
  let nodes = owned.nodes as Record<string, AnyNode>
  const rehomed = rehomeRetiredPlateCuts(nodes, legacyNodes as Record<string, AnyNode>)
  nodes = alignLegacyStairCuts(rehomed)
  const intentChanges = planOwnedFloorOpenings(nodes, {
    skipExistingSurfaces: true,
    enforceReach: false,
    materializedNodes: materializedOwned as Record<string, AnyNode>,
  })
  if (intentChanges.length) {
    nodes = { ...nodes }
    for (const change of intentChanges) {
      yield
      if (change.op === 'create') nodes[change.node.id] = change.node
      else if (change.op === 'delete') delete nodes[change.id]
      else nodes[change.id] = { ...nodes[change.id], ...change.data } as AnyNode
    }
  }
  if (owned.changed || nodes !== owned.nodes || intentChanges.length)
    nodes = (yield* reconcileStructureWithStableIdSteps({ nodes })).nodes as Record<string, AnyNode>
  nodes = ensureSceneOpenings(nodes).nodes
  nodes = preserveLegacyWallDatums(legacyNodes as Record<string, AnyNode>, nodes)
  for (const level of Object.values(nodes)) {
    yield
    if (level.type !== 'level' || !level.metadata?.legacyRoomMigrationPending) continue
    const { legacyRoomMigrationPending: _pending, ...metadata } = level.metadata
    nodes = { ...nodes, [level.id]: { ...level, metadata } }
  }
  const followed = migrateFootprintFollowing(nodes, legacyNodes as Record<string, AnyNode>)
  // Walls that now follow the storey plane reach the ceilings, which stop at their faces.
  if (followed !== nodes)
    nodes = (yield* reconcileStructureWithStableIdSteps({ nodes: followed })).nodes as Record<
      string,
      AnyNode
    >
  nodes = migrateExteriorThresholds(nodes, legacyNodes)

  if (sourceNodes !== storedNodes)
    nodes = Object.fromEntries(
      Object.entries(nodes).map(([id, node]) => [
        id,
        node === sourceNodes[id] ? (storedNodes[id] as AnyNode) : node,
      ]),
    )
  if (
    Object.keys(nodes).length === Object.keys(storedNodes).length &&
    Object.entries(nodes).every(([id, node]) => node === storedNodes[id])
  ) {
    nodes = storedNodes as SceneNodes
  }
  // Build the support map during load so the first height gesture stays responsive.
  upperStoreyFootprints(nodes)
  return { nodes, changed: nodes !== storedNodes }
}

export const reconcileStructureOnLoad: ReturnType<
  typeof loadStepMigration<
    [legacyNodes?: Record<string, unknown>, options?: { legacyOpeningsPrepared?: boolean }],
    { nodes: SceneNodes; changed: boolean }
  >
> = loadStepMigration(
  'structure reconcile',
  function* (
    view: Record<string, unknown>,
    legacyNodes?: Record<string, unknown>,
    options: { legacyOpeningsPrepared?: boolean } = {},
  ) {
    return yield* reconcileStructureOnView(
      view,
      legacyNodes === undefined ? view : (yield* loadNodeViewSteps(legacyNodes)).view,
      options,
    )
  },
  (nodes) => ({ nodes: nodes as SceneNodes, changed: false }),
)
