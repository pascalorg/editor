import {
  BuildingNode,
  cutOpening,
  defineElementType,
  type ElementContracts,
  type ElementShapeSource,
  LevelNode,
  overridePlacement,
  type PlacementGenerator,
  placeElement,
  placeElementSet,
  SceneDocument,
  SiteNode,
} from '@pascal-app/core'
import { definitionHash } from '@pascal-app/core/definition-hash'
import { parseRecipe } from '@pascal-app/core/procedural-items'
import { ARCH_SHAPE } from './__fixtures__/arch'

/**
 * The general element's proof fragments: a datacenter rack hall and a Colosseum bay arc, built
 * only through the element operations. The app opens them as sample scenes and benches measure
 * them, so both read the same scene.
 */

export const recipe = (name: string): ElementShapeSource => ({
  kind: 'recipe',
  recipeId: `pascal:${name}`,
  version: 1,
})
export const linear = (count: number, namePattern: string, pitch = 0.8): PlacementGenerator => ({
  kind: 'linear',
  count,
  axis: [1, 0, 0],
  pitch,
  align: 'start',
  namePattern,
})
export const ellipse = (count: number): PlacementGenerator => ({
  kind: 'ellipse',
  count,
  rx: 94.5,
  rz: 78,
  startAngle: 0,
  sweep: Math.PI / 5,
  faceOutward: true,
  namePattern: 'BAY-L0-{nn}',
})
const nn = (n: number) => String(n).padStart(2, '0')

function base(attic = false) {
  const doc = new SceneDocument()
  const site = SiteNode.parse({ id: 'site_fragment' })
  const building = BuildingNode.parse({
    id: 'building_fragment',
    parentId: site.id,
    position: [10, 0, -4],
    rotation: [0, 0.4, 0],
  })
  const levels = Array.from({ length: attic ? 4 : 1 }, (_, i) =>
    LevelNode.parse({
      id: `level_L${i}`,
      name: `L${i}`,
      parentId: building.id,
      level: i,
      height: 8,
    }),
  )
  // Only the spatial skeleton uses raw document operations; every type and element uses element-ops.
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([site, building, ...levels].map((node) => ({ node }))),
  )
  return { doc, level: levels[0]!, attic: levels.at(-1)! }
}

