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
import type {
  BlockNode,
  CabinetModuleNode,
  CabinetNode,
  ColumnNode,
  DoorNode,
  DuctTerminalNode,
  ElevatorNode,
  FenceNode,
  HvacEquipmentNode,
  ItemNode,
  RoofSegmentNode,
  ShelfNode,
  SlabNode,
  StairNode,
  WallNode,
} from '../schema'
import { isGeneralElement } from '../schema/element-class-names'
import { getScaledDimensions } from '../schema/nodes/item'
import { ANY_NODE_KINDS } from '../schema/types'
import { columnFootprintHalf } from '../services/column-profile'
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
  'fence-gate': { levelCopy: structure },
  'fence-opening': { levelCopy: structure },
  'imported-mesh': { levelCopy: structure },
  beam: { levelCopy: structure },
  'structural-grid': { levelCopy: structure },
  'roof-vent': {
    levelCopy: structure,
    slots: (node) => nativeAccessorySlots(node) ?? boxVentSlots(),
  },
  chimney: { levelCopy: structure },
  'solar-panel': { levelCopy: structure },
  skylight: { levelCopy: structure },
  dormer: { duplicable: { subtree: true }, levelCopy: structure },
  block: {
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
    duplicable: false,
  },
  cabinet: {
    duplicable: { subtree: true, prepareSubtreeClone: prepareCabinetSubtreeClone },
    slots: cabinetSlots,
    floorPlaced: {
      applies: (node) => !hasCabinetParentId(node as CabinetNode),
      footprints: (node, ctx) => cabinetFloorPlacedFootprints(node as CabinetNode, ctx?.nodes),
      collides: true,
    },
  },
  'cabinet-module': {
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
    levelCopy: finish,
    grid: {
      changes: { placement: ['parentId', 'height', 'polygon', 'holes'] },
      follows: ['covering', 'level'],
    },
    slots: ceilingSlots,
  },
  column: {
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
  cupola: { levelCopy: structure, slots: cupolaSlots },
  door: {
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
  elevator: { levelCopy: structure, slots: (node) => elevatorSlots(node as ElevatorNode) },
  facade: {
    duplicable: false,
  },
  fence: {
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
  guide: { levelCopy: false, duplicable: false },
  gutter: { levelCopy: structure, slots: gutterSlots },
  hedge: {
    duplicable: false,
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
    duplicable: { subtree: 'with-children' },
    hostRefFields: ['wallId', 'wallT', 'roofSegmentId', 'roofFace', 'blockFaceId'],
    grid: { changes: { placement: ['parentId', 'position', 'rotation', 'scale', 'side'] } },
    floorPlaced: {
      footprint: (node) => {
        const item = node as ItemNode
        return { dimensions: getScaledDimensions(item), rotation: item.rotation }
      },
      applies: (node) => !(node as ItemNode).asset.attachTo,
      collides: true,
    },
  },
  lawn: {
    duplicable: false,
  },
  'lean-to-extension': { levelCopy: structure, slots: leanToSlots },
  level: { levelCopy: structure, duplicable: false, duplicateWith: 'duplicate_level' },
  planting: {
    duplicable: false,
  },
  'procedural-item': {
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
  },
  roof: {
    levelCopy: {
      ...structure,
      materials: ['material', 'topMaterial', 'edgeMaterial', 'wallMaterial'],
    },
    duplicateWith: 'create_roof',
  },
  'roof-segment': {
    levelCopy: finish,
    slots: (node) => roofSegmentSlots(node as RoofSegmentNode),
    duplicateWith: 'create_roof',
  },
  scan: { levelCopy: false, duplicable: false },
  separator: {
    levelCopy: structure,
    boundsRooms: 'line',
    grid: { changes: { room: ['parentId', 'start', 'end'] } },
    duplicable: false,
  },
  shelf: {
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
    duplicable: false,
  },
  slab: {
    levelCopy: finish,
    grid: {
      changes: {
        outline: [...floorOutline, 'slope'],
        placement: [...floorOutline, 'holes', 'slope'],
      },
    },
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
  },
  unit: {
    duplicable: false,
  },
  wall: {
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
  },
  window: {
    hostRefFields: ['wallId', 'roofSegmentId', 'roofFace', 'dormerId', 'dormerFace'],
    levelCopy: finish,
    slots: windowSlots,
  },
  zone: {
    levelCopy: structure,
    duplicateWith: 'duplicate_zone',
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
    { ...contributions[kind], refs: referencesForKind(kind) },
  ]),
)
const empty: Capabilities = {}
export function coreDefinition(node: { type: string }): Capabilities {
  if (isGeneralElement(node)) return coreDefinitions.element!
  return Object.hasOwn(coreDefinitions, node.type) ? coreDefinitions[node.type]! : empty
}
