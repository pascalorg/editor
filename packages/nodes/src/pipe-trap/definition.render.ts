import { storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildPipeTrapFloorplan } from './floorplan'
import { buildPipeTrapGeometry } from './geometry'
import { getPipeTrapPorts } from './ports'
import { PipeTrapNode } from './schema'

export const pipeTrapRenderDefinition: NodeRenderDefinition<typeof PipeTrapNode> & {
  kind: 'pipe-trap'
} = {
  kind: 'pipe-trap',
  extensions: { 'pascal:viewer': { family: 'plumbing' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['pipe-trap'],
  schema: PipeTrapNode,
  frame: storedPlacementFrame,
  category: 'utility',
  distributionRole: 'fitting',
  portConnectivityFollow: false,
  // trap is anchored; dragging a connected run stretches the arm, not the trap

  defaults: () => ({
    shapeSource: { kind: 'native', recipeId: 'pipe-trap' },
    containedIn: null,
    params: {},
    children: [],
    slots: {},
    links: [],
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
    rotation: 0,
    diameter: 2 * 0.0254,
    pipeMaterial: 'pvc',
    armLengthM: 0,
  }),
  capabilities: {
    batchable: staticBatchable,
    selectable: { hitVolume: 'bbox' },
    movable: { axes: ['x', 'y', 'z'], gridSnap: true, portSnap: { systems: ['waste'] } },
    rotatable: { axes: ['y'], snapAngles: [Math.PI / 4] },
    duplicable: true,
    deletable: true,
  },
  geometry: buildPipeTrapGeometry,
  geometryKey: (n) => JSON.stringify([n.diameter, n.pipeMaterial, n.armLengthM]),
  ports: getPipeTrapPorts,
  floorplan: buildPipeTrapFloorplan,
  presentation: {
    label: 'Trap',
    description: 'DWV P-trap — water seal on the waste line. The trap arm runs to the vent.',
    icon: { kind: 'url', src: '/icons/dwv-pipes.webp' },
    paletteSection: 'structure',
    paletteOrder: 98,
  },
  mcp: {
    description:
      'A DWV P-trap with inlet (up) and outlet (trap arm) ports. Position is level-local meters; rotation is yaw radians. armLengthM is the trap-arm developed length checked against IPC 909.1.',
  },
}
