'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type CanonicalHandleDescriptor,
  createSceneApi,
  type HandleDragModifiers,
  linkPorts,
  nodeRegistry,
  portDistributionRole,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { memo, type PointerEvent as ReactPointerEvent, useMemo, useState } from 'react'
import { createEditorApi } from '../../lib/editor-api'
import { clientToPlan } from '../../lib/floorplan/plan-coords'
import {
  planAnglePivot,
  planHandleFrames,
  planPointOf,
  projectPlanHandle,
  startPlanHandleDrag,
} from '../../lib/floorplan/plan-handle-drag'
import { withGizmoHandles } from '../../lib/gizmo-handles'
import { isHistoryShortcut } from '../../lib/history'
import { movingNodeOf } from '../../lib/interaction/scope'
import { deleteHandleListPoint } from '../../lib/polygon-point-handles'
import { runGesture } from '../../lib/run-gesture'
import { sfxEmitter } from '../../lib/sfx-bus'
import useEditor from '../../store/use-editor'
import useInteractionScope, {
  useEndpointReshape,
  useIsCurveReshape,
  useMovingNode,
} from '../../store/use-interaction-scope'
import { isViewVisible, VIEW_2D } from '../../store/view-layout'
import { createAngleSweep, resolveAngleDelta } from '../editor/handles/descriptor-drag'
import { swallowNextClick } from '../editor/handles/use-handle-drag'
import { suppressBoxSelectForPointer } from '../tools/select/box-select-state'
import { PortEndChip } from '../ui/panels/port-link-controls'
import { useFloorplanRender } from './floorplan-render-context'
import {
  MOVE_DOT_RADIUS,
  moveArrowPath,
  PLAN_HANDLE_FILL,
  PLAN_HANDLE_HOVER_FILL,
  rotateArrowPaths,
} from './renderers/floorplan-handle-glyphs'
import { RotationAngleOverlay } from './renderers/floorplan-registry-layer'

type RotationOverlay = Parameters<typeof RotationAngleOverlay>[0]['overlay']

/**
 * Kinds that still draw their own plan handles (`floorplanAffordances`) keep
 * them until they migrate; every other kind's handles come from its
 * descriptors here.
 */
export function servesPlanHandles(node: AnyNode): boolean {
  const affordances = nodeRegistry.get(node.type)?.floorplanAffordances
  return !affordances || Object.keys(affordances).length === 0
}

/**
 * The descriptors one selected node shows in plan, gizmo included. Latch
 * groups stay a 3D affordance; in a multi-selection the gizmo's move point
 * gives way to the group's body drag.
 */
export function planHandleDescriptors(
  node: AnyNode,
  multiSelection: boolean,
): CanonicalHandleDescriptor[] {
  const def = nodeRegistry.get(node.type)
  if (!def || !servesPlanHandles(node)) return []
  const scene = createSceneApi(useScene)
  const declared = def.handles
    ? typeof def.handles === 'function'
      ? (def.handles(node as never, scene, { subId: null }) as CanonicalHandleDescriptor[])
      : (def.handles as CanonicalHandleDescriptor[])
    : []
  return withGizmoHandles(node, declared).filter((descriptor) => {
    if (descriptor.kind === 'action' && descriptor.group) return false
    if (descriptor.kind === 'extent' && descriptor.latchGroup) return false
    if (descriptor.kind === 'point' && descriptor.mover && multiSelection) return false
    return true
  })
}

function modifiersOf(event: { altKey: boolean; shiftKey: boolean }): HandleDragModifiers {
  return { altKey: event.altKey, shiftKey: event.shiftKey }
}

/**
 * The floor plan's handle layer: draws every selected node's canonical
 * descriptors through their plan projection, in the plan handle look, and
 * drags them through the same handle runner as the 3D rig.
 */
