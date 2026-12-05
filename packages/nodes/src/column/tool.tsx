'use client'

import {
  COLUMN_PRESETS,
  ColumnNode,
  type ColumnPresetId,
  collectAlignmentAnchors,
  emitter,
  type GridEvent,
  NEW_COLUMN_SLOTS,
  resolveFrozenFloorPlacementPatch,
  resolveSupportSlabPatch,
  useScene,
} from '@pascal-app/core'
import {
  getFloorStackPreviewPosition,
  isAlignmentGuideActive,
  isGridSnapActive,
  isMagneticSnapActive,
  movementSfxStepKey,
  type PointerSupportSurface,
  resolvePointerSupportSurface,
  triggerSFX,
  useAlignmentGuides,
  useEditor,
  useFacingPose,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Group } from 'three'
import {
  type FloorPlacementClickTriggerEvent,
  getLevelLocalSnappedPosition,
  resolveAlignedFloorPlacement,
  stopPlacementCommitPropagation,
  subscribeFloorPlacementClicks,
} from '../shared/floor-placement'
import { liftToLevelPreview } from '../shared/level-preview-offset'
import {
  collectStructuralGridAxes,
  resolveStructuralGridSnap,
} from '../structural-grid/coordination'
import { framingPostToolChoices } from './post-placement'
import { FramingPostTool } from './post-tool'
import { ColumnPreview } from './renderer'

const DEFAULT_COLUMN_PRESET_ID = 'basicPillar' satisfies ColumnPresetId

function createColumnFromPreset(presetId: ColumnPresetId, position: [number, number, number]) {
  const { label, ...preset } = COLUMN_PRESETS[presetId]
  return ColumnNode.parse({
    name: label,
    position,
    rotation: 0,
    ...preset,
    slots: { ...NEW_COLUMN_SLOTS },
  })
}

/**
 * Registry-driven column placement tool. Mirrors the shelf build tool:
 * a translucent `ColumnPreview` ghost follows the cursor (the piece the
 * legacy editor-side `ColumnTool` lacked — it only showed a sphere), grid
 * snap is layered with Figma-style alignment, and a `grid:click` commits.
 *
 * Lives in `packages/nodes` (not the editor) specifically so it can import
 * the column geometry for the ghost — the editor package can't depend on
 * `nodes`. Wired via `def.tool`, so `ToolManager`'s registry-first path
 * mounts it and the legacy `<ColumnTool>` branch no longer fires.
 */
