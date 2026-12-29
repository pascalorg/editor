import { deckBoardSettings } from '../lib/deck-boards'
import { resolveLinkedLevelPrototype } from '../lib/level-instance'
import { area } from '../lib/polygon-boolean'
import { porchFramingSettings } from '../lib/porch-framing'
import { porchPartOf } from '../lib/porch-framing-sync'
import { roomFloorChoices } from '../lib/room-floor-choices'
import { declaredClass } from '../registry/registry'
import { roofFaceOf } from '../registry/roofs'
import { roomBoundaryMode } from '../registry/room-boundaries'
import type {
  AnyNode,
  AnyNodeId,
  ItemNode,
  LevelNode,
  UnitNode,
  WallNode,
  ZoneNode,
} from '../schema'
import {
  hasNativeTrait,
  isNativeBeam,
  isNativeColumn,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeWall,
} from '../schema/element-base-kinds'
import { ceilingRoomTop, DEFAULT_LEVEL_HEIGHT } from '../services/level-height'
import { getWallTop } from '../services/storey'
import { computeWallSlabSupport } from '../systems/slab/slab-support'
import { resolveWallFaceChain } from '../systems/wall/wall-finish'
import { resolveWallEffectiveHeight } from '../systems/wall/wall-top'
import { type LevelTargetInput, targetLevel } from './level-target'
import { ownContentOf } from './linked-level-guard'
import {
  contentCounts,
  levelIdOf,
  levelRole,
  levelsOf,
  nodesOnLevel,
  queryNodes,
} from './scene-queries'
import type { AgentOperation, SceneNodes } from './types'
import { wallTypeChoices } from './wall-type'

const round2 = (value: number) => Math.round(value * 100) / 100

function ofType<T extends AnyNode['type']>(content: readonly AnyNode[], type: T) {
  return content.filter((node): node is Extract<AnyNode, { type: T }> => node.type === type)
}

/**
 * The height a wall stands at, as rendered: its own, or its storey's plane (clamped under a
 * covering slab) above the slab it stands on. Pure over the scene, unlike the viewer's grid.
 */
export function wallResolvedHeight(nodes: SceneNodes, wall: WallNode): number {
  const levelId = levelIdOf(nodes, wall.id)
  if (!levelId) return resolveWallEffectiveHeight(wall, DEFAULT_LEVEL_HEIGHT, 0)
  const onLevel = nodesOnLevel(nodes, levelId)
  const support = computeWallSlabSupport(
    wall,
    onLevel.filter((node) => isNativeSlab(node)),
    onLevel.filter((node) => isNativeWall(node)),
    wall.supportSlabId,
    undefined,
    0,
    nodes as Record<AnyNodeId, AnyNode>,
  )
  return (
    getWallTop(wall, levelId, nodes as Record<AnyNodeId, AnyNode>, support.elevation, 0) -
    support.elevation
  )
}

/** What stands round a room: the walls, and every other kind whose body closes one. */
const bodiesOf = (nodes: SceneNodes, content: readonly AnyNode[]) =>
  content
    .filter((node) => roomBoundaryMode(node) === 'body')
    .map((node) =>
      isNativeWall(node)
        ? wallSummary(nodes, node)
        : {
            ...bodySummary(nodes, node as AnyNode as WallNode),
            kind: node.type,
            class: declaredClass(node),
          },
    )

const bodySummary = (nodes: SceneNodes, wall: WallNode) => ({
  id: wall.id,
  name: wall.name,
  start: wall.start,
  end: wall.end,
  length: round2(Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])),
  height: wall.height,
  thickness: wall.thickness,
  openings: (wall.children ?? []).flatMap((id) => {
    const child = nodes[id]
    if (!hasNativeTrait(child, 'wallCut')) return []
    const { type, position, width, height } = child
    return [{ id, type, position, width, height }]
  }),
})

export function wallSummary(nodes: SceneNodes, wall: WallNode) {
  const type = wall.assembly?.presetId
    ? wallTypeChoices(nodes).find((entry) => entry.id === wall.assembly?.presetId)
    : undefined
  return {
    ...bodySummary(nodes, wall),
    resolvedHeight: wallResolvedHeight(nodes, wall),
    heightIsExplicit: wall.height !== undefined,
    wallType: wall.wallType ?? 'standard',
    type: type ? { id: type.id, label: type.label } : null,
    wallFaceChains: {
      a: resolveWallFaceChain(wall, 'a'),
      b: resolveWallFaceChain(wall, 'b'),
    },
  }
}

