'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type CanonicalHandleDescriptor,
  createSceneApi,
  type HandleDragModifiers,
  nodeRegistry,
  portDistributionRole,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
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
import { gripPart, heldGrip, spaceGrips } from '../../lib/grip-spacing'
import { doubleClickHandle } from '../../lib/handle-double-click'
import { type HeldPress, holdPress, pressTravel } from '../../lib/held-press'
import { movingNodeOf } from '../../lib/interaction/scope'
import { nodeWith } from '../../lib/node-with'
import { outlineOfHandles } from '../../lib/outline-refusal'
import { pressOf } from '../../lib/press'
import { runGesture } from '../../lib/run-gesture'
import { sfxEmitter } from '../../lib/sfx-bus'
import { swallowNextClick } from '../../lib/swallow-click'
import useEditor from '../../store/use-editor'
import { useHandleGroup } from '../../store/use-handle-group'
import { useRefusedOutline } from '../../store/use-handle-readout'
import useInteractionScope, {
  useDrawnHole,
  useEndpointReshape,
  useIsCurveReshape,
  useMovingNode,
} from '../../store/use-interaction-scope'
import { isViewVisible, VIEW_2D } from '../../store/view-layout'
import { createAngleSweep, resolveAngleDelta } from '../editor/handles/descriptor-drag'
import { HandleReadoutPlan } from '../editor/handles/handle-readout'
import { suppressBoxSelectForPointer } from '../tools/select/box-select-state'
import { PortEndChip, usePortChips } from '../ui/panels/port-link-controls'
import { useFloorplanRender } from './floorplan-render-context'
import {
  MOVE_DOT_RADIUS,
  moveArrowPath,
  PLAN_HANDLE_FILL,
  PLAN_HANDLE_HOVER_FILL,
  rotateArrowPaths,
} from './renderers/floorplan-handle-glyphs'
import { RotationAngleOverlay } from './renderers/floorplan-registry-layer'
import { ADDED_DOT_RADIUS, PlanPoint, RefusedOutline } from './renderers/plan-point'

type RotationOverlay = Parameters<typeof RotationAngleOverlay>[0]['overlay']

/**
 * Kinds that still draw their own plan handles (`floorplanAffordances`) keep
 * them until they migrate; every other kind's handles come from its
 * descriptors here.
 */
export function servesPlanHandles(node: AnyNode): boolean {
  const affordances = nodeRegistry.forNode(node)?.floorplanAffordances
  return !affordances || Object.keys(affordances).length === 0
}

/**
 * The descriptors one selected node shows in plan, gizmo included. A group
 * its inspector opened stands in for them, as in 3D; the groups a 3D cube
 * opens stay there. In a multi-selection the gizmo's move point gives way to
 * the group's body drag.
 */
export function planHandleDescriptors(
  node: AnyNode,
  multiSelection: boolean,
  openGroup: string | null = null,
  curving = false,
): CanonicalHandleDescriptor[] {
  const def = nodeRegistry.forNode(node)
  if (!def || !servesPlanHandles(node)) return []
  const scene = createSceneApi(useScene)
  const declared = def.handles
    ? typeof def.handles === 'function'
      ? (def.handles(node as never, scene, { subId: null }) as CanonicalHandleDescriptor[])
      : (def.handles as CanonicalHandleDescriptor[])
    : []
  return withGizmoHandles(node, declared).filter((descriptor) => {
    if (curving) return descriptor.kind === 'point' && descriptor.field === 'curveOffset'
    if (openGroup)
      return (
        (descriptor.kind === 'extent' || descriptor.kind === 'angle') &&
        descriptor.latchGroup === openGroup
      )
    if (descriptor.kind === 'action' && descriptor.group) return false
    if ((descriptor.kind === 'extent' || descriptor.kind === 'angle') && descriptor.latchGroup)
      return false
    if (descriptor.kind === 'point' && descriptor.mover && multiSelection) return false
    return true
  })
}

