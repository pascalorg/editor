import {
  type BeamNode as BeamNodeType,
  beamPlan,
  beamTopElevation,
  type CanonicalHandleDescriptor as HandleDescriptor,
  type SceneApi,
} from '@pascal-app/core'

import {
  clearStructuralElevationGuide,
  drawingPointSnapper,
  FLOORPLAN_NODE_EXTENSION_KEY,
  type FloorplanNodeExtension,
  PANEL_MODEL_EXTENSION,
  publishStructuralElevationGuide,
  resolveStructuralElevationSnap,
  useEditor,
} from '@pascal-app/editor'

import { useViewer } from '@pascal-app/viewer'
import type { NodeEditContribution } from '../definition-contributions'
import { beamToolOptions } from './draft-settings'
import { draftBeam } from './drafting'
import { beamPanelModel } from './panel-model'
import { beamParametrics } from './parametrics'
import type { BeamNode } from './schema'

const INCH = 0.0254

/** Where a beam's top is in the live scene (a descriptor may run before the scene has a level). */
function topOf(beam: BeamNodeType, sceneApi?: SceneApi): number {
  return beamTopElevation(sceneApi?.nodes() ?? {}, beam)
}

function midFrame(beam: BeamNodeType) {
  const plan = beamPlan(beam)
  return {
    mid: [(plan.start[0] + plan.end[0]) / 2, (plan.start[1] + plan.end[1]) / 2] as const,
    normal: plan.normal,
  }
}

/** The beam's top, as the elevation guides read a structural datum. */
function guideSource(beam: BeamNodeType) {
  const { mid } = midFrame(beam)
  return { nodeId: beam.id, levelId: beam.parentId, anchor: mid }
}

function beamEndpoint(
  node: BeamNodeType,
  endpoint: 'start' | 'end',
): HandleDescriptor<BeamNodeType> {
  const snap = drawingPointSnapper(node)
  return {
    kind: 'point',
    field: endpoint,
    endpoint,
    placement: { position: (n, scene) => [n[endpoint][0], topOf(n, scene), n[endpoint][1]] },
    apply: (initial, point, _scene, modifiers) => {
      const other = initial[endpoint === 'start' ? 'end' : 'start']
      const next = snap([point[0], point[2]], modifiers?.altKey ?? false, other)
      return Math.hypot(next[0] - other[0], next[1] - other[1]) < 0.05 ? {} : { [endpoint]: next }
    },
  }
}

/**
 * The beam's top, dragged up and down: it stores the top it lands on, caught by the levels'
 * structural heights (a ceiling plane, a slab top) and otherwise to the half inch (the centimetre
 * on a metric plan).
 */
function beamTopHandle(current: number): HandleDescriptor<BeamNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    shape: 'tracker',
    currentValue: () => current,
    magneticSnap: (n, value, sceneApi) => {
      const snapped = resolveStructuralElevationSnap(guideSource(n), value, sceneApi.nodes())
      if (snapped !== value) return snapped
      const step = useViewer.getState().unit === 'imperial' ? INCH / 2 : 0.01
      return Math.round(value / step) * step
    },
    onDrag: (n, sceneApi) =>
      publishStructuralElevationGuide(guideSource(n), topOf(n, sceneApi), sceneApi.nodes()),
    onDragEnd: (n) => clearStructuralElevationGuide(n.id),
    apply: (_n, top) => ({ topElevation: top }),
    placement: {
      position: (n, sceneApi) => {
        const { mid } = midFrame(n)
        return [mid[0], topOf(n, sceneApi), mid[1]]
      },
    },
  }
}

const beamHandles = (node: BeamNodeType, sceneApi?: SceneApi): HandleDescriptor<BeamNodeType>[] => [
  beamEndpoint(node, 'start'),
  beamEndpoint(node, 'end'),
  beamTopHandle(topOf(node, sceneApi)),
]

export const beamEditContribution: NodeEditContribution<typeof BeamNode> = {
  drawingSnap: 'segment',
  snapProfile: 'structural',
  preview: () => import('./preview'),
  extensions: {
    [FLOORPLAN_NODE_EXTENSION_KEY]: {
      // A beam crosses rooms: a plan click on it picks the beam, not the room.
      planHitSelectsNode: true,
    } satisfies FloorplanNodeExtension,
    [PANEL_MODEL_EXTENSION]: beamPanelModel,
  },
  parametrics: beamParametrics,
  handles: beamHandles,
  placement: {
    family: 'draw-along-path',
    options: { ends: 'free', vertical: false, closable: false, single: false },
    placedFields: (node, context) => ({
      ...draftBeam(
        node.start,
        node.end,
        node.parentId!,
        context?.nodes ?? {},
        undefined,
        useEditor.getState().toolDefaults.beam,
      ),
      id: node.id,
    }),
  },
  toolOptions: beamToolOptions,
}