function zoneSize(zone: ZoneNode) {
  const xs = zone.polygon.map((point) => point[0])
  const zs = zone.polygon.map((point) => point[1])
  return {
    areaSqMeters: round2(area([{ outer: zone.polygon, holes: zone.holes ?? [] }])),
    bounds: {
      width: round2(Math.max(...xs) - Math.min(...xs)),
      depth: round2(Math.max(...zs) - Math.min(...zs)),
    },
  }
}

/** The unit a zone belongs to; none is common area. */
const unitOf = (nodes: SceneNodes, zoneId: ZoneNode['id']) => {
  const unit = queryNodes<UnitNode>(nodes, { type: 'unit' }).find((node) =>
    node.members.includes(zoneId),
  )
  return { unitId: unit?.id ?? null, unit: unit?.name ?? null }
}

function zoneFraming(nodes: SceneNodes, zone: ZoneNode) {
  const parts = queryNodes(nodes, { type: ['column', 'beam'], parentId: zone.parentId }).filter(
    (node) => porchPartOf(node)?.porchOf === zone.id,
  )
  if (!zone.roomType && !zone.porchFraming && parts.length === 0) return null
  return {
    ...porchFramingSettings(zone),
    auto: zone.porchFraming?.auto ?? (zone.roomType === 'porch' && zone.hasCeiling !== false),
    postCount: parts.filter((node) => isNativeColumn(node)).length,
    beamCount: parts.filter((node) => isNativeBeam(node)).length,
  }
}

const zoneSummary = (nodes: SceneNodes, zone: ZoneNode) => ({
  id: zone.id,
  name: zone.name,
  color: zone.color,
  polygon: zone.polygon,
  holes: zone.holes ?? [],
  roomType: zone.roomType ?? 'room',
  floor: { drop: zone.floor?.drop ?? 0 },
  porchFraming: zoneFraming(nodes, zone),
  ...(zone.roomType === 'deck' || zone.decking ? { decking: deckBoardSettings(zone) } : {}),
  wallMaterial: zone.wallMaterial ?? null,
  wallOverrides: zone.wallOverrides ?? [],
  ...unitOf(nodes, zone.id),
  ...zoneSize(zone),
  floor_choices: roomFloorChoices(nodes, zone.id),
})

const itemSummary = (item: ItemNode) => ({
  id: item.id,
  name: item.name ?? item.asset.name,
  parentId: item.parentId,
  position: item.position,
  assetId: item.asset.id,
  category: item.asset.category,
})

// Listed on their own, or inside what holds them (openings in walls, flights in stairs).
const SUMMARISED = new Set<AnyNode['type']>([
  'door',
  'window',
  'zone',
  'slab',
  'ceiling',
  'item',
  'floor-opening',
  'stair',
  'stair-segment',
  'roof',
  'roof-segment',
])

