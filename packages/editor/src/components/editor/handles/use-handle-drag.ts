'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type Cursor,
  createSceneApi,
  type HandleDragModifiers,
  useScene,
} from '@pascal-app/core'
import { useViewerEngine } from '@pascal-app/viewer'
import type { ViewerEngineContract } from '@pascal-app/viewer/engine'
import { flushSync, type ThreeEvent, useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import {
  type Camera,
  type Object3D,
  type Plane,
  type Ray,
  type Raycaster,
  Vector2,
  type Vector3,
} from 'three'
import { scopeMatcher } from '../../../lib/gesture-lifecycle'
import { handleDragFrame } from '../../../lib/handle-frame'
import { type HeldPress, holdPress, isPressHeld, pressTravel } from '../../../lib/held-press'
import { holdMovePress } from '../../../lib/placement-drag-release'
import { runGesture } from '../../../lib/run-gesture'
import { sfxEmitter } from '../../../lib/sfx-bus'
import { intersectSpatialDragPlane } from '../../../lib/spatial-drag-plane'
import { getSpatialPointerId } from '../../../lib/spatial-pointer-input'
import { swallowNextClick } from '../../../lib/swallow-click'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import { VIEW_3D } from '../../../store/view-layout'
import { suppressBoxSelectForPointer } from '../../tools/select/box-select-state'
import type { DraggedOutline, ShownPlan } from './descriptor-drag'
import { runHandleGesture } from './handle-gesture'

export type HandleDragControls = {
  onStart: (index: number, snapshot: AnyNode) => void
  onEnd: () => void
}

type IntersectPlane = (
  clientX: number,
  clientY: number,
  plane: Plane,
  target: Vector3,
) => Vector3 | null

type GetPointerRay = (clientX: number, clientY: number, target: Ray) => Ray

export type HandleDragStartContext = {
  event: ThreeEvent<PointerEvent>
  camera: Camera
  getPointerRay: GetPointerRay
  intersectPlane: IntersectPlane
  initialNode: AnyNode
  node: AnyNode
  nodeId: AnyNodeId
  rideObject: Object3D
  sceneApi: ReturnType<typeof createSceneApi>
}

export type HandleDragMoveContext = {
  event: PointerEvent
  modifiers: HandleDragModifiers
  getPointerRay: GetPointerRay
  intersectPlane: IntersectPlane
}

type HandleDragSession = {
  move: (context: HandleDragMoveContext) => Partial<AnyNode> | null
  related?: () => ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  /** The edit the latest input planned. */
  plan?: () => ShownPlan | null
  outline?: DraggedOutline
  commit?: (patch: Partial<AnyNode>) => void
  /** Whether someone else changed what is in hand since the press: the drag ends, and writes nothing. */
  changed?: () => boolean
  markDirty?: boolean
  onBegin?: () => void
  onCancel?: () => void
  onEnd?: () => void
  /** What is dragged is drawn from the press on, before any travel. */
  showsAtPress?: boolean
  overrideId?: AnyNodeId
}

type UseHandleDragArgs =
  | {
      kind: 'drag'
      cursor: Cursor
      dragControls: HandleDragControls
      handleIndex: number
      node: AnyNode
      onStart: (context: HandleDragStartContext) => HandleDragSession | null
      rideObject: Object3D
      setIsDragging: (dragging: boolean) => void
    }
  | {
      kind: 'tap'
      onTap: (event: ThreeEvent<PointerEvent>) => void
    }

export { swallowNextClick }

export function useHandleDrag(args: UseHandleDragArgs) {
  const { camera, raycaster, gl } = useThree()
  const engine = useViewerEngine()
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => () => dragCleanupRef.current?.(), [])

  return (event: ThreeEvent<PointerEvent>) =>
    startHandleDrag(args, event, { camera, raycaster, gl, engine }, dragCleanupRef)
}

type HandleDragThree = {
  engine?: Pick<ViewerEngineContract, 'requestFrame' | 'onFrame' | 'getFrameDemandState'> | null
  camera: Camera
  raycaster: Raycaster
  gl: { domElement: Pick<HTMLElement, 'getBoundingClientRect'> }
}

/**
 * One press on a handle: a tap, or a drag registered with the gesture
 * lifecycle owner (mode / level / selection change, its scope replaced, its
 * node deleted, any history command, unmount → cancel). Release commits; the
 * cleanup runs exactly once and in `finally`, so a throwing commit cannot
 * leave the drag live. Exported for tests; components use `useHandleDrag`.
 */
