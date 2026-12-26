import { coreDefinitions, RockNode, rockCuts, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { buildRockFloorplan } from './floorplan'
import { buildRockBakeGeometry, buildRockGeometry } from './geometry'

const DEFAULT_OUTLINE: [number, number][] = [1.5, 1.2, 1.55, 1.3, 1.5, 1.15, 1.45, 1.25].map(
  (radius, index) => [
    Math.cos((index * Math.PI) / 4) * radius,
    Math.sin((index * Math.PI) / 4) * radius,
  ],
)

/** Ground-relative rock mass; floors derive their holes without changing the rock's support. */
export const rockRenderDefinition: NodeRenderDefinition<typeof RockNode> & { kind: 'rock' } = {
  kind: 'rock',
  extensions: { 'pascal:viewer': { family: 'site' } },
  schemaVersion: FAMILY_VERSIONS['rock'],
  schema: RockNode,
  frame: storedPlacementFrame,
  category: 'site',
  surfaceRole: 'floor',
  defaults: () => {
    const {
      id: _id,
      type: _type,
      ...defaults
    } = RockNode.parse({ id: 'rock_default', polygon: DEFAULT_OUTLINE })
    return defaults
  },
  capabilities: {
    ...coreDefinitions['rock'],
    cuts: rockCuts,
    exterior: true,
    revealOnEdit: ['polygon', 'height', 'seed', 'rockType', 'weathering', 'form'],
    drawTool: true,
    movable: { axes: ['x', 'z'], gridSnap: true },
    selectable: { hitVolume: 'mesh' },
    deletable: true,

    presettable: false,
    hostable: { parents: ['site'] },
    surfaces: { hosting: false },
  },
  geometry: buildRockGeometry,
  bakeGeometry: buildRockBakeGeometry,
  geometryChildTypes: [],
  floorplan: buildRockFloorplan,
  floorplanScope: 'site',
  sitePlan: true,
  system: { module: () => import('./system') },
  presentation: {
    label: 'Rock',
    description: 'A boulder or outcrop on the ground that can rise through floors.',
    icon: { kind: 'url', src: '/icons/garden-rock.webp' },
    cursorIcon: true,
    paletteSection: 'structure',
    paletteOrder: 77,
  },
  mcp: {
    description:
      'A natural rock mass within a polygon on the Site ground, with ground-relative height, deterministic seed, rockType (boulder, fjord, granite, volcanic, river, stacked or stepping), weathering, moss, form, strata and lichen. Floors it rises through derive matching holes.',
  },
}
