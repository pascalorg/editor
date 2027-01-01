import { coreDefinitions, type SlabNode as SlabNodeType } from '@pascal-app/core'
import { slabFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { createGeometryWorker } from '../shared/geometry-worker'
import { surfaceBatchable } from '../shared/node-batch/batchable'
import { polygonMeasurementFeatures } from '../shared/polygon-measurement'
import { slabGeometry } from '../shared/structural-geometry'
import { buildSlabFloorplan } from './floorplan'
import { buildSlabGeometry } from './geometry'
import { slabGroundOpenings } from './ground-opening'
import { slabQuickMeasurement } from './quick-measurement'
import { slabRainPlate } from './rain-plate'
import { SlabNode } from './schema'
import { slabSolidPlate } from './solid-plate'
import { slabSupportHeightAt } from './support-height'
import { slabWalkFloor } from './walk-floor'

export const slabRenderDefinition: NodeRenderDefinition<typeof SlabNode> & { kind: 'slab' } = {
  kind: 'slab',
  extensions: {
    'pascal:viewer': {
      family: 'floors',
      rainShelter: slabRainPlate,
      solidPlate: slabSolidPlate,
      groundOpenings: slabGroundOpenings,
      walkFloor: slabWalkFloor,
    } satisfies ViewerContribution,
  },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['slab'],
  schema: SlabNode,
  // Uncalibrated, report-only (verify_scene geometryBudget): the plate, a solid foundation under
  // it, and a guard's posts, infill and cap along its railing edges.
  perfCost: (node) => ({
    drawsEstimate: 1 + (node.foundation?.type === 'solid' ? 1 : 0) + (node.railing?.length ? 3 : 0),
    lights: 0,
    shadowLights: 0,
    waterSurfaces: 0,
  }),
  frame: slabFrame,
  compiledGeometry: { ...slabGeometry, createWorker: createGeometryWorker },
  category: 'structure',
  surfaceRole: 'floor',
  defaults: () => ({
    object: 'node',
    shapeSource: { kind: 'native', recipeId: 'slab' },
    containedIn: null,
    params: {},
    children: [],
    parentId: null,
    visible: true,
    metadata: {},
    polygon: [],
    holes: [],
    holeMetadata: [],
    elevation: 0.05,
    thickness: 0.05,
    recessed: false,
    autoFromWalls: false,
  }),
  capabilities: {
    ...coreDefinitions['slab'],
    movable: {
      axes: ['x', 'z'],
      gridSnap: true,
      override: ({ node }) => ((node as SlabNode).plateRole ? { axes: [] } : null),
    },
    reveal: { phase: 'foundation', style: 'settle', height: 0.08 },
    revealOnEdit: [
      'polygon',
      'holes',
      'elevation',
      'thickness',
      'recessed',
      'recessedRimElevation',
    ],
    batchable: surfaceBatchable,
    selectable: { hitVolume: 'bbox' },
    surfaces: {
      hosting: false,
      top: {
        height: (n) => (n as SlabNode).elevation,
        supportHeight: (node, x, z, context) =>
          slabSupportHeightAt(node as SlabNodeType, x, z, context.nodes),
      },
    },
    deletable: true,
    // Unified slot model: one paintable floor surface with a declared default,
    // painted through the registry `capabilities.paint` dispatch like the shelf.
  },
  relations: {
    hosts: ['item'],
    cascadeDelete: 'descendants',
  },
  measurement: {
    features: (node) =>
      polygonMeasurementFeatures({
        featurePrefix: 'slab',
        height: node.elevation,
        label: 'Slab',
        polygon: node.polygon,
      }),
    quickMeasure: (node) => slabQuickMeasurement(node),
  },
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  // Stage B: pure geometry function.
  geometry: buildSlabGeometry,
  // Dependency tracker only — dirties level slabs when walls / sibling
  // slabs change, since the renderable polygon derives from level context.
  system: {
    module: () => import('./system'),
    priority: 4,
  },
  // Stage C: floor-plan rendering. Legacy `slabPolygons` short-circuits
  // to [] when slab is registered (see floorplan-panel.tsx).
  floorplan: buildSlabFloorplan,
  presentation: {
    label: 'Slab',
    description: 'A polygon-bounded floor surface that hosts items on top.',
    icon: { kind: 'url', src: '/icons/floor.webp' },
    paletteSection: 'structure',
    paletteOrder: 30,
  },
  mcp: {
    description: 'A polygon-bounded slab (floor) with optional cutout holes.',
  },
}
