import { coreDefinitions, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildDuctFittingFloorplan } from './floorplan'
import { buildDuctFittingGeometry } from './geometry'
import { getDuctFittingPorts } from './ports'
import { DuctFittingNode } from './schema'

export const ductFittingRenderDefinition: NodeRenderDefinition<typeof DuctFittingNode> & {
  kind: 'duct-fitting'
} = {
  kind: 'duct-fitting',
  extensions: { 'pascal:viewer': { family: 'hvac' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['duct-fitting'],
  schema: DuctFittingNode,
  frame: storedPlacementFrame,
  category: 'utility',
  distributionRole: 'fitting',
  defaults: () => ({
    shapeSource: { kind: 'native', recipeId: 'duct-fitting' },
    containedIn: null,
    params: {},
    slots: {},
    children: [],
    links: [],
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    damperAngle: 0,
    panelWidth: 0.25,
    panelHeight: 0.15,
    fittingType: 'elbow',
    shape: 'rect',
    width: 14 * 0.0254,
    height: 8 * 0.0254,
    shape2: 'rect',
    width2: 14 * 0.0254,
    height2: 8 * 0.0254,
    angle: 90,
    branchAngle: 90,
    diameter: 12 * 0.0254,
    diameter2: 12 * 0.0254,
    ductMaterial: 'sheet-metal',
    system: 'supply',
  }),
  capabilities: {
    ...coreDefinitions['duct-fitting'],
    batchable: staticBatchable,
    selectable: { hitVolume: 'bbox' },
    // `cursorAttached`: a fitting is a small connector — an offset-
    // preserving drag reads as the mesh trailing the mouse, so pin its
    // origin to the cursor instead.
    movable: {
      axes: ['x', 'y', 'z'],
      gridSnap: true,
      cursorAttached: true,
      preserveLevelAndElevation: true,
    },
    duplicable: true,
    deletable: true,
  },
  geometry: buildDuctFittingGeometry,
  geometryKey: (n) =>
    JSON.stringify([
      n.fittingType,
      n.damperAngle,
      n.panelWidth,
      n.panelHeight,
      // The mitered elbow + flange profiles swap width/height roles based
      // on where world-up sits in the local frame, so orientation is a
      // geometry input.
      n.rotation,
      n.shape,
      n.inletShape,
      n.outletShape,
      n.width,
      n.height,
      n.shape2,
      n.width2,
      n.height2,
      n.angle,
      n.branchAngle,
      n.diameter,
      n.diameter2,
      n.ductMaterial,
      n.system,
      n.slots,
    ]),
  ports: getDuctFittingPorts,
  floorplan: buildDuctFittingFloorplan,
  presentation: {
    label: 'Duct fitting',
    description: 'Elbow, tee, reducer, or square-to-round transition connecting duct runs.',
    icon: { kind: 'url', src: '/icons/duct-fitting.webp' },
    paletteSection: 'structure',
    paletteOrder: 91,
  },
  mcp: {
    description:
      'A duct fitting (elbow, tee, reducer, or square-to-round transition) with typed connection ports. Position is level-local meters; rotation is an XYZ euler in radians.',
  },
}
