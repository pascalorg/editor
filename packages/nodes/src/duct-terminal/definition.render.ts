import { ductTerminalSurfacePose, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildDuctTerminalFloorplan } from './floorplan'
import { buildDuctTerminalGeometry } from './geometry'
import { getDuctTerminalPorts } from './ports'
import { DuctTerminalNode } from './schema'

export const ductTerminalRenderDefinition: NodeRenderDefinition<typeof DuctTerminalNode> & {
  kind: 'duct-terminal'
} = {
  kind: 'duct-terminal',
  extensions: { 'pascal:viewer': { family: 'hvac' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['duct-terminal'],
  schema: DuctTerminalNode,
  frame: storedPlacementFrame,

  surfacePose: ductTerminalSurfacePose,
  category: 'utility',
  distributionRole: 'terminal',
  defaults: () => ({
    shapeSource: { kind: 'native', recipeId: 'duct-terminal' },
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
    terminalType: 'supply-register',
    mount: 'floor',
    width: 0.3,
    depth: 0.15,
    collarShape: 'round',
    collarDiameter: 6 * 0.0254,
    collarWidth: 10 * 0.0254,
    collarHeight: 6 * 0.0254,
  }),
  capabilities: {
    batchable: staticBatchable,
    selectable: { hitVolume: 'bbox' },
    movable: { axes: ['x', 'z'], gridSnap: true, portSnap: { systems: ['supply', 'return'] } },
    rotatable: { axes: ['y'], snapAngles: [Math.PI / 4] },
    duplicable: true,
    deletable: true,
    // A floor register rests on top of whatever slab is under it — the
    // generic FloorElevationSystem lifts its mesh Y by the slab's elevation
    // so the face sits on the slab surface instead of sinking into it.
    // Ceiling / wall mounts derive their Y elsewhere, so `applies` skips them.
    floorPlaced: {
      footprint: (node) => {
        const t = node as DuctTerminalNode
        return { dimensions: [t.width, 0, t.depth], rotation: [0, t.rotation, 0] }
      },
      applies: (node) => (node as DuctTerminalNode).mount === 'floor',
    },
  },
  geometry: buildDuctTerminalGeometry,
  geometryKey: (n) =>
    JSON.stringify([
      n.terminalType,
      n.mount,
      n.surfaceBinding?.pose,
      n.surfaceRotation,
      n.width,
      n.depth,
      n.collarShape,
      n.collarDiameter,
      n.collarWidth,
      n.collarHeight,
    ]),
  ports: getDuctTerminalPorts,
  floorplan: buildDuctTerminalFloorplan,
  presentation: {
    label: 'Register',
    description:
      'Duct terminal — supply register, ceiling diffuser, or return grille. Duct runs end at its collar.',
    icon: { kind: 'url', src: '/icons/registers.webp' },
    paletteSection: 'structure',
    paletteOrder: 93,
  },
  mcp: {
    description:
      'A duct terminal (supply register, ceiling diffuser, or return grille) with a single collar port. Mount (floor/ceiling/wall) drives the face orientation and collar direction.',
  },
}
