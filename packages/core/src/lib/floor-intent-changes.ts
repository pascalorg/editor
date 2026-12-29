import { applySceneChanges } from '../agent-operations/apply-changes'
import { boundaries, roomFace } from '../commands/structure/shared'
import { queryNodes } from '../runtime/node-queries'
import type {
  AnyNode,
  AnyNodeId,
  CeilingNode,
  DoorNode,
  RoofNode,
  SlabNode,
  WindowNode,
  ZoneNode,
} from '../schema'
import { hasNativeTrait } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { coveredStoreyId } from '../services/roof-level'
import {
  findLevelBelowId,
  getLevelElevations,
  getWallCoveringSlabUnderside,
  getWallTopOver,
  getWallTopRange,
} from '../services/storey'
import {
  automaticFloorHeight,
  floorPlateAtGroundContact,
  floorPlateHoldsUnderside,
  footprintSupportsNode,
  isUpperFloorWrite,
  supportDerivedFloorHeight,
  upperFloorThicknessWrite,
  upperFloorTopWrite,
} from './floor-foundation-datum'
import {
  changedLevelConstructionDisplacements,
  footprintStackChanges,
  isMeaningfulFloorFootprint,
} from './floor-foundation-stack'
import { floorRoomFaces } from './floor-room-faces'
import { getOpeningFloorTarget, wallSupportForNodes } from './opening-floor-datum'
import { area, intersection } from './polygon-boolean'
import { roomFloorElevationOffset, storedRoomFloorElevation } from './room-floor-elevation'
import {
  checkRoomFloor,
  getRoomBaseElevation,
  type RoomFloorConflict,
  roundFloorElevation,
} from './room-floor-feasibility'

type Update = { id: AnyNodeId; data: Partial<AnyNode> }

/**
 * The opening a created one repeats: same kind, size and place on a wall
 * running the same line, as in a duplicated level. The copy is judged like
 * its source, refused only when it fits worse, so copying a level never fails
 * on an opening the original already has.
 */
function copiedOpening(
  nodes: Readonly<Record<string, AnyNode>>,
  draft: Readonly<Record<string, AnyNode>>,
  opening: DoorNode | WindowNode,
) {
  const wall = draft[opening.parentId!]
  if (!hasNativeTrait(wall, 'joins')) return undefined
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
  return Object.values(nodes).find((node) => {
    if (
      !hasNativeTrait(node, 'wallCut') ||
      node.type !== opening.type ||
      node.width !== opening.width ||
      node.height !== opening.height ||
      !same(node.position, opening.position)
    )
      return false
    const host = nodes[node.parentId!]
    return (
      hasNativeTrait(host, 'joins') &&
      same(host.start, wall.start) &&
      same(host.end, wall.end) &&
      same(host.curveOffset, wall.curveOffset)
    )
  })
}

function normalizeBasePlateIntent(
  nodes: Readonly<Record<string, AnyNode>>,
  updates: readonly Update[],
): Update[] {
  return updates.map((update) => {
    const plate = nodes[update.id]
    const patch = update.data as Partial<SlabNode>
    if (!hasNativeTrait(plate, 'polygon') || plate.plateRole !== 'base') return update
    // A reference rebase can need an explicit current top even when that top
    // equals the old resting height; normalizing it away would move the floor.
    if (Object.hasOwn(patch, 'referenceFloorElevation')) return update
    const supported = floorPlateHoldsUnderside(nodes, plate)
    if (supported) {
      if (
        !Object.hasOwn(patch, 'floorHeight') &&
        patch.thickness === undefined &&
        patch.elevation === undefined
      )
        return update
      const nextTop =
        patch.floorHeight !== undefined
          ? (patch.floorHeight ?? automaticFloorHeight(nodes, plate))
          : patch.elevation
      const { elevation, thickness } = patch
      // The store guard expands a normalized plan again: what it already settled stays.
      const settled =
        patch.floorHeight === undefined &&
        elevation !== undefined &&
        thickness !== undefined &&
        isUpperFloorWrite(plate, { elevation, thickness })
      return {
        ...update,
        data: {
          ...update.data,
          floorHeight: undefined,
          ...(settled
            ? { elevation, thickness }
            : nextTop === undefined
              ? upperFloorThicknessWrite(plate, thickness ?? plate.thickness)
              : upperFloorTopWrite(plate, nextTop)),
        } as Partial<AnyNode>,
      }
    }
    if (Object.hasOwn(patch, 'floorHeight')) {
      const resting = supportDerivedFloorHeight(nodes, plate)
      const atRest = patch.floorHeight == null || Math.abs(patch.floorHeight - resting) <= 0.001
      const keepExplicitRest =
        plate.referenceFloorElevation !== undefined &&
        Math.abs(plate.referenceFloorElevation - resting) > 0.001
      // The store guard can expand a normalized plan again. Its cleared height
      // must not erase the foundation already resolved for a raised top. The
      // slab sits on the foundation, so only a top above grade + thickness has one.
      const foundationHeight =
        (patch.floorHeight ?? resting) -
        (resting - DEFAULT_SLAB_ELEVATION) -
        (patch.thickness ?? plate.thickness)
      const foundation =
        foundationHeight <= 0.0005
          ? { ...plate.foundation, ...patch.foundation, type: 'none' as const }
          : (patch.foundation ??
            (patch.floorHeight == null
              ? { ...plate.foundation, type: 'none' as const }
              : plate.foundation?.type === 'solid'
                ? plate.foundation
                : {
                    type: 'solid' as const,
                    material: plate.foundation?.material ?? 'library:preset-midgrey',
                  }))
      return {
        ...update,
        data: {
          ...update.data,
          floorHeight: atRest && !keepExplicitRest ? undefined : (patch.floorHeight ?? resting),
          ...(foundation ? { foundation } : {}),
        } as Partial<AnyNode>,
      }
    }
    return update
  })
}

