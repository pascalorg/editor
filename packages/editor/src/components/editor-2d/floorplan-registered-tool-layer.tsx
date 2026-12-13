'use client'

import { createSceneApi, nodeRegistry, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { type ComponentType, lazy, Suspense, useCallback, useMemo } from 'react'
import { useRegisteredToolEnabled } from '../../hooks/use-registered-tool-enabled'
import {
  type FloorplanToolContext,
  getFloorplanNodeExtension,
} from '../../lib/floorplan/floorplan-extension'
import {
  type FloorplanMode,
  isFloorplanToolAvailableInMode,
} from '../../lib/floorplan/floorplan-mode'
import { useSitePlanAvailable } from '../../lib/floorplan/site-plan/drawing-type-switch'
import { selectPlacedNode } from '../../lib/level-selection'
import useDrawingView from '../../store/use-drawing-view'
import useEditor from '../../store/use-editor'
import useFloorplanMode from '../../store/use-floorplan-mode'
import useInteractionScope, {
  useMovingNode,
  useReshapingNode,
} from '../../store/use-interaction-scope'
import { DrawingFamilyMoveTool } from '../tools/families/drawing-family-move-tool'
import { DrawingFamilyPlanPreview, DrawingFamilyTool } from '../tools/families/drawing-family-tool'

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
  kind: string | null,
  reshape: string | null,
): ComponentType<FloorplanToolContext> | null {
  if (!(kind && reshape)) return null
  return lazyTool(getFloorplanNodeExtension(nodeRegistry.get(kind))?.reshapeLayers?.[reshape])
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
    registeredReshapeLayer(reshapingNode?.type ?? null, reshape) ??
    (mode === 'build' && registeredToolEnabled
      ? registeredFloorplanTool(tool, floorplanMode)
      : null)
  const moving = useMovingNode()
  const movingDefinition = nodeRegistry.get(moving?.type ?? '')
  const moveFamily = movingDefinition?.placement?.family
  const drawing = nodeRegistry.get(tool ?? '')?.placement?.family
  const newHole = useInteractionScope(
    (s) => s.scope.kind === 'reshaping' && s.scope.reshape === 'hole' && s.scope.holeIndex === -1,
  )
  if (
    moving &&
    (moveFamily === 'draw-area' ||
      moveFamily === 'draw-along-path' ||
      (movingDefinition?.capabilities?.movable &&
        movingDefinition.capabilities.floorplanLevelContainer))
  )
    return <DrawingFamilyMoveTool headless />
  if (newHole || (mode === 'build' && (drawing === 'draw-area' || drawing === 'draw-along-path')))
    return (
      <>
        <DrawingFamilyTool headless />
        <DrawingFamilyPlanPreview />
      </>
    )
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