export const FloorplanHandleLayer = memo(function FloorplanHandleLayer() {
  const selectedIds = useViewer((s) => s.selection.selectedIds)
  const levelId = useViewer((s) => s.selection.levelId)
  const movingNode = useMovingNode()
  const mode = useEditor((s) => s.mode)
  const visible = useEditor((s) => isViewVisible(s, VIEW_2D))
  const endpointReshape = useEndpointReshape()
  const curveReshape = useIsCurveReshape()
  const drawingHole = useInteractionScope(
    (s) => s.scope.kind === 'reshaping' && s.scope.reshape === 'hole' && s.scope.holeIndex === -1,
  )
  const [rotation, setRotation] = useState<RotationOverlay | null>(null)
  const render = useFloorplanRender()
  if (drawingHole || !visible || movingNode || mode === 'delete' || endpointReshape || curveReshape)
    return null
  return (
    <g data-floorplan-handle-layer="">
      {selectedIds.map((id) => (
        <NodePlanHandles
          key={id}
          levelId={levelId}
          multiSelection={selectedIds.length > 1}
          nodeId={id as AnyNodeId}
          onRotation={setRotation}
        />
      ))}
      {rotation && render ? (
        <RotationAngleOverlay
          overlay={rotation}
          palette={render.palette}
          sceneRotationDeg={render.sceneRotationDeg}
        />
      ) : null}
    </g>
  )
})

