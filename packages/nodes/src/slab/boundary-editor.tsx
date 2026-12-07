'use client'

import {
  getSlabSlopePlane,
  hasSlabSlope,
  liftedManualSlab,
  resolveLevelId,
  type SlabNode,
  sampleSlabSlopePlane,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  boundaryReshapeScope,
  clearSlabSnapFeedback,
  getSegmentGridStep,
  PolygonEditor,
  type PolygonEditorPlanPointSnapContext,
  resolveSlabEdgeBandSnap,
  resolveSlabPlanPointSnap,
  snapScalarToGrid,
  useInteractionScope,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useCallback, useEffect, useMemo } from 'react'

/**
 * Phase 5 Stage D — slab boundary editor (registry-driven).
 *
 * Thin wrapper around the shared `PolygonEditor`. Activates when a
 * slab is selected in select mode (not currently editing a
 * hole). The heavy lifting — vertex drag, edge slide, snap, history
 * bracketing — lives in `PolygonEditor` itself.
 *
 * Mounted by ToolManager via `def.affordanceTools['boundary-edit']`.
 *
 * Drag flow: every pointer tick the editor hands back the in-flight
 * polygon through `onPolygonPreview`; we mirror it onto
 * `useLiveNodeOverrides` + `markDirty` so `GeometrySystem` rebuilds
 * the slab mesh at pointer rate. On release the editor calls
 * `onPolygonChange` once with the final polygon — that's the single
 * `updateNode` tracked by undo. The follow-up `onPolygonPreview(null)`
 * drops the override so subscribers read from the store again.
 */
