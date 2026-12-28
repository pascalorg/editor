'use client'

import { emitter, type GridEvent, TUNING, useScene } from '@pascal-app/core'
import {
  CursorSphere,
  clearPlacementSurface,
  clearSurfacePlanSnapFeedback,
  isTypingTarget,
  markToolCancelConsumed,
  pointedRunSurface,
  publishPlacementSurface,
  triggerSFX,
  useEditor,
  useFenceCurveDraft,
  usePlacementPreview,
  useRegistryToolContext,
} from '@pascal-app/editor'
import { getLevelPresentationY, useViewer } from '@pascal-app/viewer'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Vector3 } from 'three'
import { createSplineFenceOnCurrentLevel, draftFence, type FencePlanPoint } from './drafting'
import FencePreview from './preview'

const SURFACE_UP = new Vector3(0, 1, 0)
const surfacePointScratch = new Vector3()

const FREEHAND_MAX_CONTROL_POINTS = 64

function simplifyFreehandPath(
  points: FencePlanPoint[],
  tolerance = TUNING.fence.freehandSmooth,
): FencePlanPoint[] {
  if (points.length <= 2) return points

  let threshold = tolerance * tolerance
  while (true) {
    const keep = new Uint8Array(points.length)
    keep[0] = 1
    keep[points.length - 1] = 1
    const ranges: Array<[number, number]> = [[0, points.length - 1]]

    while (ranges.length > 0) {
      const [start, end] = ranges.pop()!
      const a = points[start]!
      const b = points[end]!
      const dx = b[0] - a[0]
      const dz = b[1] - a[1]
      const lengthSquared = dx * dx + dz * dz
      let farthestIndex = -1
      let farthestDistanceSquared = threshold

      for (let index = start + 1; index < end; index += 1) {
        const point = points[index]!
        const t =
          lengthSquared > 1e-9
            ? Math.max(
                0,
                Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dz) / lengthSquared),
              )
            : 0
        const offsetX = point[0] - (a[0] + dx * t)
        const offsetZ = point[1] - (a[1] + dz * t)
        const distanceSquared = offsetX * offsetX + offsetZ * offsetZ
        if (distanceSquared > farthestDistanceSquared) {
          farthestDistanceSquared = distanceSquared
          farthestIndex = index
        }
      }

      if (farthestIndex >= 0) {
        keep[farthestIndex] = 1
        ranges.push([start, farthestIndex], [farthestIndex, end])
      }
    }

    const simplified = points.filter((_, index) => keep[index] === 1)
    if (simplified.length <= FREEHAND_MAX_CONTROL_POINTS) return simplified
    threshold *= 2.25
  }
}

