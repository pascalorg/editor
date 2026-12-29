'use client'

import { type AnyNode, createSceneApi, nodeRegistry, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { type ComponentType, lazy, Suspense, useCallback, useMemo } from 'react'
import { useRegisteredToolEnabled } from '../../hooks/use-registered-tool-enabled'
import { outlineExtension } from '../../lib/drawing-outline'
import { strokeExtension } from '../../lib/drawing-recipe'
import {
  type FloorplanToolContext,
  getFloorplanNodeExtension,
} from '../../lib/floorplan/floorplan-extension'
import {
  type FloorplanMode,
  isFloorplanToolAvailableInMode,
} from '../../lib/floorplan/floorplan-mode'
import { useSitePlanAvailable } from '../../lib/floorplan/site-plan/drawing-type-switch'
import { movesAsDrawing } from '../../lib/gizmo-handles'
import { selectPlacedNode } from '../../lib/level-selection'
import useDrawingView from '../../store/use-drawing-view'
import useEditor from '../../store/use-editor'
import useFloorplanMode from '../../store/use-floorplan-mode'
import useInteractionScope, {
  useDrawnHole,
  useMovingNode,
  useReshapingNode,
} from '../../store/use-interaction-scope'
import { visibleScene } from '../../store/view-layout'
import { DrawingFamilyMoveTool } from '../tools/families/drawing-family-move-tool'
import {
  DrawingFamilyPlanPreview,
  DrawingFamilyTool,
  useDrawingFamilyReady,
} from '../tools/families/drawing-family-tool'
import PlacementFamilyTool from '../tools/families/placement-family-tool'
import { PlanStroke } from '../tools/families/stroke-tool'

type Loader = () => Promise<{ default: ComponentType<FloorplanToolContext> }>
const lazyToolCache = new WeakMap<Loader, ComponentType<FloorplanToolContext>>()

function lazyTool(loader: Loader | undefined): ComponentType<FloorplanToolContext> | null {
  if (!loader) return null
  const cached = lazyToolCache.get(loader)
  if (cached) return cached
  const component = lazy(loader)
  lazyToolCache.set(loader, component)
  return component
}

function registeredFloorplanTool(
  tool: string | null,
  mode: FloorplanMode,
): ComponentType<FloorplanToolContext> | null {
  if (!tool) return null
  const extension = getFloorplanNodeExtension(nodeRegistry.get(tool))
  if (!isFloorplanToolAvailableInMode(extension?.availableModes, mode)) return null
  return lazyTool(extension?.tool)
}

/** The plan sibling of `def.affordanceTools[reshape]`: a kind's layer for its own reshape. */
function registeredReshapeLayer(
  node: AnyNode | null,
  reshape: string | null,
): ComponentType<FloorplanToolContext> | null {
  if (!(node && reshape)) return null
  return lazyTool(getFloorplanNodeExtension(nodeRegistry.forNode(node))?.reshapeLayers?.[reshape])
}

export function FloorplanRegisteredToolLayer() {
  const mode = useEditor((state) => state.mode)
  const tool = useEditor((state) => state.tool)
  const registeredToolEnabled = useRegisteredToolEnabled(tool)
  const floorplanMode = useFloorplanMode((state) => state.mode)
  const gridSnapStep = useEditor((state) => state.gridSnapStep)
  const toolDefaults = useEditor((state) =>
    state.tool ? (state.toolDefaults[state.tool] ?? null) : null,
  )
  const reshape = useInteractionScope((state) =>
    state.scope.kind === 'reshaping' ? state.scope.reshape : null,
  )
  const reshapingNode = useReshapingNode()
  const activeLevelId = useViewer((state) => state.selection.levelId)
  const storedDrawingType = useDrawingView((state) => state.drawingType)
  const sitePlanAvailable = useSitePlanAvailable()
  const drawingType = sitePlanAvailable ? storedDrawingType : 'floor-plan'
  const unit = useViewer((state) => state.unit)
  const metricNotation = useViewer((state) => state.metricNotation)
  const sceneApi = useMemo(() => createSceneApi(useScene), [])
  const selectNode = useCallback(
    (id: Parameters<FloorplanToolContext['selectNode']>[0]) => selectPlacedNode(id),
    [],
  )
  const finishTool = useCallback(() => {
    useEditor.getState().setTool(null)
    useEditor.getState().setMode('select')
  }, [])
  const Active =
    registeredReshapeLayer(reshapingNode, reshape) ??
    (mode === 'build' && registeredToolEnabled
      ? registeredFloorplanTool(tool, floorplanMode)
      : null)
  const moving = useMovingNode()
  const drawing = nodeRegistry.get(tool ?? '')?.placement?.family
  // A kind that is not drawing its outline (a lawn set to paint) is drawn by a held stroke.
  const drawingReady = useDrawingFamilyReady(nodeRegistry.get(tool ?? ''))
  const newHole = useDrawnHole()
  const scene = useEditor(visibleScene)
  if (moving && scene === '2d' && outlineExtension(moving.type)?.recipe)
    return <PlacementFamilyTool headless />
  if (moving && movesAsDrawing(moving)) return <DrawingFamilyMoveTool headless />
  if (
    newHole ||
    (mode === 'build' &&
      drawingReady &&
      (drawing === 'draw-area' ||
        drawing === 'draw-along-path' ||
        (tool && outlineExtension(tool)?.recipe)))
  )
    return (
      <>
        <DrawingFamilyTool headless />
        <DrawingFamilyPlanPreview />
      </>
    )
  if (mode === 'build' && tool && registeredToolEnabled && !drawingReady) {
    if (strokeExtension(tool))
      return <PlanStroke drawingType={drawingType} key={`${tool}:${activeLevelId}`} kind={tool} />
  }
  return Active ? (
    <Suspense fallback={null}>
      <Active
        activeLevelId={activeLevelId}
        drawingType={drawingType}
        finishTool={finishTool}
        gridSnapStep={gridSnapStep}
        metricNotation={metricNotation}
        sceneApi={sceneApi}
        selectNode={selectNode}
        toolDefaults={toolDefaults}
        unit={unit}
      />
    </Suspense>
  ) : null
}