export const slabContracts: ElementContracts = {
  hostsOpening: [
    {
      surfaceId: 'top',
      frame: { origin: [0, 0.4, 0], uAxis: [1, 0, 0], normal: [0, 1, 0] },
      polygon: [
        [-12, -10],
        [12, -10],
        [12, 10],
        [-12, 10],
      ],
      thickness: 0.4,
      cutMode: 'analytic-2d',
    },
  ],
}
export const plateContracts: ElementContracts = {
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

const crah = parseRecipe({
  version: 1,
  name: 'CRAH cabinet',
  description: 'Pinned simplified cooling cabinet envelope.',
  constraints: [],
  parameters: [
    { id: 'height', label: 'Height', default: 2.4, min: 1, max: 4, step: 0.1, unit: 'm' },
  ],
  slots: [{ id: 'case', label: 'Case', color: '#9ca3af' }],
  parts: [
    {
      id: 'cabinet',
      label: 'Cabinet',
      count: 1,
      shapes: [
        {
          id: 'body',
          primitive: 'box',
          slot: 'case',
          size: [2, 'height', 1],
          position: [0, { op: 'div', args: ['height', 2] }, 0],
        },
      ],
    },
  ],
})

/** Data hall A: five rack rows of twelve racks with cable trays, a CRAH unit and a slab cutout. */
export function buildRackHall() {
  const { doc, level } = base()
  const rackType = defineElementType(doc, {
    id: 'element-type_rack',
    name: 'ServerRackType',
    bimClass: 'communications-appliance',
    predefinedType: 'COMPUTER',
    shape: recipe('equipment-rack'),
    params: { width: 0.6, depth: 1.2, height: 2.2 },
    paramSchema: [
      { id: 'height', kind: 'number', default: 2.2, min: 0.1, axis: 'y', anchor: 'min', unit: 'm' },
    ],
  }).node
  const trayType = defineElementType(doc, {
    id: 'element-type_tray',
    name: 'CableTrayType',
    bimClass: 'cable-carrier-segment',
    predefinedType: 'CABLETRAYSEGMENT',
    shape: recipe('cable-tray'),
    params: { width: 10, depth: 0.4, height: 0.15 },
  }).node
  const crahType = defineElementType(doc, {
    id: 'element-type_crah',
    name: 'CrahUnitType',
    bimClass: 'unitary-equipment',
    shape: { kind: 'template', pin: { hash: definitionHash(crah) }, payload: crah },
  }).node
  const rows = Array.from({ length: 5 }, (_, i) => {
    const mark = `${i === 4 ? 'B' : 'A'}-${nn(i + 1)}`
    const assembly = placeElement(doc, {
      id: `element_row_${i}`,
      name: `RR-${mark}`,
      bimClass: 'assembly',
      shape: { kind: 'none' },
      containedIn: level.id,
      position: [-5, 0.4, -7 + i * 3],
      rotation: [0, i === 4 ? Math.PI / 3 : 0, 0],
    }).node
    const racks = placeElementSet(doc, {
      id: `element_racks_${i}`,
      name: `Racks ${mark}`,
      typeId: rackType.id,
      partOf: { assemblyId: assembly.id, partId: 'racks' },
      generator: linear(12, `RK-${mark}-{nn}`),
    }).node
    const tray = placeElement(doc, {
      id: `element_tray_${i}`,
      name: `CT-${mark}`,
      typeId: trayType.id,
      partOf: { assemblyId: assembly.id, partId: 'tray' },
      position: [4.4, 3, 0],
    }).node
    return { assembly, racks, tray }
  })
  const cooling = placeElement(doc, {
    id: 'element_crah',
    name: 'CRAH-A-01',
    typeId: crahType.id,
    containedIn: level.id,
    position: [-9, 0.4, 0],
  }).node
  const slabType = defineElementType(doc, {
    id: 'element-type_floor',
    bimClass: 'slab',
    predefinedType: 'FLOOR',
    shape: recipe('extruded-slab'),
    contracts: slabContracts,
  }).node
  const host = placeElement(doc, {
    id: 'element_floor',
    name: 'SL-HALL-A',
    typeId: slabType.id,
    containedIn: level.id,
  }).node
  const sibling = placeElement(doc, {
    id: 'element_floor_b',
    name: 'SL-HALL-B',
    typeId: slabType.id,
    containedIn: level.id,
    position: [30, 0, 0],
  }).node
  const opening = cutOpening(doc, {
    id: 'element_plenum',
    name: 'OP-PLENUM-01',
    hostId: host.id,
    surfaceId: 'top',
    shape: { kind: 'none' },
    params: { width: 1, height: 2 },
    position: [0, 0, 0],
  }).node
  doc.history.clear()
  return {
    id: 'rack-hall' as const,
    doc,
    rows,
    rackType,
    trayType,
    crahType,
    cooling,
    host,
    sibling,
    opening,
    repeatId: rows[2]!.racks.id,
    detachAddress: {
      nodeId: rows[4]!.racks.id,
      placementId: rows[4]!.racks.placements!.rows[1]!.placementId,
    },
  }
}

/** Eight Colosseum bays on an elliptical arc, attic plates with corbels and one window cut. */
export function buildColosseumArc() {
  const { doc, level, attic } = base(true)
  const pierType = defineElementType(doc, {
    id: 'element-type_pier',
    bimClass: 'column',
    shape: recipe('extruded-profile'),
    params: { width: 1.2, depth: 1.2, height: 5 },
  }).node
  const columnType = defineElementType(doc, {
    id: 'element-type_halfcolumn',
    bimClass: 'column',
    shape: recipe('extruded-profile'),
    params: { profile: 'semicircle', radius: 0.4, height: 5 },
  }).node
  const archType = defineElementType(doc, {
    id: 'element-type_arch',
    name: 'ColosseumArchType',
    bimClass: 'member',
    shape: ARCH_SHAPE,
  }).node
  const bayType = defineElementType(doc, {
    id: 'element-type_bay',
    name: 'ColosseumBayType',
    bimClass: 'assembly',
    shape: { kind: 'none' },
    parts: [
      {
        partId: 'pier',
        bimClass: 'column',
        typeId: pierType.id,
        namePattern: 'PI-{parent}',
        localPosition: [-3, 0, 0],
        localRotation: [0, 0, 0],
      },
      {
        partId: 'half-column',
        bimClass: 'column',
        typeId: columnType.id,
        namePattern: 'HC-{parent}',
        localPosition: [-3, 0, 0.8],
        localRotation: [0, 0, 0],
      },
      {
        partId: 'arch',
        bimClass: 'member',
        typeId: archType.id,
        namePattern: 'AR-{parent}',
        localPosition: [0, 0, 0],
        localRotation: [0, 0, 0],
      },
    ],
  }).node
  const bay = placeElementSet(doc, {
    id: 'element_bays',
    name: 'Colosseum bays',
    typeId: bayType.id,
    containedIn: level.id,
    generator: ellipse(8),
  }).node
  // This eight-bay fragment covers marks 05–12 of the larger arcade.
  for (const [i, row] of bay.placements!.rows.entries())
    overridePlacement(
      doc,
      { nodeId: bay.id, placementId: row.placementId },
      { name: `L0-${nn(i + 5)}` },
    )
  const plateType = defineElementType(doc, {
    id: 'element-type_attic',
    name: 'AtticPlateType',
    bimClass: 'plate',
    shape: recipe('extruded-plate'),
    contracts: plateContracts,
  }).node
  const corbelType = defineElementType(doc, {
    id: 'element-type_corbel',
    name: 'MastCorbelType',
    bimClass: 'discrete-accessory',
    shape: recipe('box'),
    params: { width: 0.5, height: 0.3, depth: 0.8 },
  }).node
  const plates = bay.placements!.rows.map(
    (row, i) =>
      placeElement(doc, {
        id: `element_attic_${i}`,
        name: `AT-${nn(i + 1)}`,
        typeId: plateType.id,
        containedIn: attic.id,
        position: row.pose.slice(0, 3) as [number, number, number],
        rotation: row.pose.slice(3) as [number, number, number],
      }).node,
  )
  const corbels = plates.map(
    (plate, i) =>
      placeElementSet(doc, {
        id: `element_corbels_${i}`,
        name: `Corbels ${nn(i + 1)}`,
        typeId: corbelType.id,
        containedIn: attic.id,
        position: [plate.position[0], 5, plate.position[2]],
        rotation: plate.rotation,
        generator: linear(3, `MC-L3-${nn(i + 1)}-{nn}`, 1.5),
        supportedBy: { nodeId: plate.id },
      }).node,
  )
  const windowType = defineElementType(doc, {
    id: 'element-type_window',
    bimClass: 'window',
    shape: recipe('framed-opening'),
    params: { width: 1.2, height: 1.8, depth: 0.3 },
  }).node
  const host = plates[1]!
  const sibling = plates[0]!
  const opening = cutOpening(doc, {
    id: 'element_window',
    name: 'WN-L3-02',
    hostId: host.id,
    surfaceId: 'front',
    typeId: windowType.id,
    position: [0, 2, 0],
  }).node
  doc.history.clear()
  return {
    id: 'colosseum-arc' as const,
    doc,
    bay,
    bayType,
    archType,
    corbels,
    plates,
    host,
    sibling,
    opening,
    repeatId: bay.id,
    detachAddress: {
      nodeId: bay.id,
      placementId: bay.placements!.rows[7]!.placementId,
      partId: 'half-column',
    },
  }
}

export type ElementFragment =
  | ReturnType<typeof buildRackHall>
  | ReturnType<typeof buildColosseumArc>

/** The fragments by id, with the English name a sample scene is saved under. */
export const ELEMENT_FRAGMENTS = {
  'rack-hall': { name: 'Rack hall', build: buildRackHall },
  'colosseum-arc': { name: 'Colosseum bay arc', build: buildColosseumArc },
} as const satisfies Record<string, { name: string; build: () => ElementFragment }>

export type ElementFragmentId = keyof typeof ELEMENT_FRAGMENTS
