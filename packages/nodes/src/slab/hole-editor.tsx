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
import { PolygonEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useCallback, useEffect, useMemo } from 'react'

/**
 * Phase 5 Stage D — slab hole editor (registry-driven).
 *
 * Edits a specific hole polygon inside a slab. Mounted by ToolManager
 * via `def.affordanceTools['hole-edit']` when `useEditor.editingHole`
 * is set on the selected slab.
 */
export const SlabHoleEditor: React.FC<{ slabId: SlabNode['id']; holeIndex: number }> = ({
  slabId,
  holeIndex,
}) => {
  const slabNode = useScene((s) => s.nodes[slabId])
  const updateNode = useScene((s) => s.updateNode)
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
    return current?.type === 'slab' ? resolveLevelId(current as SlabNode, s.nodes) : undefined
  })
  const holes = slab?.holes || []
  const hole = holes[holeIndex]
  const metadata = slab?.holeMetadata?.[holeIndex]

  const handlePolygonChange = useCallback(
    (newPolygon: Array<[number, number]>) => {
      const updatedHoles = [...holes]
      updatedHoles[holeIndex] = newPolygon
      updateNode(slabId, { holes: updatedHoles })
      setSelection({ selectedIds: [slabId] })
    },
    [slabId, holeIndex, holes, updateNode, setSelection],
  )

  // Live-preview the in-flight hole onto the slab via
  // `useLiveNodeOverrides.holes` so `GeometrySystem` rebuilds the CSG
  // cut while the user is still dragging. Single store commit happens
  // through `handlePolygonChange` on release.
  const handlePolygonPreview = useCallback(
    (preview: ReadonlyArray<readonly [number, number]> | null) => {
      if (preview) {
        const updatedHoles = [...holes]
        updatedHoles[holeIndex] = preview.map(([x, z]) => [x, z] as [number, number])
        useLiveNodeOverrides.getState().set(slabId, { holes: updatedHoles })
      } else {
        useLiveNodeOverrides.getState().clear(slabId)
      }
      markDirty(slabId)
    },
    [slabId, holeIndex, holes, markDirty],
  )

  useEffect(() => {
    return () => {
      useLiveNodeOverrides.getState().clear(slabId)
      useScene.getState().markDirty(slabId)
    }
  }, [slabId])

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

  if (!(slab && hole) || hole.length < 3 || metadata?.source !== 'manual') return null

  return (
    <PolygonEditor
      allowEdgeMove
      allowPolygonMove
      color="#ef4444"
      levelId={slabLevelId}
      minVertices={3}
      onPolygonChange={handlePolygonChange}
      onPolygonPreview={handlePolygonPreview}
      polygon={hole}
      surfaceHeight={liftedSlab?.elevation ?? 0.05}
      surfaceHeightAt={slabHasSlope ? sampleSlabSurfaceHeight : undefined}
    />
  )
}

export default SlabHoleEditor