/** Everything on a level, compactly: what to act on, with ids. Polygons stay in get_zones. */
function levelSummary(nodes: SceneNodes, level: LevelNode) {
  const resolvedLink = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
  const contentLevelId = resolvedLink ? resolvedLink.prototype.id : level.id
  const content = nodesOnLevel(nodes, contentLevelId)
  const { role, metadataRole, referenceLevelId } = levelRole(nodes, level)
  let linkedInstanceCount = 0
  for (const candidate of levelsOf(nodes)) {
    if (!candidate.instanceOf) continue
    const resolved = resolveLinkedLevelPrototype(nodes, candidate)
    if ((resolved?.prototype.id ?? candidate.instanceOf.prototypeLevelId) === level.id) {
      linkedInstanceCount += 1
    }
  }
  const hidden = resolvedLink ? ownContentOf(nodes, level).length : 0
  const linkedNote = level.instanceOf
    ? resolvedLink
      ? `Linked instance of prototype ${resolvedLink.prototype.id} (rotationDeg=${resolvedLink.rotationDeg}, mirrorAxis=${resolvedLink.mirrorAxis}). Structural counts reflect the prototype; call detach_level_instance({ levelId: '${level.id}' }) to customize this floor independently.${hidden ? ` It hides ${hidden} node${hidden === 1 ? '' : 's'} of its own (verify_scene names them).` : ''}`
      : `Linked instance referencing ${level.instanceOf.prototypeLevelId} (prototype could not be resolved in this building).`
    : undefined
  return {
    levelId: level.id,
    levelName: level.name,
    floorIndex: level.level,
    role,
    metadataRole,
    isOccupiedStory: role === 'occupied',
    isSupportLevel: role !== 'occupied',
    referenceLevelId,
    ...(level.instanceOf ? { instanceOf: level.instanceOf } : {}),
    ...(resolvedLink ? { prototypeLevelId: resolvedLink.prototype.id } : {}),
    ...(linkedInstanceCount > 0 ? { linkedInstanceCount } : {}),
    ...(linkedNote ? { linkedNote } : {}),
    counts: contentCounts(content),
    walls: bodiesOf(nodes, content),
    zones: ofType(content, 'zone').map((zone) => ({
      id: zone.id,
      name: zone.name,
      holes: zone.holes ?? [],
      ...zoneSize(zone),
      floor_choices: roomFloorChoices(nodes, zone.id),
    })),
    slabs: content
      .filter((node) => isNativeSlab(node))
      .map((slab) => ({
        id: slab.id,
        elevation: slab.elevation,
        holeCount: slab.holes?.length ?? 0,
      })),
    ceilings: ofType(content, 'ceiling').map((ceiling) => ({
      id: ceiling.id,
      height: ceilingRoomTop(ceiling, nodes) ?? ceiling.height,
      itemCount: ceiling.children.filter((id) => nodes[id]?.type === 'item').length,
    })),
    items: ofType(content, 'item').map(itemSummary),
    openings: ofType(content, 'floor-opening').map((opening) => ({
      id: opening.id,
      polygon: opening.polygon,
      hostZoneId: opening.hostZoneId ?? null,
      source: opening.source,
      drawnOn: opening.drawnOn,
      cutsPrimary: opening.cutsPrimary,
      cutsAdjacent: opening.cutsAdjacent,
    })),
    stairs: ofType(content, 'stair').map((stair) => ({
      id: stair.id,
      name: stair.name,
      position: stair.position,
    })),
    roofs: ofType(content, 'roof').map((roof) => ({
      id: roof.id,
      name: roof.name,
      segmentCount: roof.children.filter((id) => isNativeRoofSegment(nodes[id])).length,
      // Faces of other kinds (a plugin's roof planes) are listed in `other`.
      faceCount: roof.children.filter((id) => roofFaceOf(nodes[id])).length,
    })),
    other: content
      .filter((node) => !SUMMARISED.has(node.type) && roomBoundaryMode(node) !== 'body')
      .map((node) => ({
        id: node.id,
        type: node.type,
        class: declaredClass(node),
        name: node.name,
      })),
  }
}

/** `get_level_summary`. */
export const getLevelSummary: AgentOperation<LevelTargetInput> = (nodes, input, context) => ({
  result: levelSummary(nodes, targetLevel(nodes, input, context)),
})

/** `get_walls`. */
export const getWalls: AgentOperation<LevelTargetInput> = (nodes, input, context) => {
  const level = targetLevel(nodes, input, context)
  const resolvedLink = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
  const contentLevelId = resolvedLink ? resolvedLink.prototype.id : level.id
  return {
    result: {
      levelId: level.id,
      ...(resolvedLink ? { prototypeLevelId: resolvedLink.prototype.id } : {}),
      walls: bodiesOf(nodes, nodesOnLevel(nodes, contentLevelId)),
      wallTypes: wallTypeChoices(nodes).map(({ id, label }) => ({ id, label })),
    },
  }
}

/** `get_zones`. */
export const getZones: AgentOperation<LevelTargetInput> = (nodes, input, context) => {
  const level = targetLevel(nodes, input, context)
  const resolvedLink = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
  const contentLevelId = resolvedLink ? resolvedLink.prototype.id : level.id
  const zones = ofType(nodesOnLevel(nodes, contentLevelId), 'zone')
  return {
    result: {
      levelId: level.id,
      ...(resolvedLink ? { prototypeLevelId: resolvedLink.prototype.id } : {}),
      zones: zones.map((zone) => zoneSummary(nodes, zone)),
    },
  }
}
