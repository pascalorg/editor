import {
  type AnyNodeId,
  type FenceNode as FenceNodeType,
  getFenceCenterlineFrameAt,
  getFenceControlHandle,
  getFenceSpanMode,
  type CanonicalHandleDescriptor as HandleDescriptor,
  isSplineFence,
  type SceneApi,
  TUNING,
} from '@pascal-app/core'
import {
  carriedEdit,
  clearStructuralElevationGuide,
  DRAWING_OUTLINE_EXTENSION_KEY,
  DRAWING_STROKE_EXTENSION_KEY,
  type DrawingOutlineExtension,
  type DrawingStrokeExtension,
  getSegmentGridStep,
  lineFollowing,
  linesMeeting,
  PANEL_MODEL_EXTENSION,
  type PathPointHandlesOptions,
  pathPointHandles,
  publishStructuralElevationGuide,
  resolveStructuralElevationSnap,
  sameCorner,
  snapScalarToGrid,
  useEditor,
} from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { handleEdit, type NodeUpdates, nowhere } from '../shared/handle-edit'
import { bendHandle, type LineBody, thicknessHandles } from '../shared/line-handles'
import { carryFenceFeatures } from './carry'
import { fenceBaseElevation } from './definition.render'
import { draftFence, planDrawnFence } from './drafting'
import { freehandFence } from './freehand'
import { fenceMoveHandle } from './move'
import { fencePaint } from './paint'
import { fencePanelModel } from './panel-model'
import { fenceParametrics } from './parametrics'
import type { FenceNode } from './schema'

const isFreehand = () => useEditor.getState().getContinuation('fence') === 'freehand'

const SIDE_HANDLE_OFFSET = 0.27

const SIDE_HANDLE_MIN_OFFSET = 0.33

const SIDE_HANDLE_TOP_INSET = 0.08

const SIDE_HANDLE_MIN_HEIGHT = 0.4

const HEIGHT_HANDLE_OFFSET = 0.45

const MIN_FENCE_HEIGHT = 0.3

const MIN_FENCE_THICKNESS = 0.03

const TANGENT_HANDLE_ARM_SCALE = 3

function fenceMidpointFrame(n: FenceNodeType): {
  midX: number
  midZ: number
  normalX: number
  normalZ: number
} {
  const dx = n.end[0] - n.start[0]
  const dz = n.end[1] - n.start[1]
  const len = Math.max(Math.hypot(dx, dz), 1e-6)
  return {
    midX: (n.start[0] + n.end[0]) / 2,
    midZ: (n.start[1] + n.end[1]) / 2,
    normalX: -dz / len,
    normalZ: dx / len,
  }
}

function fenceElevationGuideSource(n: FenceNodeType) {
  const { midX, midZ } = fenceMidpointFrame(n)
  return {
    nodeId: n.id,
    levelId: n.parentId,
    anchor: [midX, midZ] as const,
  }
}

// Side-move arrows in 3D: click hands the fence to its move tool. On the plan,
// `buildFenceFloorplan` draws the perpendicular `move-arrow` chevrons directly.
function fenceSideMoveHandle(side: 'front' | 'back'): HandleDescriptor<FenceNodeType> {
  const sign = side === 'front' ? 1 : -1
  return {
    kind: 'action',
    planProjection: 'omit',
    onActivate: (node, _scene, editor) => editor.engageMove(node),
    placement: {
      position: (n, sceneApi) => {
        const { midX, midZ, normalX, normalZ } = fenceMidpointFrame(n)
        const offset = Math.max(
          (n.thickness ?? 0.1) / 2 + SIDE_HANDLE_OFFSET,
          SIDE_HANDLE_MIN_OFFSET,
        )
        const h = n.height ?? 1.8
        const handleY =
          fenceBaseElevation(n, sceneApi, [midX, midZ]) +
          Math.max(h - SIDE_HANDLE_TOP_INSET, SIDE_HANDLE_MIN_HEIGHT)
        return [midX + sign * normalX * offset, handleY, midZ + sign * normalZ * offset]
      },
      rotationY: (n) => {
        const { normalX, normalZ } = fenceMidpointFrame(n)
        return Math.atan2(-sign * normalZ, sign * normalX)
      },
    },
    cursor: 'ew-resize',
  }
}