/** A fence drawn by dragging. Every other one is drawn by the shared path tool (`placement`). */
const FreehandFenceTool: React.FC = () => {
  const { activeLevelId, sceneApi } = useRegistryToolContext()
  const levelId = useViewer((state) => state.selection.levelId)
  const defaults = useEditor((state) => state.toolDefaults.fence)
  const levelMode = useViewer((state) => state.levelMode)
  const nodes = useScene((state) => state.nodes)
  const [draftPoints, setDraftPoints] = useState<FencePlanPoint[]>([])
  const [cursor, setCursor] = useState<FencePlanPoint | null>(null)
  /** How high the surface pointed at lies, in the building. */
  const [liftY, setLiftY] = useState(0)
  const samplesRef = useRef<FencePlanPoint[]>([])
  const isSketchingRef = useRef(false)

  // Mirror the full transient curve so additional preview surfaces observe
  // the same control points as the local preview.
  useEffect(() => {
    useFenceCurveDraft.getState().setDraft(draftPoints, cursor)
  }, [cursor, draftPoints])
  useEffect(
    () => () => {
      useFenceCurveDraft.getState().reset()
      usePlacementPreview.getState().clear()
      useEditor.getState().setToolDefaults('fence', null)
    },
    [],
  )

  useEffect(() => {
    const drop = () => {
      samplesRef.current = []
      isSketchingRef.current = false
      setDraftPoints([])
      setCursor(null)
      clearSurfacePlanSnapFeedback()
    }
    const pointAt = (event: GridEvent): FencePlanPoint => {
      const pointed = pointedRunSurface(event)
      if (pointed)
        publishPlacementSurface(
          surfacePointScratch.set(event.position[0], pointed.worldY, event.position[2]),
          SURFACE_UP,
        )
      const [x, y, z] = pointed?.localPoint ?? event.localPosition
      setLiftY(y)
      return [x, z]
    }
    const onMove = (event: GridEvent) => {
      const point = pointAt(event)
      setCursor(point)
      const last = samplesRef.current.at(-1)
      if (
        isSketchingRef.current &&
        last &&
        Math.hypot(point[0] - last[0], point[1] - last[1]) >= TUNING.fence.freehandSample
      ) {
        samplesRef.current = [...samplesRef.current, point]
        setDraftPoints(simplifyFreehandPath(samplesRef.current))
      }
    }
    const onPointerDown = (event: GridEvent) => {
      if (event.nativeEvent.button !== 0) return
      const point = pointAt(event)
      isSketchingRef.current = true
      samplesRef.current = [point]
      setDraftPoints([point])
      setCursor(point)
    }
    const commit = (samples: FencePlanPoint[]) => {
      const created = createSplineFenceOnCurrentLevel(simplifyFreehandPath(samples), undefined, {
        sceneApi,
        levelId: activeLevelId,
      })
      drop()
      if (!created) return
      triggerSFX('sfx:item-place')
      // Once the new curve fence is selected for direct editing, leave
      // placement mode so the toolbar matches the active interaction.
      useViewer.getState().setSelection({ selectedIds: [created.id] })
      useEditor.getState().setTool(null)
      useEditor.getState().setMode('select')
    }
    const onPointerUp = (event: GridEvent) => {
      if (!isSketchingRef.current) return
      const point = pointAt(event)
      const last = samplesRef.current.at(-1)
      commit(
        last && Math.hypot(point[0] - last[0], point[1] - last[1]) < TUNING.fence.freehandMove
          ? samplesRef.current
          : [...samplesRef.current, point],
      )
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && isSketchingRef.current && !isTypingTarget(event.target))
        commit(samplesRef.current)
    }
    const onCancel = () => {
      if (!samplesRef.current.length) return
      markToolCancelConsumed()
      drop()
    }

    emitter.on('grid:move', onMove)
    emitter.on('grid:pointerdown', onPointerDown)
    emitter.on('grid:pointerup', onPointerUp)
    emitter.on('tool:cancel', onCancel)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      emitter.off('grid:move', onMove)
      emitter.off('grid:pointerdown', onPointerDown)
      emitter.off('grid:pointerup', onPointerUp)
      emitter.off('tool:cancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      clearPlacementSurface()
      clearSurfacePlanSnapFeedback()
    }
  }, [sceneApi, activeLevelId])

  // The armed preset is read by `draftFence`.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `defaults` re-runs it.
  const preview = useMemo(() => {
    const last = draftPoints.at(-1)
    if (!last) return null
    const path =
      cursor && (last[0] !== cursor[0] || last[1] !== cursor[1])
        ? [...draftPoints, cursor]
        : draftPoints
    if (path.length < 2) return null
    return draftFence({ id: 'fence_curve_preview', parentId: levelId, path }, nodes)
  }, [cursor, defaults, draftPoints, levelId, nodes])
  useEffect(() => {
    usePlacementPreview.getState().set(preview)
  }, [preview])
  const height = preview?.height ?? (typeof defaults?.height === 'number' ? defaults.height : 1.8)
  return (
    <group>
      {preview && (
        <group position-y={levelId ? getLevelPresentationY(levelId, nodes, levelMode) : 0}>
          <FencePreview node={preview} />
        </group>
      )}
      {cursor && <CursorSphere height={height} position={[cursor[0], liftY, cursor[1]]} />}
    </group>
  )
}

export default function FenceTool() {
  const levelId = useViewer((state) => state.selection.levelId)
  return <FreehandFenceTool key={levelId} />
}