function basePlateMove(nodes: Readonly<Record<string, AnyNode>>, { id, data }: Update) {
  const plate = nodes[id]
  if (
    !hasNativeTrait(plate, 'polygon') ||
    plate.plateRole !== 'base' ||
    (!Object.hasOwn(data, 'floorHeight') && !Object.hasOwn(data, 'elevation'))
  )
    return null
  const patch = data as Partial<SlabNode>
  const delta =
    (patch.elevation ?? patch.floorHeight ?? automaticFloorHeight(nodes, plate)) -
    (plate.floorHeight ?? plate.elevation)
  return { plate, delta }
}

/**
 * Plan the stack, roof and ceiling moves together, against the same set of
 * surviving supports. Apply topology edits first, leaving the original plate
 * heights in place so the stack computes their displacement exactly once.
 */
function floorConstructionPlan(
  nodes: Readonly<Record<string, AnyNode>>,
  updates: readonly Update[],
  created: readonly AnyNode[],
  deleted: readonly string[],
) {
  const intent = normalizeBasePlateIntent(nodes, updates)
  let supports = nodes
  if (intent.some((update) => basePlateMove(nodes, update)?.delta)) {
    // Unsettled: a check runs before the write clears what still points at a deleted node.
    supports = applySceneChanges(
      nodes,
      {
        update: intent.map((update) => {
          const move = basePlateMove(nodes, update)
          if (!move) return update
          return {
            id: update.id,
            data: {
              ...update.data,
              floorHeight: move.plate.floorHeight,
              elevation: move.plate.elevation,
            },
          }
        }),
        create: created.map((node) => ({ node })),
        delete: [...deleted],
      },
      'roof-preview',
    )
  }
  const stack = footprintStackChanges(supports, intent)
  const constructionUpdates = [...intent, ...stack.updates]
  const shared = movedRoofAndCeilingPlans(supports, constructionUpdates)
  return { constructionUpdates, conflicts: stack.conflicts, ...shared }
}