function fenceHeightHandle(): HandleDescriptor<FenceNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    min: MIN_FENCE_HEIGHT,
    measureLabel: 'height',
    currentValue: (n) => n.height ?? 1.8,
    apply: (_n, newHeight) => ({ height: newHeight }),
    placement: {
      position: (n, sceneApi) => {
        const { midX, midZ } = fenceMidpointFrame(n)
        return [
          midX,
          fenceBaseElevation(n, sceneApi, [midX, midZ]) + (n.height ?? 1.8) + HEIGHT_HANDLE_OFFSET,
          midZ,
        ]
      },
      rotationY: (n) => {
        const { normalX, normalZ } = fenceMidpointFrame(n)
        return Math.atan2(-normalZ, normalX)
      },
    },
  }
}

function fenceElevationHandle(currentBase: number): HandleDescriptor<FenceNodeType> {
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    shape: 'tracker',
    gridSnap: true,
    currentValue: () => currentBase,
    magneticSnap: (n, newValue, sceneApi) =>
      resolveStructuralElevationSnap(fenceElevationGuideSource(n), newValue, sceneApi.nodes()),
    onDrag: (n, sceneApi) =>
      publishStructuralElevationGuide(
        fenceElevationGuideSource(n),
        fenceBaseElevation(n, sceneApi),
        sceneApi.nodes(),
      ),
    onDragEnd: (n) => clearStructuralElevationGuide(n.id),
    apply: (initial, newBase, sceneApi) => {
      const { midX, midZ } = fenceMidpointFrame(initial)
      const supportBase = fenceBaseElevation({ ...initial, supportOffset: undefined }, sceneApi, [
        midX,
        midZ,
      ])
      const nextOffset = newBase - supportBase
      return {
        supportOffset: Math.abs(nextOffset) < 1e-6 ? undefined : nextOffset,
      }
    },
    placement: {
      position: (n, sceneApi) => {
        const { midX, midZ } = fenceMidpointFrame(n)
        return [midX, fenceBaseElevation(n, sceneApi, [midX, midZ]), midZ]
      },
    },
  }
}

/** Halfway up: its foot and its top have handles of their own. */
const body: LineBody<FenceNodeType> = {
  place: (n, [x, z], scene) => [x, fenceBaseElevation(n, scene, [x, z]), z],
  middle: (n) => (n.height ?? 1.8) / 2,
}

const planFence = (n: FenceNodeType, data: Partial<FenceNodeType>, scene: SceneApi) => {
  const { update, refusal } = carriedEdit([{ id: n.id as AnyNodeId, data }], scene.nodes())
  return handleEdit(update, [], refusal)
}

/** A fence's points: what ends where one of its ends does comes along, with its gates and passages. */
const fencePoints: PathPointHandlesOptions<FenceNodeType> = {
  place: body.place,
  measureAt: (n, scene) => fenceBaseElevation(n, scene, n.start) + (n.height ?? 1.8) + 0.3,
  joined: (n, end, nodes) => linesMeeting(n, [n[end]], nodes),
  plan: (n, patch, scene, { end, detached }) => {
    const nodes = scene.nodes()
    const { path } = patch
    const data = path ? { ...patch, start: path[0]!, end: path.at(-1)! } : patch
    const to = end && data[end]
    const joined = to && !detached ? linesMeeting(n, [n[end]], nodes) : []
    const moved: NodeUpdates = [{ id: n.id as AnyNodeId, data }]
    for (const other of joined) {
      const line = lineFollowing(other, (at) => (sameCorner(at, n[end!]) ? to! : at))
      if (!line) return nowhere
      moved.push({ id: other.id as AnyNodeId, data: line })
    }
    const { update, refusal } = carriedEdit(moved, nodes)
    return handleEdit(update, [], refusal)
  },
}