export function startHandleDrag(
  args: UseHandleDragArgs,
  event: ThreeEvent<PointerEvent>,
  { camera, raycaster, gl, engine }: HandleDragThree,
  dragCleanupRef: { current: (() => void) | null },
) {
  // Only the primary button starts a handle gesture — right/middle-drag
  // belongs to the camera, so let it propagate untouched.
  if (event.button !== 0) return
  event.stopPropagation()
  suppressBoxSelectForPointer(event)
  const spatialPointerId = getSpatialPointerId(event.nativeEvent)

  if (args.kind === 'tap') {
    sfxEmitter.emit('sfx:item-pick')
    document.body.style.cursor = ''
    runGesture<void>(
      {
        begin: () => {},
        preview: () => ({}),
        cancel: () => {},
        commit: () => args.onTap(event),
      },
      { kind: 'handle-action' },
    ).commit()
    if (isPressHeld(event)) return
    if (!spatialPointerId && useEditor.getState().placementDragMode) holdMovePress({ press: event })
    else
      holdPress({
        press: event,
        view: VIEW_3D,
        keepSelection: true,
        spatial: spatialPointerId ? { pointerId: spatialPointerId, onMove: () => {} } : null,
        onRelease: () => {},
        onCancel: () => {},
      })
    return
  }

  const { cursor, dragControls, handleIndex, node, setIsDragging } = args
  const spatialRay = spatialPointerId ? event.ray.clone() : null

  const ndc = new Vector2()
  const setPointerRay = (clientX: number, clientY: number) => {
    const rect = gl.domElement.getBoundingClientRect()
    ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    )
    raycaster.setFromCamera(ndc, camera)
  }
  const getPointerRay: GetPointerRay = (clientX, clientY, target) => {
    if (spatialRay) return target.copy(spatialRay)
    setPointerRay(clientX, clientY)
    return target.copy(raycaster.ray)
  }
  const intersectPlane: IntersectPlane = (clientX, clientY, plane, target) => {
    if (spatialRay) return intersectSpatialDragPlane(spatialRay, plane, target)
    setPointerRay(clientX, clientY)
    return raycaster.ray.intersectPlane(plane, target)
  }

  const nodeId = node.id as AnyNodeId
  const sceneApi = createSceneApi(useScene)
  const initialNode = (sceneApi.get(nodeId) ?? node) as AnyNode
  const session = args.onStart({
    event,
    camera,
    getPointerRay,
    intersectPlane,
    initialNode,
    node,
    nodeId,
    rideObject: handleDragFrame(nodeId),
    sceneApi,
  })
  if (!session) return

  const overrideId = session.overrideId ?? nodeId
  const scopeBefore = useInteractionScope.getState().scope
  document.body.style.cursor = cursor
  sfxEmitter.emit('sfx:item-pick')
  setIsDragging(true)
  dragControls.onStart(handleIndex, initialNode)
  session.onBegin?.()
  // The scope the handle's own callbacks began is the one whose loss cancels.
  const scopeAfter = useInteractionScope.getState().scope
  const nodeInScene = !!useScene.getState().nodes[nodeId]

  let done = false
  const cleanup = () => {
    if (done) return
    done = true
    held?.end()
    dragCleanupRef.current = null
    try {
      if (document.body.style.cursor === cursor) {
        document.body.style.cursor = ''
      }
      setIsDragging(false)
    } finally {
      try {
        session.onEnd?.()
      } finally {
        dragControls.onEnd()
      }
    }
  }

  let held: HeldPress | null = null
  const { altKey, shiftKey, ctrlKey, metaKey } = event.nativeEvent
  const gesture = runHandleGesture<PointerEvent>(
    {
      overrideId,
      move: (moveEvent) =>
        session.move({
          event: moveEvent,
          modifiers: {
            altKey: held?.alt ?? altKey,
            shiftKey: held?.shift ?? shiftKey,
            ctrlKey: moveEvent.ctrlKey ?? ctrlKey,
            metaKey: moveEvent.metaKey ?? metaKey,
          },
          getPointerRay,
          intersectPlane,
        }),
      commit: session.commit,
      related: session.related,
      plan: session.plan,
      outline: session.outline,
      changed: session.changed,
      onCancel: session.onCancel,
    },
    {
      nodeId,
      view: VIEW_3D,
      onEnd: cleanup,
      ownsScope:
        scopeAfter !== scopeBefore && scopeAfter.kind !== 'idle'
          ? scopeMatcher(scopeAfter)
          : undefined,
      stale: nodeInScene ? () => !useScene.getState().nodes[nodeId] : undefined,
    },
  )

  if (session.showsAtPress) gesture.preview(event.nativeEvent)
  // What shows from the press on stays there until it is really pulled.
  const pulled = session.showsAtPress ? pressTravel(event) : () => true

  if (!gesture.active) return
  dragCleanupRef.current = () => gesture.cancel('unmount')
  held = holdPress({
    press: event,
    view: VIEW_3D,
    keepSelection: true,
    // A second animation callback can run after the viewer has drawn the old pose.
    // Flush the scene before the island update so this frame sees the new pose.
    everyFrame:
      engine && !spatialPointerId && engine.getFrameDemandState().mode !== null
        ? (show) => {
            const stop = engine.onFrame('pre', () => {
              stop()
              flushSync(show)
            })
            engine.requestFrame('handle-drag')
            return stop
          }
        : true,
    spatial:
      spatialPointerId && spatialRay
        ? {
            pointerId: spatialPointerId,
            onMove: (ray) => {
              spatialRay.copy(ray)
              gesture.preview(
                new PointerEvent('pointermove', {
                  button: 0,
                  buttons: 1,
                  altKey: held?.alt,
                  pointerId: event.pointerId,
                  pointerType: 'xr',
                }),
              )
            },
          }
        : null,
    onMove: (moveEvent) => {
      if (pulled(moveEvent)) gesture.preview(moveEvent)
    },
    onRelease: () => gesture.commit(),
    onCancel: (reason) => gesture.cancel(reason),
  })
}
