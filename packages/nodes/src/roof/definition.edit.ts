import type {
  AnyNodeId,
  CanonicalHandleDescriptor as HandleDescriptor,
  RoofNode as RoofNodeType,
  RoofSegmentNode,
  SceneApi,
} from '@pascal-app/core'
import { keyLabel } from '@pascal-app/core'
import {
  DRAFTING_SURFACE_EXTENSION_KEY,
  DRAWING_OUTLINE_EXTENSION_KEY,
  type DraftingSurfaceExtension,
  type DrawingOutlineExtension,
  drawingOutlineOption,
  drawingOutlineTurns,
  PANEL_MODEL_EXTENSION,
  subscribeToDrawingOutline,
  useDrawingOutline,
} from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { MIN_ROOF_FOOTPRINT } from './definition.render'
import { roofFloorplanAffectedIds, roofFloorplanSiblingOverrides } from './floorplan-overrides'
import { roofMoveHandle } from './move'
import { roofPaint } from './paint'
import { roofPanelModel } from './panel-model'
import { roofParametrics } from './parametrics'
import { planDrawnRoof } from './roof-plan'
import type { RoofNode } from './schema'

const MOVE_FRONT_OFFSET = 0.35

type RoofFootprintBounds = {
  maxX: number
  maxZ: number
  minX: number
  minZ: number
}

function getRoofFootprintBounds(node: RoofNodeType, sceneApi: SceneApi): RoofFootprintBounds {
  let bounds: RoofFootprintBounds | null = null

  for (const childId of node.children ?? []) {
    const segment = sceneApi.get<RoofSegmentNode>(childId as AnyNodeId)
    if (segment?.type !== 'roof-segment') continue

    const halfWidth = Math.max(segment.width, MIN_ROOF_FOOTPRINT) / 2
    const halfDepth = Math.max(segment.depth, MIN_ROOF_FOOTPRINT) / 2
    const cos = Math.cos(segment.rotation ?? 0)
    const sin = Math.sin(segment.rotation ?? 0)
    const corners = [
      [-halfWidth, -halfDepth],
      [halfWidth, -halfDepth],
      [halfWidth, halfDepth],
      [-halfWidth, halfDepth],
    ] as const

    for (const [x, z] of corners) {
      const localX = segment.position[0] + x * cos + z * sin
      const localZ = segment.position[2] - x * sin + z * cos
      bounds =
        bounds === null
          ? { maxX: localX, maxZ: localZ, minX: localX, minZ: localZ }
          : {
              maxX: Math.max(bounds.maxX, localX),
              maxZ: Math.max(bounds.maxZ, localZ),
              minX: Math.min(bounds.minX, localX),
              minZ: Math.min(bounds.minZ, localZ),
            }
    }
  }

  return bounds ?? { maxX: 0.5, maxZ: 0.5, minX: -0.5, minZ: -0.5 }
}

const roofHandles: HandleDescriptor<RoofNodeType>[] = [
  roofMoveHandle<RoofNodeType>({
    position: (node, sceneApi) => {
      const bounds = getRoofFootprintBounds(node, sceneApi)
      return [(bounds.minX + bounds.maxX) / 2, 0.02, bounds.maxZ + MOVE_FRONT_OFFSET]
    },
  }),
]

function isManagedLeanToRoof(node: RoofNodeType): boolean {
  const metadata = node.metadata
  if (!(metadata && typeof metadata === 'object' && !Array.isArray(metadata))) return false
  const record = metadata as Record<string, unknown>
  return record.managedByLeanTo !== undefined && record.leanToRole === 'roof'
}

function resolveRoofHandles(node: RoofNodeType): HandleDescriptor<RoofNodeType>[] {
  return isManagedLeanToRoof(node) ? [] : roofHandles
}

export const roofEditContribution: NodeEditContribution<typeof RoofNode> = {
  snapProfile: 'structural',
  // Drafted as a 2-corner footprint (axis-aligned bbox), not a directional
  // edge → no angle-lock mode (grid / lines / off only).
  snapDraftDirectional: false,
  extensions: {
    [PANEL_MODEL_EXTENSION]: roofPanelModel,
    [DRAFTING_SURFACE_EXTENSION_KEY]: {
      kind: 'roof',
    } satisfies DraftingSurfaceExtension,
    [DRAWING_OUTLINE_EXTENSION_KEY]: {
      outlines: [
        { source: 'rectangle' },
        { source: 'room' },
        // A cone takes its radius and arc from the curved wall it covers.
        {
          source: 'arc',
          when: { roofType: 'conical' },
          otherwise: /* i18n */ {
            id: 'node.roof.draw.curvedWallTakesCone',
            message: 'Pick a conical roof to cover a curved wall',
          },
        },
      ],
      below: true,
      turns: true,
      // A plane drawn next joins the roof just drawn.
      continues: true,
    } satisfies DrawingOutlineExtension,
  },
  capabilities: {
    paint: roofPaint,
  },
  placement: {
    family: 'draw-area',
    options: { holes: false, elevation: 'level' },
    create: planDrawnRoof,
  },
  toolHints: [
    {
      key: keyLabel('turn'),
      label: 'Ridge direction',
      visible: {
        subscribe: subscribeToDrawingOutline,
        value: () => drawingOutlineTurns('roof'),
      },
      chip: {
        subscribe: (onChange) => useDrawingOutline.subscribe(onChange),
        value: () => (useDrawingOutline.getState().turned ? 'short' : 'long'),
        cycle: () => useDrawingOutline.getState().turn(),
        labels: {
          long: 'Ridge: Long side',
          short: 'Ridge: Short side',
        },
        icons: {
          long: 'lucide:rectangle-horizontal',
          short: 'lucide:rectangle-vertical',
        },
        tooltip: 'Ridge direction - click or press R to turn it 90°',
      },
    },
  ],
  toolOptions: [drawingOutlineOption('roof', ['rectangle', 'room'])],
  parametrics: roofParametrics,
  handles: resolveRoofHandles,
  floorplanSiblingOverrides: roofFloorplanSiblingOverrides,
  floorplanAffectedIds: roofFloorplanAffectedIds,
}