function movedRoofAndCeilingPlans(
  nodes: Readonly<Record<string, AnyNode>>,
  constructionUpdates: readonly Update[],
): {
  roofs: Map<string, { node: RoofNode; plateIds: string[]; deltas: number[] }>
  ceilings: Map<string, { node: CeilingNode; plateIds: string[]; deltas: number[] }>
} {
  const roofs = new Map<string, { node: RoofNode; plateIds: string[]; deltas: number[] }>()
  const ceilings = new Map<string, { node: CeilingNode; plateIds: string[]; deltas: number[] }>()
  const plateDeltas = new Map<string, number>()
  for (const update of constructionUpdates) {
    const move = basePlateMove(nodes, update)
    if (move && Math.abs(move.delta) >= 1e-6) plateDeltas.set(move.plate.id, move.delta)
  }
  if (!plateDeltas.size) return { roofs, ceilings }

  // The roof holder and the storey it covers can move independently. Even an
  // unchanged plate may rise with its storey or need to offset a moving holder.
  const before = getLevelElevations(nodes)
  const after = { ...nodes }
  for (const { id, data } of constructionUpdates) {
    if (after[id]) after[id] = { ...after[id], ...data } as AnyNode
  }
  const next = getLevelElevations(after)
  const shift = (id: string) => (next.get(id)?.baseY ?? 0) - (before.get(id)?.baseY ?? 0)
  const plates = new Map<string, SlabNode[]>()
  for (const plate of queryNodes<SlabNode>(after, { type: 'slab' })) {
    if (!hasNativeTrait(plate, 'polygon') || plate.plateRole !== 'base' || !plate.parentId) continue
    const group = plates.get(plate.parentId) ?? []
    group.push(plate)
    plates.set(plate.parentId, group)
  }
  const byId = (a: AnyNode, b: AnyNode) => a.id.localeCompare(b.id)
  for (const group of plates.values()) group.sort(byId)
  for (const node of [
    ...queryNodes<RoofNode | CeilingNode>(after, { type: ['roof', 'ceiling'] }),
  ].sort(byId)) {
    if (!node.parentId) continue
    const isRoof = node.type === 'roof'
    if (isRoof && !hasNativeTrait(node, 'canopy')) continue
    if (isRoof ? node.support && node.support.kind !== 'level' : node.height === undefined) continue
    const owner = isRoof ? coveredStoreyId(after, node) : node.parentId
    if (!owner) continue
    const group = plates.get(owner)
    if (!group) continue
    const relativeShift = shift(owner) - shift(node.parentId)
    if (Math.abs(relativeShift) < 1e-6 && !group.some((plate) => plateDeltas.has(plate.id)))
      continue

    // Include stationary plates in the conflict check for a shared roof.
    const overlaps = group.filter((plate) => footprintSupportsNode(plate, node, after))
    // Legacy scenes may have no room annotations. When rooms do exist,
    // leftover slivers inside those footprints are not independent supports.
    const occupied = overlaps.filter((plate) => isMeaningfulFloorFootprint(after, plate))
    const supports = occupied.length ? occupied : overlaps
    const deltas = supports.map((plate) => (plateDeltas.get(plate.id) ?? 0) + relativeShift)
    if (!deltas.some((delta) => Math.abs(delta) >= 1e-6)) continue
    const plateIds = supports.map((plate) => plate.id)
    if (isRoof) roofs.set(node.id, { node, plateIds, deltas })
    else ceilings.set(node.id, { node, plateIds, deltas })
  }
  return { roofs, ceilings }
}

