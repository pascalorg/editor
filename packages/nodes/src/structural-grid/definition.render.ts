import { storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { buildStructuralGridFloorplan } from './floorplan'
import { StructuralGridNode } from './schema'

export const structuralGridRenderDefinition: NodeRenderDefinition<typeof StructuralGridNode> & {
  kind: 'structural-grid'
} = {
  kind: 'structural-grid',
  extensions: { 'pascal:viewer': { family: null } },
  bake: 'strip',
  schemaVersion: FAMILY_VERSIONS['structural-grid'],
  schema: StructuralGridNode,
  frame: storedPlacementFrame,
  category: 'structure',
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    start: [0, 0],
    end: [0, 5],
    label: '1',
    showStartBubble: true,
    showEndBubble: true,
  }),
  capabilities: {
    selectable: { hitVolume: 'bbox' },
    deletable: true,
    movable: {
      axes: ['x', 'z'],
      gridSnap: true,
    },
    presettable: false,
  },
  dirtyTracking: false,
  floorplanScope: 'building',
  floorplan: buildStructuralGridFloorplan,
  presentation: {
    label: 'Structural Grid',
    description: 'Persistent construction grid axis with identification bubbles.',
    icon: { kind: 'url', src: '/icons/structural-grid.webp' },
    paletteSection: 'structure',
    paletteOrder: 72,
  },
  mcp: {
    description:
      'A floor-plan structural datum axis defined by two building-local points and a grid identifier.',
  },
}
