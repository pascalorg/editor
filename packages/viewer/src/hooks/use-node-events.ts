import {
  type AnyNode,
  type AnyNodeType,
  type EventSuffix,
  elementBaseKind,
  emitter,
  isGeneralElement,
  type NodeEvent,
  nodeRegistry,
  useScene,
} from '@pascal-app/core'
import type { ThreeEvent } from '@react-three/fiber'
import { Matrix4, Object3D, type Vector3 } from 'three'
import { refreshCompiledSource } from '../engine/compiler/stand-in'
import { resolveHitSubId } from '../lib/pointer-events'
import { selectionClickAllowed } from '../lib/pointer-gesture'
import useViewer, { isPartOfScene } from '../store/use-viewer'

// Derive `{ node, event }` per kind directly from the `AnyNode`
// discriminated union — no hand-maintained kind→type map. Adding a new
// kind to `AnyNode` automatically makes it valid here; removing one
// removes its overload. `Extract<AnyNode, { type: K }>` picks the node
// shape, `NodeEvent<T>` adapts the bus payload to that shape.
type NodeByKind<K extends AnyNodeType> = AnyNode & { type: K }

const inverseWorld = new Matrix4()

/**
 * Refresh a picked proxy through the compiler: updating its ancestors through Three
 * would invoke the stand-in's materializing override and create every other part.
 */
function localPoint(object: Object3D, point: Vector3): Vector3 {
  if (object.userData.compilerProxy) refreshCompiledSource(object)
  else Object3D.prototype.updateWorldMatrix.call(object, true, false)
  return point.clone().applyMatrix4(inverseWorld.copy(object.matrixWorld).invert())
}

export function createNodeEventHandlers<K extends AnyNodeType>(node: NodeByKind<K>, type: K) {
  const emit = (suffix: EventSuffix, e: ThreeEvent<PointerEvent>) => {
    // Three raycasts hidden meshes too. Respect the graph flag, not the mesh
    // flag (invisible pick proxies are intentional). Still clear stale hover.
    if (node.visible === false && suffix !== 'leave') return
    const eventKey = `${type}:${suffix}` as `${K}:${EventSuffix}`
    const local = localPoint(e.object, e.point)
    const hitSubId = resolveHitSubId(e)
    const subId = hitSubId?.split(/[/#]/)[0] === node.id ? hitSubId : undefined
    // A second click on a selected node picks the part of it under the pointer, where it has any.
    // A mesh can carry the node's own address, or a finish's: neither is one of those parts.
    const { selectedIds } = useViewer.getState().selection
    const { nodes } = useScene.getState()
    const parts =
      suffix === 'click' && selectedIds.length === 1 && selectedIds[0] === node.id
        ? nodeRegistry.forNode(node)?.subTarget
        : undefined
    const part =
      parts && !(subId && parts.valid(node as never, subId, nodes))
        ? parts.at(node as never, [local.x, local.y, local.z], nodes)
        : undefined
    const payload: NodeEvent<NodeByKind<K>> = {
      node,
      subId,
      ...(part && { part }),
      position: [e.point.x, e.point.y, e.point.z],
      localPosition: [local.x, local.y, local.z],
      normal: e.face ? [e.face.normal.x, e.face.normal.y, e.face.normal.z] : undefined,
      faceIndex: e.faceIndex ?? undefined,
      object: e.object,
      stopPropagation: () => e.stopPropagation(),
      nativeEvent: e,
    }

    // `emitter.emit` is typed over a fixed union of `${kind}:${suffix}`
    // keys; the `as never` cast lets us emit a kind-specific payload
    // through that generic surface without enumerating every kind.
    const picked =
      part ?? (suffix === 'click' && subId && isPartOfScene(subId, nodes, node) ? subId : null)
    const previous = picked ? useViewer.getState() : undefined
    if (!(elementBaseKind(node.type) && isGeneralElement(node)))
      emitter.emit(eventKey, payload as never)
    emitter.emit(`node:${suffix}`, payload)
    // Selection managers retain policy and node ownership. Add the physical target only
    // after they accept the event, including hosts that still consume node IDs alone.
    if (picked) {
      const state = useViewer.getState()
      if (state.selection !== previous?.selection && state.selection.selectedIds.includes(node.id))
        state.setSelectedSubId(picked)
    }
    if (payload.subId) {
      const state = useViewer.getState()
      if (suffix === 'leave' && state.hoveredSubId === payload.subId && state.hoveredId !== node.id)
        state.setHoveredId(state.hoveredId)
      if ((suffix === 'enter' || suffix === 'move') && state.hoveredId === node.id)
        state.setHoveredId(node.id, payload.subId)
    }
  }

  // Camera drags (orbit / pan / dolly) suppress ALL node pointer events.
  //
  // `inputDragging` (host-driven drags: handle arrows, press-drag moves)
  // additionally suppresses the SELECTION events — without it the click
  // synthesized on pointer-release would reroute selection to whatever mesh
  // sits under the cursor at release. It must NOT suppress the SPATIAL events
  // (`enter` / `move` / `leave`): a surface-following move tool — a door /
  // window sliding along a wall — runs WITH `inputDragging` set and depends on
  // those events to track the cursor. Consumers that should ignore drag-time
  // spatial events gate on `inputDragging` themselves (the editor's hover and
  // paint paths, box-select), so emitting them during a drag only reaches the
  // active move tool that wants them.
  const spatialSuppressed = () => useViewer.getState().cameraDragging
  const selectionSuppressed = () => {
    const s = useViewer.getState()
    return s.cameraDragging || s.inputDragging
  }

  return {
    onPointerDown: (e: ThreeEvent<PointerEvent>) => {
      if (selectionSuppressed()) return
      if (e.button !== 0) return
      emit('pointerdown', e)
    },
    onPointerUp: (e: ThreeEvent<PointerEvent>) => {
      const s = useViewer.getState()
      if (!selectionClickAllowed(s.cameraDragging, s.inputDragging)) return
      if (e.button !== 0) return
      emit('pointerup', e)
      // Synthesize a click event on pointer up to be more forgiving than R3F's default onClick
      // which often fails if the mouse moves even 1 pixel.
      emit('click', e)
    },
    onClick: (_e: ThreeEvent<PointerEvent>) => {
      // Disable default R3F click since we synthesize it on pointerup
      // This prevents double-clicks from firing twice.
    },
    onPointerEnter: (e: ThreeEvent<PointerEvent>) => {
      if (spatialSuppressed()) return
      emit('enter', e)
    },
    onPointerLeave: (e: ThreeEvent<PointerEvent>) => {
      if (spatialSuppressed()) return
      emit('leave', e)
    },
    onPointerMove: (e: ThreeEvent<PointerEvent>) => {
      if (spatialSuppressed()) return
      emit('move', e)
    },
    onDoubleClick: (e: ThreeEvent<PointerEvent>) => {
      if (selectionSuppressed()) return
      emit('double-click', e)
    },
    onContextMenu: (e: ThreeEvent<PointerEvent>) => {
      if (selectionSuppressed()) return
      emit('context-menu', e)
    },
  }
}

export const useNodeEvents = createNodeEventHandlers