export function expandFloorIntentChanges(
  nodes: Readonly<Record<string, AnyNode>>,
  updates: readonly Update[],
  created: readonly AnyNode[] = [],
  deleted: readonly string[] = [],
): Update[] {
  const { constructionUpdates, roofs, ceilings } = floorConstructionPlan(
    nodes,
    updates,
    created,
    deleted,
  )
  const result = constructionUpdates.map((update) => ({ ...update }))
  const plateUpdates = constructionUpdates.filter(({ id }) => {
    const plate = nodes[id]
    return hasNativeTrait(plate, 'polygon') && plate.plateRole === 'base'
  })
  if (!plateUpdates.length) return result
  const constructed = { ...nodes }
  for (const { id, data } of plateUpdates) {
    const plate = nodes[id] as SlabNode
    const next = { ...plate, ...data } as SlabNode
    constructed[id] = {
      ...next,
      elevation:
        (data as Partial<SlabNode>).elevation ??
        next.floorHeight ??
        automaticFloorHeight(nodes, next),
    }
  }
  for (const { id } of plateUpdates) {
    const plate = nodes[id] as SlabNode
    const move = plateUpdates
      .filter((update) => update.id === id)
      .map((update) => basePlateMove(nodes, update))
      .find((each) => each?.delta)
    for (const zone of Object.values(nodes)) {
      if (
        zone.type !== 'zone' ||
        !(
          plate.zoneIds?.includes(zone.id) ||
          (zone.parentId === plate.parentId &&
            zone.floor?.support === 'open' &&
            area(intersection(plate.polygon, zone.polygon)) > 1e-6)
        ) ||
        zone.floor?.elevation === undefined
      )
        continue
      const index = result.findIndex((u) => u.id === zone.id)
      const data = index >= 0 ? (result[index]!.data as Partial<ZoneNode>) : {}
      if (data.floor && Object.hasOwn(data.floor, 'elevation')) continue
      const floor = data.floor ?? zone.floor
      if (floor?.elevation === undefined) continue
      // Authoring or clearing a floor height also changes what a stored step is measured from.
      const datum =
        roomFloorElevationOffset(nodes, zone.id) - roomFloorElevationOffset(constructed, zone.id)
      if (!move?.delta && !datum) continue
      const delta = datum
        ? (constructed[id] as SlabNode).elevation - (plate.floorHeight ?? plate.elevation)
        : move!.delta
      const elevation = roundFloorElevation(floor.elevation + delta + datum)
      if (datum && elevation === floor.elevation) continue
      const translated = { id: zone.id, data: { ...data, floor: { ...floor, elevation } } }
      if (index >= 0) result[index] = translated
      else result.push(translated)
    }
  }
  for (const { node, deltas } of roofs.values()) {
    const roofDelta = Math.max(...deltas)
    if (Math.abs(roofDelta) < 1e-6) continue
    const data: Partial<AnyNode> = {
      position: [
        node.position[0],
        roundFloorElevation(node.position[1] + roofDelta),
        node.position[2],
      ],
    }
    const existing = result.find((entry) => entry.id === node.id)
    if (!existing) result.push({ id: node.id, data })
    else if (!Object.hasOwn(existing.data, 'position'))
      existing.data = { ...existing.data, ...data } as Partial<AnyNode>
  }
  for (const { node, deltas } of ceilings.values()) {
    const ceilingDelta = Math.max(...deltas)
    if (Math.abs(ceilingDelta) < 1e-6) continue
    const data: Partial<AnyNode> = { height: roundFloorElevation(node.height! + ceilingDelta) }
    const existing = result.find((entry) => entry.id === node.id)
    if (!existing) result.push({ id: node.id, data })
    else if (!Object.hasOwn(existing.data, 'height'))
      existing.data = { ...existing.data, ...data } as Partial<AnyNode>
  }
  return result
}

