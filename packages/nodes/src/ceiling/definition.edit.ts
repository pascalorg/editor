import {
  type CeilingNode as CeilingNodeType,
  ceilingRoomTop,
  type CanonicalHandleDescriptor as HandleDescriptor,
  resolveCeilingHeight,
  type SceneApi,
  useScene,
} from '@pascal-app/core'

import {
  clearStructuralElevationGuide,
  DRAFTING_SURFACE_EXTENSION_KEY,
  type DraftingSurfaceExtension,
  type FloorplanNodeExtension,
  PANEL_MODEL_EXTENSION,
  polygonPointHandles,
  publishStructuralElevationGuide,
  resolveStructuralElevationSnap,
} from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { sameOutlineSurfaceCounterparts } from '../shared/surface-counterparts'
import { surfaceHoleActions, surfaceHoleHandles } from '../shared/surface-holes'
import { CEILING_HANDLE_MIN_HEIGHT, ceilingHeightRange } from './height-bounds'
import { ceilingPaint } from './paint'
import { ceilingPanelModel } from './panel-model'
import { ceilingParametrics } from './parametrics'
import type { CeilingNode } from './schema'

const HEIGHT_HANDLE_OFFSET = 0.22

// Ceilings no longer drive the storey height; the stored level height
// does. Height writes clamp under min(storey plane, lowest underside of
// any covering slab from the level above) − CEILING_CLAMP_MARGIN, so a
// ceiling can poke into neither the level above nor a deck hanging from
// it (clamp, never ask). On a level above grade the ceiling may hang below
// the level floor down to grade (soffits owned by a roof level).
function ceilingHeightBounds(n: CeilingNodeType, sceneApi: SceneApi) {
  return ceilingHeightRange(n, sceneApi.nodes(), CEILING_HANDLE_MIN_HEIGHT)
}

function ceilingPolygonCenter(n: CeilingNodeType): [number, number] {
  const polygon = n.polygon ?? []
  if (polygon.length === 0) return [0, 0]
  let cx = 0
  let cz = 0
  for (const [x, z] of polygon) {
    cx += x
    cz += z
  }
  return [cx / polygon.length, cz / polygon.length]
}

function ceilingElevationGuideSource(n: CeilingNodeType) {
  return {
    nodeId: n.id,
    levelId: n.parentId,
    anchor: ceilingPolygonCenter(n),
  }
}

// Ceiling height arrow — vertical chevron at the polygon centroid,
// hovering just above the ceiling plane. Drags the `height` field
// (the Y position of the ceiling surface). `anchor: 'min'` so dragging
// the cursor upward grows the value directly. Live override + commit
// flow comes from the shared registry arrow pipeline.
//
// `currentValue` resolves through `resolveCeilingHeight`, and `apply`
// always writes `height` — so dragging a follows-mode ceiling converts
// it to an explicit custom height, mirroring the wall top-drag.
//
// The placement Y is in *mesh-local* coords. CeilingSystem already
// parks `mesh.position.y = resolved height - 0.01`, so the local Y is
// just the offset above that plane (NOT `height + offset` — that
// would double-add the height and push the arrow off-screen).
function ceilingHeightHandle(): HandleDescriptor<CeilingNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    min: (n, sceneApi) => ceilingHeightBounds(n, sceneApi).min,
    max: (n, sceneApi) => ceilingHeightBounds(n, sceneApi).max,
    currentValue: (n) => resolveCeilingHeight(n, useScene.getState().nodes),
    magneticSnap: (n, newValue, sceneApi) =>
      resolveStructuralElevationSnap(ceilingElevationGuideSource(n), newValue, sceneApi.nodes()),
    onDrag: (n, sceneApi) =>
      publishStructuralElevationGuide(
        ceilingElevationGuideSource(n),
        resolveCeilingHeight(n, sceneApi.nodes()),
        sceneApi.nodes(),
      ),
    onDragEnd: (n) => clearStructuralElevationGuide(n.id),
    apply: (_n, newValue) => ({ height: newValue }),
    placement: {
      position: (n) => {
        const [cx, cz] = ceilingPolygonCenter(n)
        return [cx, HEIGHT_HANDLE_OFFSET, cz]
      },
    },
  }
}

// Handles stand in the ceiling's own frame, which is parked at its height: its plane is local 0.
const CEILING_PLANE = 0

function ceilingHandles(
  node: CeilingNodeType,
  sceneApi?: SceneApi,
): HandleDescriptor<CeilingNodeType>[] {
  return [
    // Under a room given its own height the ceiling has none of its own to drag.
    ...(ceilingRoomTop(node, sceneApi?.nodes() ?? {}) === undefined ? [ceilingHeightHandle()] : []),
    ...polygonPointHandles(node, 'polygon', node.polygon, CEILING_PLANE),
    ...surfaceHoleHandles(node, CEILING_PLANE, sceneApi),
  ]
}

export const ceilingEditContribution: NodeEditContribution<typeof CeilingNode> = {
  snapProfile: 'structural',
  extensions: {
    [DRAFTING_SURFACE_EXTENSION_KEY]: {
      kind: 'ceiling',
      raycast: 'underside',
    } satisfies DraftingSurfaceExtension,
    'pascal:editor/floorplan': {
      selectionCounterparts: sameOutlineSurfaceCounterparts,
    } satisfies FloorplanNodeExtension,
    [PANEL_MODEL_EXTENSION]: ceilingPanelModel,
  },
  capabilities: {
    paint: ceilingPaint,
  },
  parametrics: ceilingParametrics,
  handles: ceilingHandles,
  quickActions: ({ node }) => surfaceHoleActions(node),
  quickActionNodeScope: 'self',
  placement: {
    family: 'draw-area',
    options: { holes: true, elevation: 'ceiling' },
    placedFields: () => ({}),
  },
  floorplanDependsOnSiblings: true,
}
