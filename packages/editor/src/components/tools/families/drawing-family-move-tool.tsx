'use client'
import {
  type AnyNode,
  analyzePortConnectivity,
  derivedDetachPatch,
  emitter,
  type GridEvent,
  isDerivedNode,
  nodeRegistry,
  relativeSurfaceFrame,
  resolveConnectivityUpdates,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import { drawingPointSnapper } from '../../../lib/drawing-snap'
import { translateDrawing } from '../../../lib/drawing-translation'
import { clientToPlan } from '../../../lib/floorplan/plan-coords'
import { type NodePreviewUpdate, nodePatchesPreview } from '../../../lib/node-patch-preview'
import {
  isFreeRotatable,
  nodeYaw,
  playRotationKeySFX,
  rotationPivot,
  yawPatch,
} from '../../../lib/node-rotation'
import { runGesture } from '../../../lib/run-gesture'
import { clearSurfacePlanSnapFeedback } from '../../../lib/surface-plan-snap'
import useEditor from '../../../store/use-editor'
import { useMovingNode } from '../../../store/use-interaction-scope'
import usePlacementPreview from '../../../store/use-placement-preview'
import { visibleScene } from '../../../store/view-layout'
import { swallowNextClick } from '../../editor/node-arrow-handles'
import { steppedRotation } from '../item/placement-math'

export function DrawingFamilyMoveTool({ headless = false }: { headless?: boolean }) {
  const node = useMovingNode()
  const scene = useEditor(visibleScene)
  const origin = useEditor((s) => s.movingNodeOrigin)
  const levelId = useViewer((s) => s.selection.levelId)
  useEffect(() => {
    const planOwned =
      scene === '2d' ||
      (scene === 'split' &&
        origin === '2d' &&
        !!node &&
        nodeRegistry.get(node.type)?.capabilities.floorplanLevelContainer)
    if (!node || !levelId || headless !== !!planOwned) return
    let start: [number, number, number] | null = null
    let patch: Partial<AnyNode> = {}
    let committed = false
    let valid = true
    const connectivity = analyzePortConnectivity(node, useScene.getState().nodes)
    let connected: NodePreviewUpdate[] = []
    let rotated = node
    const pivot = isFreeRotatable(node) ? rotationPivot(node, useScene.getState().nodes) : null
    let lastEvent: GridEvent | null = null
    const snap = drawingPointSnapper(node)
    let anchor: [number, number] | null = null
    const source = node as unknown as {
      position?: number[]
      outline?: number[][]
      center?: number[]
      polygon?: number[][]
      path?: number[][]
      start?: number[]
      end?: number[]
    }
    const points = source.position
      ? [source.position]
      : (source.polygon ??
        source.path ??
        source.outline ??
        (source.center ? [source.center] : [source.start!, source.end!]))
    const cleanup = () => {
      clearSurfacePlanSnapFeedback()
      usePlacementPreview.getState().clear()
      if (!committed && node.metadata?.isNew && useScene.document.get(node.id))
        useScene.getState().deleteNode(node.id)
    }
    const finish = () => {
      useEditor.getState().setMovingNode(null)
      usePlacementPreview.getState().clear()
    }
    const createGesture = () =>
      runGesture<GridEvent>(
        {
          begin() {},
          preview(event) {
            lastEvent = event
            const frame = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
              node.parentId!,
            )
            const point = frame
              ? relativeSurfaceFrame(
                  {
                    position: event.position,
                    axes: [
                      [1, 0, 0],
                      [0, 1, 0],
                      [0, 0, 1],
                    ],
                  },
                  frame,
                ).position
              : event.position
            start ??= point
            const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
            anchor ??= points
              .reduce((nearest, p) =>
                Math.hypot(p[0]! - start![0], p.at(-1)! - start![2]) <
                Math.hypot(nearest[0]! - start![0], nearest.at(-1)! - start![2])
                  ? p
                  : nearest,
              )
              .filter((_, i, p) => i === 0 || i === p.length - 1) as [number, number]
            const target = snap(
              [anchor[0] + point[0] - start[0], anchor[1] + point[2] - start[2]],
              native?.altKey ?? false,
            )
            const dx = target[0] - anchor[0],
              dz = target[1] - anchor[1]
            patch = Object.assign(
              {},
              isDerivedNode(node) ? derivedDetachPatch(node) : {},
              source.position ? yawPatch(rotated, nodeYaw(rotated) ?? 0, null) : {},
              translateDrawing(rotated, dx, dz),
            ) as Partial<AnyNode>
            const next = { ...node, ...patch } as AnyNode
            valid = nodeRegistry.get(node.type)?.schema.safeParse(next).success !== false
            const updates = resolveConnectivityUpdates(connectivity, next)
            valid &&= updates !== null
            connected = updates ?? []
            usePlacementPreview.getState().setValidity(valid)
            if (!valid) return {}
            usePlacementPreview.getState().set(next, null)
            const preview = nodePatchesPreview(connected)
            return {
              ...preview,
              transforms: {
                ...preview.transforms,
                [node.id]: {
                  position:
                    'position' in next && Array.isArray(next.position)
                      ? next.position
                      : [dx, 0, dz],
                  rotation: nodeYaw(next) ?? 0,
                  hostLocal: true,
                },
              },
            }
          },
          commit(tx) {
            const metadata = { ...node.metadata }
            delete metadata.isNew
            for (const update of connected) tx.updateNode(update.id, update.data)
            tx.updateNode(node.id, { ...patch, metadata, visible: true })
            committed = true
          },
          cancel() {
            cleanup()
          },
        },
        { kind: 'family-move', keepSelection: true, onEnd: () => clearSurfacePlanSnapFeedback() },
      )
    let gesture = createGesture()
    const move = (event: GridEvent) => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (
        native?.ctrlKey ||
        native?.metaKey ||
        (native?.buttons ?? 0) & 6 ||
        useViewer.getState().cameraDragging
      )
        return
      gesture.preview(event)
    }
    const overPlan = (event: PointerEvent) => {
      const element = document.querySelector?.('[data-floorplan-scene]') as SVGGElement | null
      const rect = element?.ownerSVGElement?.getBoundingClientRect()
      return (
        !!rect &&
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      )
    }
    const planMove = (event: PointerEvent) => {
      if (!overPlan(event)) return
      const point = clientToPlan(event.clientX, event.clientY)
      const frame = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(levelId)
      if (!point || !frame) return
      const position = frame.position.map(
        (v, i) => v + point[0] * frame.axes[0][i]! + point[1] * frame.axes[2][i]!,
      ) as [number, number, number]
      move({ position, localPosition: [point[0], 0, point[1]], nativeEvent: event as never })
    }
    const commit = () => {
      if (!start || !valid) return
      try {
        gesture.commit()
      } catch (error) {
        gesture = createGesture()
        throw error
      }
      // The preview was only a transform. These kinds keep their place in their points, so the
      // mesh must be rebuilt from the saved ones or it falls back to where it started.
      for (const id of [node.id, ...connected.map((update) => update.id)])
        useScene.getState().markDirty(id)
      swallowNextClick()
      finish()
      useViewer.getState().setSelection({ selectedIds: [node.id] })
    }
    const click = (event: GridEvent) => {
      move(event)
      commit()
    }
    const release = (event: PointerEvent) => {
      if (event.button === 0 && (useEditor.getState().placementDragMode || overPlan(event)))
        commit()
    }
    const cancel = () => {
      markToolCancelConsumed()
      gesture.cancel()
      finish()
    }
    const gridMove = (event: GridEvent) => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (native && overPlan(native as PointerEvent)) return
      move(event)
    }
    const key = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || isTypingTarget(event.target) || !isFreeRotatable(node))
        return
      const direction =
        event.key.toLowerCase() === 'r' ? 1 : event.key.toLowerCase() === 't' ? -1 : 0
      if (!direction) return
      event.preventDefault()
      rotated = {
        ...rotated,
        ...yawPatch(rotated, steppedRotation(nodeYaw(rotated) ?? 0, direction), pivot),
      } as AnyNode
      playRotationKeySFX()
      if (lastEvent) gesture.preview(lastEvent)
    }
    window.addEventListener('keydown', key)
    emitter.on('grid:move', gridMove)
    emitter.on('grid:click', click)
    emitter.on('tool:cancel', cancel)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointermove', planMove)
    window.addEventListener('pointercancel', cancel)
    return () => {
      gesture.cancel()
      cleanup()
      window.removeEventListener('keydown', key)
      emitter.off('grid:move', gridMove)
      emitter.off('grid:click', click)
      emitter.off('tool:cancel', cancel)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointermove', planMove)
      window.removeEventListener('pointercancel', cancel)
    }
  }, [node, scene, headless, levelId, origin])
  return null
}
