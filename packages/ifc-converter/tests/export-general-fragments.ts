import {
  BuildingNode,
  cutOpening,
  defineElementType,
  type ElementContracts,
  type ElementShapeSource,
  LevelNode,
  overridePlacement,
  placeElement,
  placeElementSet,
  SceneDocument,
} from '@pascal-app/core'
import arch from '../../nodes/src/element/__fixtures__/arch.json'

export const recipe = (name: string): ElementShapeSource => ({
  kind: 'recipe',
  recipeId: `pascal:${name}`,
  version: 1,
})
export const tag = (id: string, row = '', part = '') => `${id}:${row}:${part}`
export function base() {
  const doc = new SceneDocument()
  const building = BuildingNode.parse({
    id: 'building_fragment',
    position: [10, 2, -4],
    rotation: [0, 0.4, 0],
  })
  const level = LevelNode.parse({
    id: 'level_fragment',
    parentId: building.id,
    level: 0,
    baseElevation: 3,
    height: 8,
  })
  doc.transact({ origin: 'local' }, (tx) => {
    tx.createNode(building)
    tx.createNode(level)
  })
  return { doc, level }
}
export const front: ElementContracts = {
  hostsOpening: [
    {
      surfaceId: 'front',
      frame: { origin: [0, 0, 0.3], uAxis: [1, 0, 0], normal: [0, 0, 1] },
      polygon: [
        [-4, 0],
        [4, 0],
        [4, 6],
        [-4, 6],
      ],
      thickness: 0.3,
      cutMode: 'analytic-2d',
    },
  ],
}
const top: ElementContracts = {
  hostsOpening: [
    {
      surfaceId: 'top',
      frame: { origin: [0, 0.4, 0], uAxis: [1, 0, 0], normal: [0, 1, 0] },
      polygon: [
        [-5, -4],
        [5, -4],
        [5, 4],
        [-5, 4],
      ],
      thickness: 0.4,
      cutMode: 'analytic-2d',
    },
  ],
}
export function rackHall() {
  const { doc, level } = base()
  const rackType = defineElementType(doc, {
    id: 'element-type_rack',
    name: 'Rack',
    bimClass: 'communications-appliance',
    predefinedType: 'COMPUTER',
    shape: recipe('equipment-rack'),
    params: { width: 0.6, depth: 1.2, height: 2.2 },
  }).node
  const assembly = placeElement(doc, {
    id: 'element_row',
    name: 'Rack row',
    bimClass: 'assembly',
    shape: { kind: 'none' },
    containedIn: level.id,
    position: [3, 0, 4],
    rotation: [0, Math.PI / 3, 0],
  }).node
  const racks = placeElementSet(doc, {
    id: 'element_racks',
    typeId: rackType.id,
    containedIn: level.id,
    partOf: { assemblyId: assembly.id, partId: 'racks' },
    generator: {
      kind: 'linear',
      count: 12,
      axis: [1, 0, 0],
      pitch: 1,
      align: 'start',
      namePattern: 'RK-{i}',
    },
    metadata: { globalId: '2O2Fr$t4X7Zf8NOew3FLOH' },
  }).node
  for (const index of [6, 11])
    overridePlacement(
      doc,
      { nodeId: racks.id, placementId: racks.placements!.rows[index]!.placementId },
      { paramOverrides: { height: 2.6 } },
    )
  const trayType = defineElementType(doc, {
    id: 'element-type_tray',
    bimClass: 'cable-carrier-segment',
    predefinedType: 'CABLETRAYSEGMENT',
    shape: recipe('cable-tray'),
  }).node
  const tray = placeElement(doc, {
    id: 'element_tray',
    typeId: trayType.id,
    containedIn: level.id,
    position: [0, 4, 0],
  }).node
  const cooling = placeElement(doc, {
    id: 'element_cooling',
    bimClass: 'unitary-equipment',
    shape: recipe('box'),
    containedIn: level.id,
    position: [-4, 0, 0],
    params: { width: 2, height: 3, depth: 1 },
  }).node
  const slabType = defineElementType(doc, {
    id: 'element-type_floor',
    bimClass: 'slab',
    predefinedType: 'FLOOR',
    shape: recipe('extruded-slab'),
    contracts: top,
  }).node
  const slab = placeElementSet(doc, {
    id: 'element_floor',
    typeId: slabType.id,
    containedIn: level.id,
    generator: { kind: 'explicit' },
    rows: [
      { placementId: 'floor-a', pose: [0, 0, 0, 0, 0, 0] },
      { placementId: 'floor-b', pose: [15, 0, 0, 0, 0, 0] },
    ],
  }).node
  const opening = cutOpening(doc, {
    id: 'element_plenum',
    hostId: slab.id,
    hostPlacementId: 'floor-a',
    surfaceId: 'top',
    shape: { kind: 'none' },
    params: { width: 1, height: 2 },
    position: [0, 0, 0],
  }).node
  return {
    doc,
    level,
    rackType,
    assembly,
    racks: doc.get(racks.id) as typeof racks,
    trayType,
    tray,
    cooling,
    slabType,
    slab,
    opening,
  }
}
export function colosseumBay() {
  const { doc, level } = base()
  const columnType = defineElementType(doc, {
    id: 'element-type_halfcolumn',
    bimClass: 'column',
    predefinedType: 'COLUMN',
    shape: recipe('extruded-profile'),
    params: { profile: 'semicircle', radius: 0.4, height: 5 },
  }).node
  const archType = defineElementType(doc, {
    id: 'element-type_arch',
    bimClass: 'member',
    shape: arch as ElementShapeSource,
  }).node
  const corbelType = defineElementType(doc, {
    id: 'element-type_corbel',
    bimClass: 'discrete-accessory',
    shape: recipe('box'),
    params: { width: 0.5, height: 0.3, depth: 0.8 },
  }).node
  const bayType = defineElementType(doc, {
    id: 'element-type_bay',
    bimClass: 'assembly',
    shape: { kind: 'none' },
    parts: [
      {
        partId: 'halfcolumn',
        bimClass: 'column',
        typeId: columnType.id,
        namePattern: 'HC-{parent}',
        localPosition: [-3, 0, 0],
        localRotation: [0, 0.2, 0],
      },
      {
        partId: 'arch',
        bimClass: 'member',
        typeId: archType.id,
        namePattern: 'Arch-{parent}',
        localPosition: [0, 0, 0],
        localRotation: [0, 0, 0],
      },
      {
        partId: 'corbel',
        bimClass: 'discrete-accessory',
        typeId: corbelType.id,
        namePattern: 'Corbel-{parent}',
        localPosition: [3, 4, 0],
        localRotation: [0, 0, 0],
      },
    ],
  }).node
  const bay = placeElementSet(doc, {
    id: 'element_bay',
    typeId: bayType.id,
    containedIn: level.id,
    position: [2, 0, 1],
    rotation: [0.1, 0.5, -0.1],
    generator: { kind: 'explicit' },
    rows: [
      { placementId: 'bay-a', name: 'Bay A', pose: [0, 0, 0, 0, 0, 0] },
      {
        placementId: 'bay-b',
        name: 'Bay B',
        pose: [10, 0, 0, 0, 0.2, 0],
        partOverrides: {
          halfcolumn: { paramOverrides: { height: 6 }, poseDelta: [0.1, 0, 0, 0, 0, 0] },
        },
      },
      { placementId: 'hidden-bay', pose: [20, 0, 0, 0, 0, 0], suppressed: true },
    ],
  }).node
  const plate = placeElement(doc, {
    id: 'element_attic',
    bimClass: 'plate',
    containedIn: level.id,
    position: [0, 8, 0],
    shape: recipe('extruded-plate'),
    contracts: front,
  }).node
  const windowType = defineElementType(doc, {
    id: 'element-type_window',
    bimClass: 'window',
    predefinedType: 'WINDOW',
    shape: recipe('framed-opening'),
    params: { width: 1.2, height: 2, depth: 0.3 },
  }).node
  const window = cutOpening(doc, {
    id: 'element_window',
    hostId: plate.id,
    surfaceId: 'front',
    typeId: windowType.id,
    position: [-2, 1, 0],
  }).node
  const door = cutOpening(doc, {
    id: 'element_door',
    hostId: plate.id,
    surfaceId: 'front',
    bimClass: 'door',
    shape: recipe('framed-opening'),
    position: [2, 0.5, 0],
    params: { width: 1, height: 2.5, depth: 0.3 },
  }).node
  return {
    doc,
    level,
    columnType,
    archType,
    corbelType,
    bayType,
    bay,
    plate,
    windowType,
    window,
    door,
  }
}