export const SlabBoundaryEditor: React.FC<{ slabId: SlabNode['id'] }> = ({ slabId }) => {
  const slabNode = useScene((s) => s.nodes[slabId])
  const detachDerivedNode = useScene((s) => s.detachDerivedNode)
  const markDirty = useScene((s) => s.markDirty)
  const setSelection = useViewer((s) => s.setSelection)

  const slab = slabNode?.type === 'slab' ? (slabNode as SlabNode) : null
  const constructionLift = useScene((s) => {
    const current = s.nodes[slabId]
    if (current?.type !== 'slab') return 0
    const baseElev = (current as SlabNode).elevation ?? 0.05
    return liftedManualSlab(s.nodes, current as SlabNode).elevation - baseElev
  })
  const liftedSlab = useMemo(
    () =>
      slab && constructionLift
        ? { ...slab, elevation: (slab.elevation ?? 0.05) + constructionLift }
        : slab,
    [slab, constructionLift],
  )
  const slabLevelId = useScene((s) => {
    const current = s.nodes[slabId]
    return current?.type === 'slab' ? resolveLevelId(current as SlabNode, s.nodes) : null
  })

  const handlePolygonChange = useCallback(
    (newPolygon: Array<[number, number]>) => {
      clearSlabSnapFeedback()
      // Reshaping the boundary is the sanctioned conversion of a derived floor
      // plate into an authored slab — the reconciler stops owning it here.
      detachDerivedNode(slabId, { polygon: newPolygon })
      setSelection({ selectedIds: [slabId] })
    },
    [slabId, detachDerivedNode, setSelection],
  )

  const handlePolygonPreview = useCallback(
    (preview: ReadonlyArray<readonly [number, number]> | null) => {
      if (preview) {
        useLiveNodeOverrides.getState().set(slabId, {
          polygon: preview.map(([x, z]) => [x, z] as [number, number]),
        })
      } else {
        clearSlabSnapFeedback()
        useLiveNodeOverrides.getState().clear(slabId)
      }
      markDirty(slabId)
    },
    [slabId, markDirty],
  )

  const handleDragCommit = useCallback(() => {
    clearSlabSnapFeedback()
  }, [])

  // A vertex/edge drag is a `boundary` reshape — drive the snapping HUD (the
  // no-angle 'polygon' set) and keep the idle select hints off-screen.
  const handleDragStateChange = useCallback(
    (isDragging: boolean) => {
      const scope = useInteractionScope.getState()
      if (isDragging) scope.begin(boundaryReshapeScope(slabId))
      else scope.endIf((s) => s.kind === 'reshaping' && s.reshape === 'boundary')
    },
    [slabId],
  )

  const resolvePolygonEditorPlanPoint = useCallback(
    (context: PolygonEditorPlanPointSnapContext) => {
      // Edge drags: `PolygonEditor` translates the edge by the pointer
      // DELTA from `initialPosition` — the cursor at grab time, which sits
      // on the edge ARROW ~0.34m outside the edge. A cursor-based wall
      // snap here therefore commits the edge short of the wall by exactly
      // that offset while the beacon shows a snap ON the wall. Snap the
      // CANDIDATE EDGE onto the wall band instead (2D parity: the slab
      // `move-edge` affordance's `snapEdge`), and hand back a point whose
      // normal projection encodes the final travel.
      if (context.mode === 'edge' && context.edgeIndex !== undefined) {
        const a = context.initialPolygon[context.edgeIndex]
        const b = context.initialPolygon[(context.edgeIndex + 1) % context.initialPolygon.length]
        if (a && b) {
          const dx = b[0] - a[0]
          const dz = b[1] - a[1]
          const length = Math.hypot(dx, dz)
          if (length > 1e-6) {
            // Same convention as PolygonEditor's getEdgeNormal.
            const normalX = -dz / length
            const normalZ = dx / length
            const rawDelta =
              (context.rawPoint[0] - context.initialPosition[0]) * normalX +
              (context.rawPoint[1] - context.initialPosition[1]) * normalZ
            const projection = snapScalarToGrid(rawDelta, getSegmentGridStep())
            const candidate: [[number, number], [number, number]] = [
              [a[0] + normalX * projection, a[1] + normalZ * projection],
              [b[0] + normalX * projection, b[1] + normalZ * projection],
            ]
            const snap = resolveSlabEdgeBandSnap({
              edge: candidate,
              levelId: slabLevelId,
              referencePoint: context.rawPoint,
            })
            const distance = snap
              ? (snap.edge[0][0] - a[0]) * normalX + (snap.edge[0][1] - a[1]) * normalZ
              : projection
            return [
              context.initialPosition[0] + normalX * distance,
              context.initialPosition[1] + normalZ * distance,
            ] as [number, number]
          }
        }
      }
      return resolveSlabPlanPointSnap({
        rawPoint: context.rawPoint,
        fallbackPoint: context.gridPoint,
        levelId: slabLevelId,
        excludeId: slabId,
      }).point
    },
    [slabId, slabLevelId],
  )

  // Guarantee the override clears if the editor unmounts mid-drag
  // (selection change, mode switch) so the slab mesh doesn't get stuck
  // on a stale polygon.
  useEffect(
    () => () => {
      clearSlabSnapFeedback()
      useLiveNodeOverrides.getState().clear(slabId)
      useScene.getState().markDirty(slabId)
      useInteractionScope
        .getState()
        .endIf((s) => s.kind === 'reshaping' && s.reshape === 'boundary')
    },
    [slabId],
  )

  const slabHasSlope = Boolean(liftedSlab && hasSlabSlope(liftedSlab))
  const slopePlane = useMemo(
    () => (slabHasSlope && liftedSlab ? getSlabSlopePlane(liftedSlab) : null),
    [slabHasSlope, liftedSlab],
  )
  const sampleSlabSurfaceHeight = useCallback(
    (x: number, z: number) => {
      if (!slab || !liftedSlab || !slopePlane) return 0
      const liveOverride = useLiveNodeOverrides.getState().overrides.get(slabId) as
        | Partial<SlabNode>
        | undefined
      if (liveOverride) {
        const merged = { ...slab, ...liveOverride }
        if (merged.polygon && merged.polygon.length >= 3) {
          const previewSlab = liftedManualSlab(useScene.getState().nodes, merged)
          return sampleSlabSlopePlane(getSlabSlopePlane(previewSlab), x, z)
        }
      }
      return sampleSlabSlopePlane(slopePlane, x, z)
    },
    [liftedSlab, slab, slabId, slopePlane],
  )

  if (!slab?.polygon || slab.polygon.length < 3) return null

  return (
    <PolygonEditor
      allowEdgeMove
      color="#a3a3a3"
      levelId={slabLevelId ?? undefined}
      minVertices={3}
      onDragCommit={handleDragCommit}
      onDragStateChange={handleDragStateChange}
      onPolygonChange={handlePolygonChange}
      onPolygonPreview={handlePolygonPreview}
      polygon={slab.polygon}
      resolvePlanPoint={resolvePolygonEditorPlanPoint}
      surfaceHeight={liftedSlab?.elevation ?? 0.05}
      surfaceHeightAt={slabHasSlope ? sampleSlabSurfaceHeight : undefined}
    />
  )
}

export default SlabBoundaryEditor