function modifiersOf(event: {
  altKey: boolean
  shiftKey: boolean
  ctrlKey?: boolean
  metaKey?: boolean
}): HandleDragModifiers {
  return {
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
  }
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
  const drawingHole = useDrawnHole()
  const [rotation, setRotation] = useState<RotationOverlay | null>(null)
  const render = useFloorplanRender()
  if (drawingHole || !visible || movingNode || mode === 'delete' || endpointReshape) return null
  return (
    <g data-floorplan-handle-layer="">
      {selectedIds.map((id) => (
        <NodePlanHandles
          curving={curveReshape}
          key={id}
          levelId={levelId}
          multiSelection={selectedIds.length > 1}
          nodeId={id as AnyNodeId}
          onRotation={setRotation}
        />
      ))}
      {render ? (
        <HandleReadoutPlan
          rotationDeg={render.sceneRotationDeg}
          toPlan={(id, at) => {
            const node = useScene.getState().nodes[id]
            return node ? planPointOf(at, planHandleFrames(node, levelId).parent) : [at[0], at[2]]
          }}
          unitsPerPixel={render.unitsPerPixel}
        />
      ) : null}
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

type PlanGrip = {
  descriptor: CanonicalHandleDescriptor
  projection: ReturnType<typeof projectPlanHandle>
}

/** How far each grip gives way in the plan, so that every one can be taken by its middle. */
export function spacePlanGrips(
  handles: readonly PlanGrip[],
  unitsPerPixel: number,
): (readonly [number, number])[] {
  const middle = [0, 1].map(
    (axis) =>
      handles.reduce((sum, { projection }) => sum + projection.position[axis]!, 0) / handles.length,
  )
  const order = handles
    .map(({ descriptor, projection }, index) => {
      const at = projection.position
      const off = at.map((value, axis) => value - middle[axis]!)
      const length = Math.hypot(off[0]!, off[1]!)
      const { axis } = projection
      const { role, rank } = gripPart(descriptor)
      const way =
        role === 'side'
          ? axis
          : axis
            ? axis.map((value) => value * (axis[0]! * off[0]! + axis[1]! * off[1]! < 0 ? -1 : 1))
            : length > 1e-6
              ? off.map((value) => value / length)
              : [0, 1]
      const reach = role === 'add' ? ADDED_DOT_RADIUS : MOVE_DOT_RADIUS.base
      return { index, at, rank, out: rank ? way : null, reach }
    })
    .sort((a, b) => a.rank - b.rank)
  const shifts = spaceGrips(order, ([x, y]) => ({
    x: x! / unitsPerPixel,
    y: y! / unitsPerPixel,
    scale: 1 / unitsPerPixel,
  }))
  const result: (readonly [number, number])[] = handles.map(() => [0, 0])
  for (const [k, { index, out }] of order.entries())
    if (out) result[index] = [out[0]! * shifts[k]!, out[1]! * shifts[k]!]
  return result
}

function NodePlanHandles({
  nodeId,
  levelId,
  multiSelection,
  curving,
  onRotation,
}: {
  nodeId: AnyNodeId
  levelId: string | null
  multiSelection: boolean
  curving: boolean
  onRotation: (overlay: RotationOverlay | null) => void
}) {
  const raw = useScene((s) => s.nodes[nodeId])
  const override = useLiveNodeOverrides((s) => s.overrides.get(nodeId))
  const transform = useLiveTransforms((s) => s.transforms.get(nodeId))
  const render = useFloorplanRender()
  const [hovered, setHovered] = useState<number | null>(null)
  const [active, setActive] = useState<number | null>(null)
  const openGroup = useHandleGroup((s) => (s.active?.nodeId === nodeId ? s.active.group : null))
  const refused = useRefusedOutline(nodeId)
  const chips = usePortChips(raw)
  const node = useMemo(
    () => (raw && (override || refused) ? nodeWith(raw, override, refused?.patch) : raw),
    [raw, override, refused],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: a live transform moves the frames.
  const handles = useMemo(() => {
    if (!node) return []
    const scene = createSceneApi(useScene)
    const frames = planHandleFrames(node, levelId)
    return planHandleDescriptors(node, multiSelection, openGroup, curving).flatMap(
      (descriptor, index) => {
        const projection = projectPlanHandle(descriptor, node, scene, frames.node)
        if (!projection.enabled) return []
        const pivot =
          descriptor.kind === 'angle' ? planAnglePivot(descriptor, node, scene, frames.node) : null
        return [{ descriptor, index, projection, pivot }]
      },
    )
  }, [node, levelId, multiSelection, transform, openGroup, curving])
  const unitsPerPixel = render?.unitsPerPixel ?? 0
  const [settled, setSettled] = useState<readonly (readonly [number, number])[]>([])
  const spaced = useMemo(
    () => (unitsPerPixel ? spacePlanGrips(handles, unitsPerPixel) : []),
    [handles, unitsPerPixel],
  )
  if (
    !node ||
    !render ||
    (handles.length === 0 &&
      (portDistributionRole(node) ?? nodeRegistry.forNode(node)?.distributionRole) !== 'run')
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
    let held: HeldPress | null = null
    const cleanup = () => {
      if (done) return
      done = true
      held?.end()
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
    // A point that is added stays in the middle of its side until it is really pulled.
    const pulled = gripPart(descriptor).role === 'add' ? pressTravel(event) : () => true
    const onMove = (moveEvent: PointerEvent) => {
      if (!pulled(moveEvent)) return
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
    setSettled(spaced)
    setActive(index)
    held = holdPress({
      press: event,
      view: VIEW_2D,
      onMove,
      onRelease: () => gesture.commit(),
      onCancel: (reason) => gesture.cancel(reason),
    })
  }

  // In hand, the corners stay; what would only clutter the drag goes, as in 3D.
  const held = active === null ? null : handles.findIndex(({ index }) => index === active)
  const heldAt = heldGrip(
    handles.map(({ descriptor }) => descriptor),
    held,
  )
  return (
    <g data-node-id={nodeId}>
      {refused && (
        <RefusedOutline
          points={outlineOfHandles(
            node,
            handles.map(({ descriptor }) => descriptor),
            createSceneApi(useScene),
            refused.field,
          ).map((point) => planPointOf(point, planHandleFrames(node, levelId).node))}
        />
      )}
      {!multiSelection &&
        chips.map((port) => {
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
      {handles.map(({ descriptor, index, projection, pivot }, order) => {
        const { role } = gripPart(descriptor)
        const highlight = held === null ? hovered === index : heldAt === order
        const adds = role === 'add'
        const away = held !== null && !highlight && (adds || role === 'side')
        const common = {
          onDoubleClick: (event: { stopPropagation(): void }) => {
            if (doubleClickHandle(node, descriptor)) event.stopPropagation()
          },
          onPointerDown: (event: ReactPointerEvent<SVGElement>) =>
            press(descriptor, index, pivot, event),
          onPointerEnter: () => setHovered(index),
          onPointerLeave: () => setHovered((current) => (current === index ? null : current)),
          onClick: (event: { stopPropagation(): void }) => event.stopPropagation(),
        }
        const [dx, dy] = (active === null ? spaced : settled)[order] ?? [0, 0]
        const x = projection.position[0] + dx
        const y = projection.position[1] + dy
        if (projection.axis && descriptor.kind !== 'angle') {
          const angle =
            Math.atan2(projection.axis[1], projection.axis[0]) +
            (descriptor.kind === 'extent' && descriptor.direction === -1 ? Math.PI : 0)
          const d = moveArrowPath()
          return (
            <g
              key={index}
              transform={`translate(${x} ${y}) rotate(${(angle * 180) / Math.PI})`}
              visibility={away ? 'hidden' : undefined}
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
                style={{
                  cursor: (descriptor.kind === 'action' && descriptor.cursor) || 'ew-resize',
                }}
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
        // What moves freely over the plan: the dot.
        return (
          <g
            key={index}
            {...common}
            style={{
              cursor: descriptor.kind === 'point' && descriptor.axis ? 'ew-resize' : 'move',
            }}
            visibility={away ? 'hidden' : undefined}
          >
            <PlanPoint
              adds={adds}
              held={held !== null && heldAt === order}
              highlight={highlight}
              quiet={role === 'quiet'}
              x={x}
              y={y}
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
  swallowNextClick(event)
  const editor = createEditorApi({ ...pressOf(event), pane: VIEW_2D })
  if (descriptor.kind === 'action') {
    runGesture<void>(
      {
        begin: () => {},
        preview: () => ({}),
        cancel: () => {},
        commit: () => descriptor.onActivate?.(node as never, createSceneApi(useScene), editor),
      },
      { kind: 'handle-action' },
    ).commit()
  } else {
    editor.engageMoveDrag(node)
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
