import { referencesForKind } from '../contracts/reference-inventory'
import {
  blockBounds,
  blockFootprintPosition,
  blockRestsOnFloor,
  cabinetFloorPlacedFootprints,
  cabinetModuleTotalHeight,
  hasCabinetParentId,
  prepareCabinetSubtreeClone,
  sanitizeShelfDimensions,
  yaw,
} from '../hooks/spatial-grid/built-in-floor-placed'
import { defaultTreeSpread } from '../lib/tree-form'
import { blockSurfaceHost } from '../node-behaviors/block-surfaces'
import { buildingSurfaceHost } from '../node-behaviors/building-surfaces'
import { cabinetModuleSurfaceHost } from '../node-behaviors/cabinet-module-surfaces'
import { cabinetSurfaceHost } from '../node-behaviors/cabinet-surfaces'
import { ceilingSurfaceHost } from '../node-behaviors/ceiling-surfaces'
import { columnSurfaceHost } from '../node-behaviors/column-surfaces'
import { dormerSurfaceHost } from '../node-behaviors/dormer-surfaces'
import {
  ceilingEncloses,
  doorEncloses,
  roofEncloses,
  slabEncloses,
  wallEncloses,
  windowEncloses,
  zoneEncloses,
} from '../node-behaviors/enclosure'
import { fenceSurfaceHost } from '../node-behaviors/fence-surfaces'
import { gutterSurfaceHost } from '../node-behaviors/gutter-surfaces'
import { itemSurfaceHost } from '../node-behaviors/item-surfaces'
import { levelSurfaceHost } from '../node-behaviors/level-surfaces'
import { proceduralItemSurfaceHost } from '../node-behaviors/procedural-item-surfaces'
import { roofSegmentSurfaceHost } from '../node-behaviors/roof-segment-surfaces'
import { roofSurfaceHost } from '../node-behaviors/roof-surfaces'
import { shelfSurfaceHost } from '../node-behaviors/shelf-surfaces'
import { siteSurfaceHost } from '../node-behaviors/site-surfaces'
import { slabSurfaceHost } from '../node-behaviors/slab-surfaces'
import { wallSurfaceHost } from '../node-behaviors/wall-surfaces'
import { beamSlots } from '../node-slots/beam'
import { blockSlots } from '../node-slots/block'
import { cabinetSlots } from '../node-slots/cabinet'
import { ceilingSlots } from '../node-slots/ceiling'
import { columnSlots } from '../node-slots/column'
import { doorSlots } from '../node-slots/door'
import { ductBodySlots } from '../node-slots/duct'
import { elevatorSlots } from '../node-slots/elevator'
import { fenceSlots } from '../node-slots/fence'
import { leanToSlots } from '../node-slots/lean-to-extension'
import { proceduralItemSlots } from '../node-slots/procedural-item'
import { roofSegmentSlots } from '../node-slots/roof'
import {
  boxVentSlots,
  cupolaSlots,
  downspoutSlots,
  gutterSlots,
  nativeAccessorySlots,
} from '../node-slots/roof-accessories'
import { shelfSlots } from '../node-slots/shelf'
import { slabSlots } from '../node-slots/slab'
import { stairSegmentSlots, stairSlots } from '../node-slots/stair'
import { wallSlots } from '../node-slots/wall'
import { windowSlots } from '../node-slots/window'
import { proceduralFootprint } from '../procedural-items/footprint'
import type { ProceduralItemNode } from '../procedural-items/node'
import { frame } from '../procedural-items/spatial'
import type {
  AnyNode,
  BeamNode,
  BlockNode,
  CabinetModuleNode,
  CabinetNode,
  CeilingNode,
  ColumnNode,
  DoorNode,
  DuctTerminalNode,
  ElevatorNode,
  FenceNode,
  HedgeNode,
  HvacEquipmentNode,
  ItemNode,
  LawnNode,
  PlantingNode,
  RockNode,
  RoofSegmentNode,
  ShelfNode,
  SlabNode,
  StairNode,
  TreeNode,
  WallNode,
} from '../schema'
import { nativeRecord } from '../schema/element-base-kinds'
import { isGeneralElement } from '../schema/element-class-names'
import { bimClassOf } from '../schema/element-classes'
import { getScaledDimensions } from '../schema/nodes/item'
import { ANY_NODE_KINDS } from '../schema/types'
import { columnFootprintHalf } from '../services/column-profile'
import { resolveElevatorLevels } from '../systems/elevator/elevator-service'
import { getStairFloorPlacedFootprints } from '../systems/stair/stair-floor-footprints'
import type { Capabilities } from './types'