/** The curve through a point, by the arms on both its sides. */
function fenceTangentHandles(fence: FenceNodeType): HandleDescriptor<FenceNodeType>[] {
  return fence.path!.flatMap((_, index) =>
    ([1, -1] as const).flatMap((side): HandleDescriptor<FenceNodeType>[] => {
      const span = side > 0 ? index : index - 1
      if (span < 0 || span > fence.path!.length - 2) return []
      if (getFenceSpanMode(fence.path!, fence.tangents, fence.spanModes, span) !== 'curve')
        return []
      return [
        {
          kind: 'point',
          role: 'quiet',
          field: `tangents.${index}.${side > 0 ? 'out' : 'in'}`,
          placement: {
            position: (n, scene) => {
              const at = n.path![index]!
              const arm = getFenceControlHandle(n.path!, n.tangents, index)
              const reach = side * TANGENT_HANDLE_ARM_SCALE
              const foot = body.place(n, at, scene)
              return [foot[0] + arm.x * reach, foot[1], foot[2] + arm.y * reach]
            },
          },
          apply: (n, [x, , z], _scene, modifiers) => {
            const at = n.path![index]!
            const step = modifiers?.altKey ? 0 : getSegmentGridStep()
            const reach = side * TANGENT_HANDLE_ARM_SCALE
            const arm: [number, number] = [
              (snapScalarToGrid(x, step) - at[0]) / reach,
              (snapScalarToGrid(z, step) - at[1]) / reach,
            ]
            return {
              tangents: n.path!.map((_, i) => (i === index ? arm : (n.tangents?.[i] ?? null))),
            }
          },
          plan: planFence,
        },
      ]
    }),
  )
}

const fenceHandles = (
  node: FenceNodeType,
  sceneApi?: SceneApi,
): HandleDescriptor<FenceNodeType>[] => {
  const { midX, midZ } = fenceMidpointFrame(node)
  return [
    fenceMoveHandle(node),
    fenceElevationHandle(fenceBaseElevation(node, sceneApi, [midX, midZ])),
    fenceHeightHandle(),
    ...thicknessHandles({
      ...body,
      frameAt: getFenceCenterlineFrameAt,
      face: (n) => (n.thickness ?? 0.08) / 2,
      thickness: (n) => n.thickness ?? 0.08,
      min: MIN_FENCE_THICKNESS,
    }),
    ...(isSplineFence(node)
      ? [
          // The arms first: a point lies on top of the arm that reaches it.
          ...fenceTangentHandles(node),
          // Its arms and spans are counted by its points: none are added or taken away here.
          ...pathPointHandles(node, 'path', fencePoints).map(({ list, ...handle }) => handle),
        ]
      : [
          fenceSideMoveHandle('front'),
          fenceSideMoveHandle('back'),
          bendHandle(node, { ...body, plan: planFence }),
          ...pathPointHandles(node, ['start', 'end'], fencePoints),
        ]),
  ]
}

export const fenceEditContribution: NodeEditContribution<typeof FenceNode> = {
  snapProfile: 'structural',
  pointSnap: {
    own: {
      endpoint: TUNING.fence.corner,
      midpoint: 0,
      intersection: 0,
      wall: TUNING.fence.side,
    },
    others: { endpoint: TUNING.wall.join, midpoint: 0, intersection: 0, wall: TUNING.wall.join },
  },
  extensions: {
    [PANEL_MODEL_EXTENSION]: fencePanelModel,
    [DRAWING_OUTLINE_EXTENSION_KEY]: {
      outlines: [{ source: 'polygon' }, { source: 'line' }, { source: 'curve' }],
    } satisfies DrawingOutlineExtension,
    [DRAWING_STROKE_EXTENSION_KEY]: { recipe: freehandFence } satisfies DrawingStrokeExtension,
  },
  capabilities: {
    paint: fencePaint,
  },
  parametrics: fenceParametrics,
  carry: carryFenceFeatures,
  handles: fenceHandles,
  placement: {
    family: 'draw-along-path',
    options: { ends: 'free', vertical: false, closable: false, single: false },
    placedFields: (node, context) => draftFence(node, context?.nodes ?? {}),
    create: planDrawnFence,
  },
  preview: () => import('./preview'),
  // The one drawn by dragging is a stroke of its recipe, not an outline.
  toolReady: () => !isFreehand(),
  floorplanDependencies: (node) => (node.children ?? []) as AnyNodeId[],
  // Its gates and openings are drawn along it.
  floorplanAffectedIds: ({ node }) => (node as FenceNodeType).children as AnyNodeId[],
  toolHints: [
    { key: 'Left click', label: 'Set fence start / end' },
    {
      key: 'Esc',
      label: 'Cancel',
      visible: { subscribe: (onChange) => useEditor.subscribe(onChange), value: isFreehand },
    },
  ],
}