const PillarTool = () => {
  const activeLevelId = useViewer((state) => state.selection.levelId)
  const camera = useThree((state) => state.camera)
  const cameraRef = useRef(camera)
  cameraRef.current = camera
  const cursorRef = useRef<Group>(null)
  const supportSurfaceRef = useRef<PointerSupportSurface | null>(null)
  const previousSnapRef = useRef<string | null>(null)
  const cursorVisibleRef = useRef(false)
  const [cursorVisible, setCursorVisible] = useState(false)

  // Default-preset column for the placement ghost — matches exactly what the
  // commit creates (`basicPillar`), so the preview is faithful.
  const previewNode = useMemo(() => createColumnFromPreset(DEFAULT_COLUMN_PRESET_ID, [0, 0, 0]), [])

  useEffect(() => {
    if (!activeLevelId) return
    previousSnapRef.current = null
    cursorVisibleRef.current = false
    setCursorVisible(false)
    const lastCursorRef: { current: [number, number, number] | null } = { current: null }

    // Alignment candidates — anchors of every other alignable object, gathered
    // here and refreshed after each placement so a just-placed column becomes a
    // target for the next one. `previewNode.id` never collides with a scene
    // node, so nothing real is excluded.
    let candidateNodes = useScene.getState().nodes
    let alignmentCandidates = collectAlignmentAnchors(candidateNodes, previewNode.id)
    let structuralGrids = collectStructuralGridAxes(candidateNodes, activeLevelId)
    const refreshCandidates = () => {
      const nodes = useScene.getState().nodes
      if (nodes === candidateNodes) return
      candidateNodes = nodes
      alignmentCandidates = collectAlignmentAnchors(nodes, previewNode.id)
      structuralGrids = collectStructuralGridAxes(nodes, activeLevelId)
    }

    const pointedSurfaceFor = (event: FloorPlacementClickTriggerEvent) =>
      typeof HTMLCanvasElement !== 'undefined' &&
      event.nativeEvent?.target instanceof HTMLCanvasElement
        ? resolvePointerSupportSurface(cameraRef.current, event.position, {
            includeNodeTopSurfaces: true,
          })
        : null

    const resolveColumnPlacement = (
      position: [number, number, number],
      surface: PointerSupportSurface | null,
    ) => {
      const column = { ...previewNode, position, parentId: activeLevelId }
      const nodes = useScene.getState().nodes
      const patch = surface?.sourceNodeId
        ? resolveFrozenFloorPlacementPatch(column, nodes, {
            position,
            rotation: column.rotation,
            elevation: surface.elevation,
            preferredSlabId: surface.supportSlabId,
          })
        : {
            position,
            ...resolveSupportSlabPatch(column, nodes, {
              maxElevation: surface?.elevation,
            }),
          }
      return { column, patch }
    }

    const onGridMove = (event: GridEvent) => {
      refreshCandidates()
      if (!cursorVisibleRef.current) {
        cursorVisibleRef.current = true
        setCursorVisible(true)
      }

      const pointed = pointedSurfaceFor(event)
      supportSurfaceRef.current = pointed
      const { position: alignedPosition, guides } = resolveAlignedFloorPlacement({
        node: previewNode,
        rawX: pointed?.localPoint?.[0] ?? event.localPosition[0],
        rawZ: pointed?.localPoint?.[2] ?? event.localPosition[2],
        gridStep: useEditor.getState().gridSnapStep,
        candidates: alignmentCandidates,
        showAlignment: isAlignmentGuideActive(),
        applyAlignmentSnap: isMagneticSnapActive(),
        bypassGrid: !isGridSnapActive(),
      })
      const structuralSnap =
        isGridSnapActive() || isMagneticSnapActive()
          ? resolveStructuralGridSnap([alignedPosition[0], alignedPosition[2]], structuralGrids)
          : null
      const planPosition: [number, number, number] = structuralSnap
        ? [structuralSnap.point[0], alignedPosition[1], structuralSnap.point[1]]
        : alignedPosition
      const { patch } = resolveColumnPlacement(planPosition, pointed)
      const position = patch.position
      if (structuralSnap) useAlignmentGuides.getState().clear()
      else useAlignmentGuides.getState().set(guides)

      const levelVisualPosition = getFloorStackPreviewPosition({
        node: { ...previewNode, ...patch },
        position,
        rotation: previewNode.rotation,
        levelId: activeLevelId,
        maxElevation: pointed?.sourceNodeId ? null : pointed?.elevation,
      })
      // Tools draw in the building frame: lift the level-local ghost onto its floor.
      const visualPosition = liftToLevelPreview(levelVisualPosition, activeLevelId)
      cursorRef.current?.position.set(...visualPosition)
      // Forward-facing floor triangle, drawn by the editor-side overlay. Columns
      // never rotate (`rotation: 0`), so the triangle just sits in front.
      useFacingPose.getState().set({
        position: visualPosition,
        rotationY: previewNode.rotation,
        depth: previewNode.depth,
      })
      lastCursorRef.current = position

      // Publish a transient, positioned preview node for the 2D floor-plan
      // ghost (the 3D `ColumnPreview` mesh is hidden in 2D). The floor-plan
      // placement-preview layer renders this node's footprint at the snapped,
      // aligned cursor so users see the pillar before they click.
      usePlacementPreview.getState().set({ ...previewNode, position })

      const nextSnapKey = movementSfxStepKey({
        coords: [position[0], position[2]],
        gridSnapActive: isGridSnapActive(),
        gridStep: useEditor.getState().gridSnapStep,
      })
      const prev = previousSnapRef.current
      if (prev !== nextSnapKey) {
        triggerSFX('sfx:grid-snap')
        previousSnapRef.current = nextSnapKey
      }
    }

    const commitAtCursor = (event: FloorPlacementClickTriggerEvent) => {
      refreshCandidates()
      const pointed = pointedSurfaceFor(event) ?? supportSurfaceRef.current
      supportSurfaceRef.current = pointed
      const fallbackPosition =
        lastCursorRef.current ??
        getLevelLocalSnappedPosition(
          activeLevelId,
          event,
          useEditor.getState().gridSnapStep,
          !isGridSnapActive(),
        )
      const structuralSnap =
        isGridSnapActive() || isMagneticSnapActive()
          ? resolveStructuralGridSnap([fallbackPosition[0], fallbackPosition[2]], structuralGrids)
          : null
      const planPosition: [number, number, number] = structuralSnap
        ? [structuralSnap.point[0], 0, structuralSnap.point[1]]
        : [fallbackPosition[0], 0, fallbackPosition[2]]
      const { column, patch } = resolveColumnPlacement(planPosition, pointed)
      const committedColumn = ColumnNode.parse({
        ...column,
        ...patch,
        id: undefined,
      })
      useScene.getState().createNode(committedColumn, activeLevelId)
      useViewer.getState().setSelection({ selectedIds: [committedColumn.id] })
      triggerSFX('sfx:structure-build')
      useAlignmentGuides.getState().clear()
      usePlacementPreview.getState().clear()
      if (useEditor.getState().getContinuation('point') === 'repeat') {
        // The placed column is now a valid alignment target for the next one.
        refreshCandidates()
      } else {
        cursorVisibleRef.current = false
        setCursorVisible(false)
        useFacingPose.getState().clear()
        // Restore select mode with the tool — `mode: 'build'` with no tool is
        // a dead state where the selection manager ignores every click.
        useEditor.getState().setTool(null)
        useEditor.getState().setMode('select')
      }
      stopPlacementCommitPropagation(event)
    }

    emitter.on('grid:move', onGridMove)
    const unsubscribePlacementClicks = subscribeFloorPlacementClicks(commitAtCursor)

    return () => {
      emitter.off('grid:move', onGridMove)
      unsubscribePlacementClicks()
      useAlignmentGuides.getState().clear()
      usePlacementPreview.getState().clear()
      useFacingPose.getState().clear()
    }
  }, [activeLevelId, previewNode])

  if (!activeLevelId) return null

  return (
    <group ref={cursorRef} visible={cursorVisible}>
      <ColumnPreview node={previewNode} />
    </group>
  )
}

/**
 * The column tool, or the Post tool while the Build panel's Post tile has armed it with a framing
 * post's fields (`toolDefaults.column`, `framingPostToolChoices`).
 */
const ColumnTool = () => {
  const size = useEditor((state) => framingPostToolChoices(state.toolDefaults.column)?.size ?? null)
  const base = useEditor(
    (state) => framingPostToolChoices(state.toolDefaults.column)?.base ?? 'none',
  )
  const choices = useMemo(() => (size ? { size, base } : null), [size, base])
  return choices ? <FramingPostTool choices={choices} /> : <PillarTool />
}

export default ColumnTool