function NodePlanHandles({
  nodeId,
  levelId,
  multiSelection,
  onRotation,
}: {
  nodeId: AnyNodeId
  levelId: string | null
  multiSelection: boolean
  onRotation: (overlay: RotationOverlay | null) => void
}) {
  const raw = useScene((s) => s.nodes[nodeId])
  const override = useLiveNodeOverrides((s) => s.overrides.get(nodeId))
  const transform = useLiveTransforms((s) => s.transforms.get(nodeId))
  const render = useFloorplanRender()
  const [hovered, setHovered] = useState<number | null>(null)
  const [active, setActive] = useState<number | null>(null)
  const node = useMemo(
    () => (raw && override ? ({ ...raw, ...override } as AnyNode) : raw),
    [raw, override],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: a live transform moves the frames.
  const handles = useMemo(() => {
    if (!node) return []
    const scene = createSceneApi(useScene)
    const frames = planHandleFrames(node, levelId)
    return planHandleDescriptors(node, multiSelection).flatMap((descriptor, index) => {
      const projection = projectPlanHandle(descriptor, node, scene, frames.node)
      if (!projection.enabled) return []
      const pivot =
        descriptor.kind === 'angle' ? planAnglePivot(descriptor, node, scene, frames.node) : null
      return [{ descriptor, index, projection, pivot }]
    })
  }, [node, levelId, multiSelection, transform])
  if (
    !node ||
    !render ||
    (handles.length === 0 &&
      (portDistributionRole(node) ?? nodeRegistry.get(node.type)?.distributionRole) !== 'run')
  )
    return null

  const press = (
    descriptor: CanonicalHandleDescriptor,
    index: number,
    pivot: readonly [number, number] | null,
    event: ReactPointerEvent<SVGElement>,
  ) => {
    if (event.button !== 0) return
    const planPoint = clientToPlan(event.clientX, event.clientY)
    if (!planPoint) return
    event.preventDefault()
    event.stopPropagation()
    suppressBoxSelectForPointer(event)
    sfxEmitter.emit('sfx:item-pick')
    if (descriptor.kind === 'action' || (descriptor.kind === 'point' && descriptor.mover)) {
      engage(descriptor, node, event)
      return
    }
    let done = false
    const cleanup = () => {
      if (done) return
      done = true
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey, true)
      useViewer.getState().setInputDragging(false)
      setActive(null)
      onRotation(null)
    }
    const gesture = startPlanHandleDrag({
      descriptor,
      nodeId,
      levelId,
      planPoint,
      modifiers: modifiersOf(event),
      onEnd: cleanup,
    })
    if (!gesture) return
    const sweep =
      descriptor.kind === 'angle' && descriptor.shape === 'rotate' && pivot
        ? createAngleSweep(descriptor, Math.atan2(planPoint[1] - pivot[1], planPoint[0] - pivot[0]))
        : null
    const onMove = (moveEvent: PointerEvent) => {
      const point = clientToPlan(moveEvent.clientX, moveEvent.clientY)
      if (!point) return
      gesture.preview({ planPoint: point, modifiers: modifiersOf(moveEvent) })
      if (sweep && pivot && descriptor.kind === 'angle') {
        const start = Math.atan2(planPoint[1] - pivot[1], planPoint[0] - pivot[0])
        const delta = resolveAngleDelta(
          descriptor,
          sweep(Math.atan2(point[1] - pivot[1], point[0] - pivot[0])),
          moveEvent.altKey,
        )
        const radius = Math.max(
          Math.hypot(planPoint[0] - pivot[0], planPoint[1] - pivot[1]) * 0.72,
          0.25,
        )
        onRotation(
          Math.abs(delta) < 0.0087
            ? null
            : {
                pivot: [pivot[0], pivot[1]],
                startAngle: start,
                endAngle: start + delta,
                radius,
                sweep: Math.abs(delta),
              },
        )
      }
    }
    const onUp = () => {
      swallowNextClick()
      sfxEmitter.emit('sfx:item-place')
      gesture.commit()
    }
    const onCancel = () => gesture.cancel('cancel')
    const onKey = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape' && !isHistoryShortcut(keyEvent)) return
      if (isTypingTarget(keyEvent.target)) return
      keyEvent.preventDefault()
      keyEvent.stopPropagation()
      onCancel()
    }
    useViewer.getState().setInputDragging(true)
    setActive(index)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
  }

  return (
    <g data-node-id={nodeId}>
      {!multiSelection &&
        (portDistributionRole(node) ?? nodeRegistry.get(node.type)?.distributionRole) === 'run' &&
        (linkPorts(node) ?? []).map((port) => {
          const [x, y] = planPointOf(port.position, planHandleFrames(node, levelId).parent)
          return (
            <g
              key={port.id}
              transform={`translate(${x} ${y}) rotate(${-render.sceneRotationDeg}) scale(${render.unitsPerPixel})`}
            >
              <foreignObject x={-30} y={-36} width={90} height={28} style={{ overflow: 'visible' }}>
                <PortEndChip node={node} port={port.id} />
              </foreignObject>
            </g>
          )
        })}
      {handles.map(({ descriptor, index, projection, pivot }) => {
        const highlight = hovered === index || active === index
        const common = {
          onDoubleClick: (event: { stopPropagation(): void }) => {
            if (descriptor.kind !== 'point' || !descriptor.list) return
            event.stopPropagation()
            runGesture<void>(
              {
                begin() {},
                preview: () => ({}),
                cancel() {},
                commit: () =>
                  deleteHandleListPoint(node, descriptor.list!, createSceneApi(useScene)),
              },
              { kind: 'handle-delete-point' },
            ).commit()
          },
          onPointerDown: (event: ReactPointerEvent<SVGElement>) =>
            press(descriptor, index, pivot, event),
          onPointerEnter: () => setHovered(index),
          onPointerLeave: () => setHovered((current) => (current === index ? null : current)),
          onClick: (event: { stopPropagation(): void }) => event.stopPropagation(),
        }
        const [x, y] = projection.position
        if (descriptor.kind === 'extent' && projection.axis) {
          const angle =
            Math.atan2(projection.axis[1], projection.axis[0]) +
            (descriptor.direction === -1 ? Math.PI : 0)
          const d = moveArrowPath()
          return (
            <g key={index} transform={`translate(${x} ${y}) rotate(${(angle * 180) / Math.PI})`}>
              <path
                d={d}
                fill={highlight ? PLAN_HANDLE_HOVER_FILL : PLAN_HANDLE_FILL}
                pointerEvents="none"
              />
              <path
                d={d}
                fill="transparent"
                pointerEvents="fill"
                style={{ cursor: 'ew-resize' }}
                {...common}
              />
            </g>
          )
        }
        if (descriptor.kind === 'angle') {
          const radial = pivot ? Math.atan2(y - pivot[1], x - pivot[0]) : 0
          if (descriptor.shape !== 'rotate') {
            const d = moveArrowPath()
            const tangent = radial + Math.PI / 2
            return (
              <g
                key={index}
                transform={`translate(${x} ${y}) rotate(${(tangent * 180) / Math.PI})`}
              >
                <path
                  d={d}
                  fill={highlight ? PLAN_HANDLE_HOVER_FILL : PLAN_HANDLE_FILL}
                  pointerEvents="none"
                />
                <path
                  d={d}
                  fill="transparent"
                  pointerEvents="fill"
                  style={{ cursor: 'grab' }}
                  {...common}
                />
              </g>
            )
          }
          const { arc, heads } = rotateArrowPaths()
          const fill = highlight ? PLAN_HANDLE_HOVER_FILL : PLAN_HANDLE_FILL
          return (
            <g key={index} transform={`translate(${x} ${y}) rotate(${(radial * 180) / Math.PI})`}>
              <path
                d={arc}
                fill="none"
                pointerEvents="none"
                stroke={fill}
                strokeLinecap="round"
                strokeWidth={highlight ? 2.4 : 1.8}
                vectorEffect="non-scaling-stroke"
              />
              <path d={heads[0]} fill={fill} pointerEvents="none" />
              <path d={heads[1]} fill={fill} pointerEvents="none" />
              <path
                d={arc}
                fill="none"
                pointerEvents="stroke"
                stroke="transparent"
                strokeWidth={0.06}
                style={{ cursor: 'grab' }}
                {...common}
              />
              <path
                d={`${heads[0]} ${heads[1]}`}
                fill="transparent"
                pointerEvents="fill"
                style={{ cursor: 'grab' }}
                {...common}
              />
            </g>
          )
        }
        // Points and actions: the plan move dot.
        const palette = render.palette
        const radius = highlight ? MOVE_DOT_RADIUS.hover : MOVE_DOT_RADIUS.base
        return (
          <g key={index} {...common} style={{ cursor: 'move' }}>
            <circle
              cx={x}
              cy={y}
              fill={palette.endpointHandleFill}
              fillOpacity={0.96}
              r={radius}
              stroke={highlight ? palette.endpointHandleHoverStroke : palette.endpointHandleStroke}
              strokeWidth={highlight ? 0.03 : 0.005}
            />
            <circle
              cx={x}
              cy={y}
              fill={palette.endpointHandleStroke}
              pointerEvents="none"
              r={MOVE_DOT_RADIUS.dot}
            />
          </g>
        )
      })}
    </g>
  )
}

/**
 * Presses that hand off rather than drag: an action runs its verb as one
 * gesture; the gizmo's move point hands the node to the registry mover in the
 * plan, press-drag-release, exactly as a body drag does.
 */
function engage(
  descriptor: CanonicalHandleDescriptor,
  node: AnyNode,
  event: ReactPointerEvent<SVGElement>,
) {
  swallowNextClick()
  if (descriptor.kind === 'action') {
    runGesture<void>(
      {
        begin: () => {},
        preview: () => ({}),
        cancel: () => {},
        commit: () =>
          descriptor.onActivate?.(node as never, createSceneApi(useScene), createEditorApi()),
      },
      { kind: 'handle-action' },
    ).commit()
  } else {
    createEditorApi().engageMoveDrag(node)
  }
  if (!movingNodeOf(useInteractionScope.getState().scope)) return
  useEditor.getState().setMovingNodeOrigin('2d')
  // The mover reads its first position from a pointer move, as after a body drag.
  const { clientX, clientY, pointerId, pointerType } = event
  requestAnimationFrame(() =>
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        buttons: 1,
        clientX,
        clientY,
        pointerId,
        pointerType,
      }),
    ),
  )
}