export function floorIntentConflicts(
  nodes: Readonly<Record<string, AnyNode>>,
  updates: readonly Update[],
  created: readonly AnyNode[] = [],
  deleted: readonly string[] = [],
) {
  const sharedPlans = floorConstructionPlan(nodes, updates, created, deleted)
  if (sharedPlans.conflicts.length) return sharedPlans.conflicts
  const groundOnly: RoomFloorConflict[] = updates.flatMap(({ id, data }) => {
    const plate = nodes[id]
    if (!hasNativeTrait(plate, 'polygon') || plate.plateRole !== 'base') return []
    const patch = data as Partial<SlabNode>
    if (floorPlateAtGroundContact(nodes, plate)) return []
    if (patch.foundation?.type === 'solid')
      return [
        {
          code: 'floor-foundation-level',
          severity: 'error',
          nodeIds: [id],
          message: 'Only a plate at ground contact can have a solid foundation.',
        },
      ]
    return []
  })
  if (groundOnly.length) return groundOnly
  // The edit as an overlay of the ids it touches: reading the whole scene is left to an edit that
  // reaches a level (below), so an unrelated edit reads only what it names.
  const overlay = new Map<string, AnyNode | undefined>()
  const at = (id: string) => (overlay.has(id) ? overlay.get(id) : nodes[id])
  const normalized = updates.map((update) => {
    const { id, data } = update
    const node = at(id)
    if (!node) return update
    const plate = { ...node, ...data } as AnyNode
    if (
      hasNativeTrait(plate, 'polygon') &&
      plate.plateRole === 'base' &&
      Object.hasOwn(data, 'floorHeight') &&
      !Object.hasOwn(data, 'elevation')
    ) {
      const elevation = plate.floorHeight ?? automaticFloorHeight(nodes, plate)
      overlay.set(id, { ...plate, elevation })
      return { id, data: { ...data, elevation } }
    }
    overlay.set(id, plate)
    return update
  })
  for (const node of created) overlay.set(node.id, node)
  for (const id of deleted) overlay.set(id, undefined)
  let whole: Record<string, AnyNode> | undefined
  // Unsettled, as above.
  const draft = () =>
    (whole ??= applySceneChanges(
      nodes,
      {
        update: normalized,
        create: created.map((node) => ({ node })),
        delete: [...deleted],
      },
      'roof-preview',
    ))
  const sharedConflicts: RoomFloorConflict[] = []
  for (const { node, plateIds, deltas } of sharedPlans.roofs.values()) {
    if (Math.max(...deltas) - Math.min(...deltas) > 1e-6) {
      sharedConflicts.push({
        code: 'floor-foundation-shared-storey',
        severity: 'error',
        nodeIds: [node.id, ...plateIds],
        message:
          'The roof sits over floors moving by different heights. Move them by the same amount.',
      })
    }
  }
  for (const { node, plateIds, deltas } of sharedPlans.ceilings.values()) {
    if (Math.max(...deltas) - Math.min(...deltas) > 1e-6) {
      sharedConflicts.push({
        code: 'floor-foundation-shared-storey',
        severity: 'error',
        nodeIds: [node.id, ...plateIds],
        message:
          'The ceiling sits over floors moving by different heights. Move them by the same amount.',
      })
    }
  }
  if (sharedConflicts.length) return sharedConflicts
  // Only slabs displace a level's construction.
  const changedDisplacements = [...overlay].some(
    ([id, node]) => hasNativeTrait(node, 'polygon') || hasNativeTrait(nodes[id], 'polygon'),
  )
    ? changedLevelConstructionDisplacements(nodes, draft())
    : new Set<string>()
  const baseHeightChanges = updates.filter(
    ({ id, data }) =>
      hasNativeTrait(nodes[id], 'polygon') &&
      nodes[id].plateRole === 'base' &&
      (Object.hasOwn(data, 'floorHeight') || Object.hasOwn(data, 'elevation')),
  )
  if (
    !created.length &&
    !changedDisplacements.size &&
    baseHeightChanges.length &&
    baseHeightChanges.every(
      ({ id, data }) =>
        floorPlateAtGroundContact(nodes, nodes[id] as SlabNode) &&
        Object.keys(data).every(
          (key) =>
            ['floorHeight', 'foundation', 'slots', 'name'].includes(key) ||
            data[key as keyof typeof data] === nodes[id]![key as keyof AnyNode],
        ),
    )
  ) {
    const translated = new Map(
      expandFloorIntentChanges(nodes, baseHeightChanges, created, deleted).map((update) => [
        update.id,
        update.data,
      ]),
    )
    if (
      updates.every(({ id, data }) =>
        Object.entries(data).every(
          ([key, value]) =>
            ['slots', 'foundation', 'name'].includes(key) ||
            JSON.stringify(value) === JSON.stringify(translated.get(id)?.[key as keyof AnyNode]),
        ),
      )
    )
      return []
  }
  const verticalBases = updates.flatMap(({ id, data }) => {
    const plate = nodes[id]
    return hasNativeTrait(plate, 'polygon') &&
      plate.plateRole === 'base' &&
      ['floorHeight', 'thickness', 'polygon', 'holes'].some((key) => Object.hasOwn(data, key))
      ? [{ plate, data: data as Partial<SlabNode> }]
      : []
  })
  const baseDeltas = verticalBases.map(({ plate, data }) =>
    Object.hasOwn(data, 'elevation')
      ? roundFloorElevation((data as Partial<SlabNode>).elevation! - plate.elevation)
      : Object.hasOwn(data, 'floorHeight')
        ? roundFloorElevation(
            (data.floorHeight ?? automaticFloorHeight(nodes, plate)) -
              (plate.floorHeight ?? plate.elevation),
          )
        : 0,
  )
  const matchesBaseDelta = (delta: number) =>
    baseDeltas.some((baseDelta) => Math.abs(baseDelta - delta) <= 1e-6)
  const baseOnly =
    !created.length &&
    verticalBases.length > 0 &&
    updates.every(({ id, data }) => {
      const node = nodes[id]
      if (hasNativeTrait(node, 'polygon') && node.plateRole === 'base')
        return Object.keys(data).every((key) =>
          [
            'floorHeight',
            'elevation',
            'thickness',
            'polygon',
            'holes',
            'foundation',
            'slots',
            'name',
          ].includes(key),
        )
      if (node?.type === 'zone') {
        const floor = (data as Partial<ZoneNode>).floor
        return (
          Object.keys(data).every((key) => key === 'floor') &&
          floor?.elevation !== undefined &&
          matchesBaseDelta(floor.elevation - (node.floor?.elevation ?? 0))
        )
      }
      if (node?.type === 'ceiling')
        return (
          Object.keys(data).every((key) => key === 'height') &&
          typeof (data as Partial<CeilingNode>).height === 'number' &&
          matchesBaseDelta((data as Partial<CeilingNode>).height! - (node.height ?? 0))
        )
      if (hasNativeTrait(node, 'canopy')) {
        const position = (data as Partial<RoofNode>).position
        return (
          Object.keys(data).every((key) => key === 'position') &&
          Array.isArray(position) &&
          matchesBaseDelta(position[1] - node.position[1])
        )
      }
      return false
    })
  const loweringPlates = verticalBases.filter(({ plate, data }) => {
    if (Object.hasOwn(data, 'polygon') || Object.hasOwn(data, 'holes')) return true
    const top = Object.hasOwn(data, 'elevation')
      ? data.elevation!
      : Object.hasOwn(data, 'floorHeight')
        ? (data.floorHeight ?? automaticFloorHeight(nodes, plate))
        : (plate.floorHeight ?? plate.elevation)
    return (
      top - (data.thickness ?? plate.thickness) <
      (plate.floorHeight ?? plate.elevation) - plate.thickness - 1e-6
    )
  })
  if (baseOnly && !loweringPlates.length) return []
  const levels = new Set<string>()
  const relevant = [
    'floor',
    'floorHeight',
    'thickness',
    'height',
    'verticalAnchor',
    'width',
    'position',
    'start',
    'end',
    'curveOffset',
    'justification',
    'supportSlabId',
    'supportOffset',
    'parentId',
    'children',
    'hasFloor',
    'elevation',
    'baseElevation',
    'polygon',
    'holes',
    'level',
  ]
  if (!baseOnly) {
    for (const { id, data } of [
      ...updates,
      ...created.map((node) => ({ id: node.id, data: node })),
    ]) {
      if (!relevant.some((key) => Object.hasOwn(data, key))) continue
      for (const read of [(id: string) => nodes[id], at]) {
        let node = read(id)
        const visited = new Set<string>()
        while (node && node.type !== 'level' && !visited.has(node.id)) {
          visited.add(node.id)
          node = node.parentId ? read(node.parentId) : undefined!
        }
        if (node?.type === 'level') levels.add(node.id)
      }
    }
  }
  if (!baseOnly) for (const id of changedDisplacements) levels.add(id)
  if (
    updates.some(({ id, data }) => {
      const plate = nodes[id] ?? at(id)
      return (
        hasNativeTrait(plate, 'polygon') &&
        plate.plateRole === 'base' &&
        ['thickness', 'floorHeight', 'polygon', 'holes'].some((field) => Object.hasOwn(data, field))
      )
    })
  ) {
    for (const graph of [nodes, draft()]) {
      const elevations = getLevelElevations(graph)
      for (const { id, data } of updates) {
        const plate = graph[id]
        if (
          !hasNativeTrait(plate, 'polygon') ||
          plate.plateRole !== 'base' ||
          !['thickness', 'floorHeight', 'polygon', 'holes'].some((field) =>
            Object.hasOwn(data, field),
          )
        )
          continue
        const levelId = plate.parentId
        if (!levelId) continue
        const below = findLevelBelowId(levelId, elevations)
        if (below) levels.add(below)
      }
    }
  }
  // Every conflict below stands on a level the edit reaches.
  if (!levels.size) return []
  const drafted = draft()
  const edited = new Set([...updates.map((u) => u.id), ...created.map((n) => n.id)])
  const zoneOnly = [...edited].every((id) => drafted[id]?.type === 'zone')
  const affectedWalls = new Set<string>()
  const spans = (graph: Readonly<Record<string, AnyNode>>, zone: ZoneNode) =>
    roomFace(graph, zone, floorRoomFaces(boundaries(graph, zone.parentId!)))?.spans ?? []
  if (zoneOnly)
    for (const id of edited)
      for (const graph of [nodes, drafted]) {
        const zone = graph[id]
        if (zone?.type === 'zone') {
          if (zone.boundaryWallIds?.length)
            for (const id of zone.boundaryWallIds) affectedWalls.add(id)
          else for (const span of spans(graph, zone)) affectedWalls.add(span.boundaryId)
        }
      }
  const ids = Object.values(drafted).flatMap((node) =>
    node.type === 'zone' &&
    levels.has(node.parentId!) &&
    (!baseOnly || verticalBases.some(({ plate }) => footprintSupportsNode(plate, node, drafted))) &&
    (!zoneOnly ||
      edited.has(node.id) ||
      (node.boundaryWallIds?.some((id) => affectedWalls.has(id)) ??
        spans(drafted, node).some((span) => affectedWalls.has(span.boundaryId))))
      ? [node.id]
      : [],
  )

  const conflicts = [...ids].flatMap((id) => {
    const zone = drafted[id] as ZoneNode
    if (zone.floor?.support === 'open' || zone.spaceRole !== 'room' || zone.hasFloor === false)
      return []
    const elevation =
      storedRoomFloorElevation(drafted, zone.id) ?? getRoomBaseElevation(drafted, zone.id)
    const check = checkRoomFloor(drafted, id, elevation)
    const previous = nodes[id]
    const oldElevation =
      previous?.type === 'zone'
        ? (storedRoomFloorElevation(nodes, id) ?? getRoomBaseElevation(nodes, id))
        : elevation
    const before = previous?.type === 'zone' ? checkRoomFloor(nodes, id, oldElevation) : undefined
    return check.conflicts.filter(
      (c) =>
        c.severity === 'error' &&
        c.code !== 'floor-opening-fit' &&
        !before?.conflicts.some(
          (old) =>
            old.code === c.code &&
            JSON.stringify(old.nodeIds) === JSON.stringify(c.nodeIds) &&
            (c.excess ?? Infinity) <= (old.excess ?? 0) + 1e-6,
        ),
    )
  })
  for (const node of Object.values(drafted)) {
    if (!hasNativeTrait(node, 'wallCut')) continue
    const wall = drafted[node.parentId!]
    if (
      !hasNativeTrait(wall, 'joins') ||
      !levels.has(wall.parentId!) ||
      (baseOnly &&
        !verticalBases.some(({ plate }) => footprintSupportsNode(plate, wall, drafted))) ||
      (zoneOnly && !affectedWalls.has(wall.id))
    )
      continue
    const excess = (graph: Readonly<Record<string, AnyNode>>, opening: typeof node) => {
      const host = graph[opening.parentId!]
      if (!hasNativeTrait(host, 'joins')) return -Infinity
      return (
        getOpeningFloorTarget(host, opening, graph) +
        opening.position[1] +
        opening.height / 2 -
        getWallTopOver(
          host,
          host.parentId!,
          graph,
          wallSupportForNodes(host, graph).elevation,
          opening.position[0] - opening.width / 2,
          opening.position[0] + opening.width / 2,
        )
      )
    }
    const after = excess(drafted, node)
    const previous = nodes[node.id] ?? copiedOpening(nodes, drafted, node)
    const before = hasNativeTrait(previous, 'wallCut') ? excess(nodes, previous) : -Infinity
    if (
      after > 1e-6 &&
      after > before + 1e-6 &&
      !conflicts.some((c) => c.code === 'floor-opening-fit' && c.nodeIds.includes(node.id))
    )
      conflicts.push({
        code: 'floor-opening-fit',
        severity: 'error',
        nodeIds: [node.id],
        excess: after,
        message: `The ${node.type} does not fit: it exceeds its wall top by ${roundFloorElevation(after)} m.`,
      })
  }
  for (const node of Object.values(drafted)) {
    if (
      !hasNativeTrait(node, 'joins') ||
      node.height === undefined ||
      !levels.has(node.parentId!) ||
      !loweringPlates.some(({ plate }) => footprintSupportsNode(plate, node, drafted))
    )
      continue
    const excess = (graph: Readonly<Record<string, AnyNode>>, wall: typeof node) => {
      const base = wallSupportForNodes(wall, graph).elevation
      return (
        getWallTopRange(wall, wall.parentId!, graph, base).high -
        (getWallCoveringSlabUnderside(wall, wall.parentId!, graph) ?? Infinity)
      )
    }
    const after = excess(drafted, node)
    const previous = nodes[node.id]
    const before = hasNativeTrait(previous, 'joins') ? excess(nodes, previous) : -Infinity
    if (after > 1e-6 && after > before + 1e-6)
      conflicts.push({
        code: 'floor-wall-fit',
        severity: 'error',
        nodeIds: [node.id],
        excess: after,
        message: `The wall top exceeds the floor above by ${roundFloorElevation(after)} m.`,
      })
  }
  return conflicts
}
