import { RampNode, rampSlots, storedPlacementFrame } from '@pascal-app/core'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { buildRampFloorplan } from './floorplan'
import { buildRampGeometry } from './geometry'
import { rampGroundOpenings } from './ground-opening'

export const rampRenderDefinition: NodeRenderDefinition<typeof RampNode> & { kind: 'ramp' } = {
  kind: 'ramp',
  extensions: {
    'pascal:viewer': {
      family: 'site',
      siteGround: 'solid',
      groundOpenings: rampGroundOpenings,
    } satisfies ViewerContribution,
  },
  schemaVersion: 1,
  frame: storedPlacementFrame,
  schema: RampNode,
  category: 'site',
  surfaceRole: 'floor',
  defaults: () => {
    const {
      id: _id,
      type: _type,
      ...defaults
    } = RampNode.parse({
      id: 'ramp_default',
      start: [0, 0],
      segments: [{ type: 'line', end: [10, 0] }],
      endHeight: -1.5,
    })
    return defaults
  },
  capabilities: {
    drawTool: true,
    selectable: { hitVolume: 'mesh' },
    deletable: true, // Copies would share an excavated corridor. Author another centreline instead.
    duplicable: false,
    // Its ends and bends are dragged instead, which regrades the ground with them.
    movable: false,
    presettable: false,
    hostable: { parents: ['site'] },
    surfaces: { hosting: false },
    slots: rampSlots,
  },
  geometry: buildRampGeometry,
  geometryChildTypes: [],
  floorplan: buildRampFloorplan,
  floorplanScope: 'site',
  sitePlan: true,
  presentation: {
    label: 'Ramp',
    description: 'A line-and-arc ramp with explicit endpoint heights and terrain cut and fill.',
    icon: { kind: 'iconify', name: 'lucide:waypoints' },
    paletteSection: 'structure',
    paletteOrder: 76,
  },
  mcp: {
    description:
      'Site-owned centreline ramp with an exact endpoint-height profile, transitions and optional retaining sides.',
  },
}