const wallOutline = ['parentId', 'start', 'end', 'curveOffset', 'thickness', 'justification']
const floorOutline = ['parentId', 'polygon', 'elevation']
function extent(
  points: readonly (readonly number[])[],
  base: number,
  height: number,
  pad = 0,
): import('../services/scene-bounds').SceneViewBox {
  const xs = points.map((p) => p[0]!),
    zs = points.map((p) => p[1]!)
  return {
    min: [Math.min(...xs) - pad, base, Math.min(...zs) - pad],
    max: [Math.max(...xs) + pad, base + height, Math.max(...zs) + pad],
  }
}

export function isManagedColumn(node: ColumnNode) {
  return node.metadata?.managedByLeanTo !== undefined && node.metadata?.leanToRole === 'post'
}

const structure = { structure: true }
const finish = { ...structure, materials: ['material'] }

/** Pure contributions shared by the render definitions and every headless reader.
 * Construction selection precedes kind lookup: an open-class wall has no wall recipe. */
const contributions: Record<string, Capabilities> = {
  element: { levelCopy: structure },
  'element-type': { levelCopy: structure },
  'fence-gate': { bimClass: 'railing', levelCopy: structure },
  'fence-opening': { bimClass: 'railing', levelCopy: structure },
  'imported-mesh': { levelCopy: structure, furnishes: () => ({}) },
  beam: { levelCopy: structure, slots: (node) => beamSlots(node as BeamNode) },
  'structural-grid': { levelCopy: structure },
  'roof-vent': {
    levelCopy: structure,
    slots: (node) => nativeAccessorySlots(node) ?? boxVentSlots(),
  },
  chimney: { levelCopy: structure },
  'solar-panel': { levelCopy: structure },
  skylight: { levelCopy: structure },
  dormer: {
    surfaceHost: dormerSurfaceHost,
    duplicable: { subtree: true },
    levelCopy: structure,
  },
  block: {
    surfaceHost: blockSurfaceHost,
    duplicable: { subtree: true },
    levelCopy: structure,
    slots: (node) => blockSlots(node as BlockNode),
    floorPlaced: {
      footprint: (node) => {
        const block = node as BlockNode
        const { size, center } = blockBounds(block)
        return {
          dimensions: size,
          position: blockFootprintPosition(block, center),
          rotation: yaw(block.rotation),
        }
      },
      collides: (node) => blockRestsOnFloor(node as BlockNode),
    },
  },
  building: {
    moveWith: 'update_node on the building',
    surfaceHost: buildingSurfaceHost,
    duplicable: false,
  },
  cabinet: {
    furnishes: true,
    bimClass: 'furnishing-element',
    surfaceHost: cabinetSurfaceHost,
    duplicable: { subtree: true, prepareSubtreeClone: prepareCabinetSubtreeClone },
    slots: cabinetSlots,
    floorPlaced: {
      applies: (node) => !hasCabinetParentId(node as CabinetNode),
      footprints: (node, ctx) => cabinetFloorPlacedFootprints(node as CabinetNode, ctx?.nodes),
      collides: true,
    },
  },
  'cabinet-module': {
    furnishes: true,
    bimClass: 'furnishing-element',
    surfaceHost: cabinetModuleSurfaceHost,
    duplicable: { subtree: true, prepareSubtreeClone: prepareCabinetSubtreeClone },
    slots: cabinetSlots,
    floorPlaced: {
      applies: (node) => !hasCabinetParentId(node as CabinetModuleNode),
      footprint: (node) => {
        const module = node as CabinetModuleNode
        return {
          dimensions: [module.width, cabinetModuleTotalHeight(module), module.depth],
          rotation: yaw(module.rotation),
        }
      },
      collides: true,
    },
  },
  ceiling: {
    encloses: ceilingEncloses,
    surfaceHost: ceilingSurfaceHost,
    levelCopy: finish,
    grid: {
      changes: { placement: ['parentId', 'height', 'polygon', 'holes'] },
      follows: ['covering', 'level'],
    },
    slots: (node) => ceilingSlots(node as CeilingNode),
  },
  column: {
    cullableDetail: true,
    surfaceHost: columnSurfaceHost,
    levelCopy: finish,
    sceneBounds(raw, y) {
      const n = raw as ColumnNode
      return extent(
        [[n.position[0], n.position[2]]],
        y,
        n.height,
        n.crossSection === 'round' ? n.radius : Math.max(n.width, n.depth) / 2,
      )
    },
    slots: (node) => columnSlots(node as ColumnNode),
    floorPlaced: {
      footprint: (node) => {
        const column = node as ColumnNode
        const { halfX, halfZ } = columnFootprintHalf(column)
        // Column stores Y rotation as a scalar; the slab-overlap query expects the full Euler tuple.
        return { dimensions: [halfX * 2, column.height, halfZ * 2], rotation: yaw(column.rotation) }
      },
      collides: true,
    },
    duplicable: { subtree: true, allow: ({ node }) => !isManagedColumn(node as ColumnNode) },
  },
  'construction-dimension': {
    place: {
      points: ['anchors[]', 'anchors[].fallback', 'baseline.origin'],
      vectors: ['baseline.direction'],
    },
  },
  cupola: { levelCopy: structure, slots: cupolaSlots },
  door: {
    encloses: doorEncloses,
    cullableDetail: true,
    hostRefFields: ['wallId', 'roofSegmentId', 'roofFace'],
    levelCopy: finish,
    slots: (node) => doorSlots(node as DoorNode),
  },
  downspout: { levelCopy: structure, slots: downspoutSlots },
  'duct-fitting': {
    slots: ductBodySlots,
  },
  'duct-segment': {
    slots: ductBodySlots,
  },
  'duct-terminal': {
    floorPlaced: {
      footprint: (node) => {
        const terminal = node as DuctTerminalNode
        return { dimensions: [terminal.width, 0, terminal.depth], rotation: yaw(terminal.rotation) }
      },
      applies: (node) => (node as DuctTerminalNode).mount === 'floor',
    },
  },
  elevator: {
    levelCopy: structure,
    slots: (node) => elevatorSlots(node as ElevatorNode),
    transversal(raw, nodes) {
      const elevator = raw as ElevatorNode
      const shaft = resolveElevatorLevels(elevator, nodes as Record<string, AnyNode>)
      return {
        bottomY: elevator.position[1] + shaft.shaftBaseY,
        topY: elevator.position[1] + shaft.shaftTopY,
        exploded: 'whole',
        sliceable: true,
      }
    },
  },
  facade: {
    duplicable: false,
  },
  fence: {
    bimClass: 'railing',
    surfaceHost: fenceSurfaceHost,
    duplicable: { subtree: 'with-children' },
    hostRefFields: ['supportSurfaceNodeId'],
    levelCopy: finish,
    grid: { follows: ['level'] },
    sceneBounds(raw, y) {
      const n = raw as FenceNode
      return extent([n.start, n.end, ...(n.path ?? [])], y, n.height, n.thickness / 2)
    },
    slots: (node) => fenceSlots(node as FenceNode),
  },
  'floor-opening': { levelCopy: structure, duplicable: false },
  guide: { levelCopy: false, duplicable: false, roomProbes: 'ignore' },
  gutter: {
    surfaceHost: gutterSurfaceHost,
    levelCopy: structure,
    slots: gutterSlots,
  },
  hedge: {
    duplicable: false,
    roomProbes: 'ignore',
    sceneBounds(raw, y) {
      const n = raw as HedgeNode
      return extent(n.path, y, n.height, n.width / 2)
    },
  },
  'hvac-equipment': {
    floorPlaced: {
      footprint: (node) => {
        const unit = node as HvacEquipmentNode
        return { dimensions: [unit.width, unit.height, unit.depth], rotation: yaw(unit.rotation) }
      },
    },
  },
  item: {
    furnishes: () => ({}),
    bimClass: 'furnishing-element',
    surfaceHost: itemSurfaceHost,
    duplicable: { subtree: 'with-children' },
    hostRefFields: ['wallId', 'wallT', 'roofSegmentId', 'roofFace', 'blockFaceId'],
    grid: { changes: { placement: ['parentId', 'position', 'rotation', 'scale', 'side'] } },
    floorPlaced: {
      footprint: (node) => {
        const item = node as ItemNode
        return { dimensions: getScaledDimensions(item), rotation: item.rotation }
      },
      applies: (node) => !(node as ItemNode).asset.attachTo && !(node as ItemNode).transversal,
      collides: true,
    },
    transversal(raw) {
      const item = raw as ItemNode
      if (!item.transversal) return null
      const height = (item.asset?.dimensions?.[1] ?? 0) * (item.scale?.[1] ?? 1)
      return {
        bottomY: item.position[1],
        topY: item.position[1] + height,
        exploded: 'hidden',
        sliceable: !(
          item.asset?.interactive ||
          item.children?.length ||
          item.source?.manifest.animations.length
        ),
        unclippedRole: item.transversal,
      }
    },
    exteriorGlazing(raw) {
      const item = raw as ItemNode
      const flag = (item.metadata as { exteriorGlazing?: unknown } | undefined)?.exteriorGlazing
      if (flag != null && flag !== true) return null
      return item.transversal === 'envelope' ? 'envelope' : null
    },
  },
  lawn: {
    duplicable: false,
    roomProbes: 'ignore',
    sceneBounds: (raw, y) => extent((raw as LawnNode).outline, y, 0.3),
  },
  'lean-to-extension': {
    surfaceHost: {
      features: () => ['canopy'],
      evaluate: () => frame([0, 0, 0], [0, 0, 0]),
    },
    levelCopy: structure,
    slots: leanToSlots,
  },
  level: {
    surfaceHost: levelSurfaceHost,
    levelCopy: structure,
    duplicable: false,
    duplicateWith: 'duplicate_level',
    moveWith: 'add_level or duplicate_level',
  },
  measurement: {
    place: {
      points: ['points', 'base'].flatMap((field) => [
        `measurement.${field}[]`,
        // One on a feature is where it was last seen.
        `measurement.${field}[].fallback`,
      ]),
      vectors: ['measurement.extrusion'],
    },
  },
  planting: {
    duplicable: false,
    roomProbes: 'ignore',
    sceneBounds(raw, y) {
      const n = raw as PlantingNode
      const tallest = Math.max(...n.plants.map((plant) => plant.height))
      return n.outline
        ? extent(n.outline, y, tallest)
        : extent([n.center], y, tallest, Math.sqrt(n.area ?? 4) / 2)
    },
  },
  'procedural-item': {
    furnishes: () => ({}),
    bimClass: 'furnishing-element',
    surfaceHost: proceduralItemSurfaceHost,
    duplicable: { subtree: 'with-children' },
    hostRefFields: ['wallId', 'side', 'supportSlabId'],
    slots: (node) => proceduralItemSlots(node as ProceduralItemNode),
    floorPlaced: {
      footprint: (node) => proceduralFootprint(node as unknown as ProceduralItemNode),
      applies: (node) => !(node as unknown as ProceduralItemNode).recipe.mounting,
      collides: true,
    },
  },
  rock: {
    duplicable: false,
    roomProbes: 'exterior-build',
    sceneBounds: (raw, y) => extent((raw as RockNode).polygon, y, (raw as RockNode).height),
  },
  roof: {
    encloses: roofEncloses,
    surfaceHost: roofSurfaceHost,
    levelCopy: {
      ...structure,
      materials: ['material', 'topMaterial', 'edgeMaterial', 'wallMaterial'],
    },
    duplicateWith: 'create_roof',
    moveWith: 'create_roof',
  },
  'roof-segment': {
    surfaceHost: roofSegmentSurfaceHost,
    levelCopy: finish,
    slots: (node) => roofSegmentSlots(node as RoofSegmentNode),
    duplicateWith: 'create_roof',
    moveWith: 'create_roof',
  },
  scan: { levelCopy: false, duplicable: false, roomProbes: 'ignore' },
  separator: {
    levelCopy: structure,
    boundsRooms: 'line',
    grid: { changes: { room: ['parentId', 'start', 'end'] } },
    duplicable: false,
  },
  shelf: {
    furnishes: true,
    bimClass: 'furnishing-element',
    surfaceHost: shelfSurfaceHost,
    duplicable: { subtree: 'with-children' },
    levelCopy: { materials: ['material'] },
    slots: (node) => shelfSlots(node as ShelfNode),
    floorPlaced: {
      footprint: (node) => {
        const shelf = sanitizeShelfDimensions(node as ShelfNode)
        return { dimensions: [shelf.width, shelf.height, shelf.depth], rotation: shelf.rotation }
      },
      collides: true,
    },
  },
  site: {
    surfaceHost: siteSurfaceHost,
    duplicable: false,
    roomProbes: 'ignore',
  },
  slab: {
    encloses: slabEncloses,
    surfaceHost: slabSurfaceHost,
    levelCopy: finish,
    grid: { changes: { outline: floorOutline, placement: [...floorOutline, 'holes'] } },
    sceneBounds(raw, y) {
      const n = raw as SlabNode
      return extent(n.polygon, y + (n.elevation ?? 0), 0.3)
    },
    slots: slabSlots,
  },
  spawn: {
    levelCopy: false,
    floorPlaced: {
      footprint: () => ({ dimensions: [0.6, 1.8, 0.6], rotation: [0, 0, 0] }),
    },
    duplicable: false,
  },
  stair: {
    duplicable: { subtree: true },
    hostRefFields: ['destinationSurfaceId'],
    moveWith: 'create_stair',
    levelCopy: {
      ...structure,
      materials: ['material', 'railingMaterial', 'treadMaterial', 'sideMaterial'],
    },
    grid: { follows: ['floor', 'level'] },
    sceneBounds(raw, y) {
      const n = raw as StairNode,
        rise = n.totalRise ?? 1
      return extent(
        [[n.position[0], n.position[2]]],
        y,
        Math.max(rise, 0.3),
        Math.max(n.width ?? 1, (rise / 0.17) * 0.28),
      )
    },
    slots: (node) => stairSlots(node as StairNode),
    floorPlaced: {
      footprints: (node, ctx) =>
        ctx ? getStairFloorPlacedFootprints(node as StairNode, ctx.nodes) : [],
    },
  },
  'stair-segment': { levelCopy: finish, slots: stairSegmentSlots, duplicable: false },
  tree: {
    duplicable: false,
    roomProbes: 'ignore',
    sceneBounds(raw, y) {
      const n = raw as TreeNode
      const spread = n.spreadM ?? defaultTreeSpread(n.form, n.heightM)
      return extent([[n.position[0], n.position[2]]], y, n.heightM, spread / 2)
    },
  },
  unit: {
    duplicable: false,
  },
  wall: {
    encloses: wallEncloses,
    cullableDetail: true,
    surfaceHost: wallSurfaceHost,
    levelCopy: { ...structure, materials: ['material', 'interiorMaterial', 'exteriorMaterial'] },
    boundsRooms: 'body',
    grid: {
      changes: {
        outline: wallOutline,
        placement: [
          ...wallOutline,
          'height',
          'top',
          'endHeightOffset',
          'topProfile',
          'supportSlabId',
          'supportOffset',
        ],
      },
      follows: ['floor', 'covering', 'level'],
    },
    slots: (node) => wallSlots(node as WallNode),
    exteriorGlazing(raw) {
      if (!nativeRecord(raw)) return null
      const wall = raw as WallNode
      const glass = (ref?: string) => /^library:preset-glass(?:-tinted|-frosted)?$/.test(ref ?? '')
      return wall.visible !== false &&
        (!wall.wallType || wall.wallType === 'standard') &&
        (wall.frontSide === 'exterior' || wall.backSide === 'exterior') &&
        glass(wall.slots?.a) &&
        glass(wall.slots?.b)
        ? 'facade'
        : null
    },
  },
  window: {
    encloses: windowEncloses,
    cullableDetail: true,
    hostRefFields: ['wallId', 'roofSegmentId', 'roofFace', 'dormerId', 'dormerFace'],
    levelCopy: finish,
    slots: windowSlots,
  },
  zone: {
    encloses: zoneEncloses,
    surfaceHost: { topFields: ['top'] },
    levelCopy: structure,
    duplicateWith: 'duplicate_zone',
    moveWith: 'move_zone or rotate_zone',
    grid: {
      changes: {
        room: ['parentId', 'polygon', 'holes', 'boundarySeparatorIds', 'spaceRole', 'hasFloor'],
      },
    },
  },
}

export const coreDefinitions: Readonly<Record<string, Capabilities>> = Object.fromEntries(
  [...new Set([...ANY_NODE_KINDS, ...Object.keys(contributions)])].map((kind) => [
    kind,
    {
      bimClass: bimClassOf,
      ...contributions[kind],
      refs: referencesForKind(kind),
    },
  ]),
)
const empty: Capabilities = {}
export function coreDefinition(node: { type: string }): Capabilities {
  if (isGeneralElement(node)) return coreDefinitions.element!
  return Object.hasOwn(coreDefinitions, node.type) ? coreDefinitions[node.type]! : empty
}
