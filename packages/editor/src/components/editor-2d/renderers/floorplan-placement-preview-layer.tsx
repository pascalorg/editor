'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type BuildingNode,
  editRecord,
  type FloorplanGeometry,
  findLevelAncestorId,
  formatLinearMeasurement,
  type GeometryContext,
  nodeRegistry,
  opensHost,
  placementNeeds,
  resolveBuildingForLevel,
  useDrawnOverrides,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { FloorplanDimensionRenderer, FloorplanGeometryRenderer } from '@pascal-app/viewer/ui'
import { memo, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { DRAWING_OUTLINE_EXTENSION_KEY } from '../../../lib/drawing-outline'
import { same } from '../../../lib/gesture-changes'
import useEditor from '../../../store/use-editor'
import { useMovingNode } from '../../../store/use-interaction-scope'
import usePlacementPreview from '../../../store/use-placement-preview'
import { usePlacementTyping } from '../../../store/use-placement-typing'
import { PlanSaidLabel } from '../../editor/said-label'
import { useFloorplanRender, useFloorplanSceneRotation } from '../floorplan-render-context'
import { FloorplanPlacementTypingHud } from './floorplan-placement-typing-hud'
import { siteToFloorplanTransform } from './floorplan-registry-layer'

/** Where the plan draws what is measured from the site: a node of it, or what a tool draws there. */
function useDrawnFrom(node: AnyNode | null, tool?: string | null) {
  const levelId = useViewer((state) => state.selection.levelId)
  const building = useScene(({ nodes }) => {
    const id = levelId && resolveBuildingForLevel(levelId, nodes)
    const parent = node?.parentId
    const isOfSite = node
      ? !!parent && parent !== id && !findLevelAncestorId(parent as AnyNodeId, nodes)
      : nodeRegistry.get(tool ?? '')?.floorplanScope === 'site'
    return id && isOfSite ? (nodes[id] as BuildingNode) : undefined
  })
  return useMemo(
    () => building && siteToFloorplanTransform(building.position, building.rotation[1]),
    [building],
  )
}

export interface FloorplanNodePreviewProps {
  node: AnyNode
  parentNode?: AnyNode | null
  contextNodes?: AnyNode[]
  opacity?: number
  className?: string
  selected?: boolean
  highlighted?: boolean
  hovered?: boolean
  moving?: boolean
  refused?: boolean
}

/**
 * Stateless floor-plan ghost for an already-positioned node. Hosts can use
 * this to render host-owned placement previews without publishing transient
 * state into the editor's local placement-preview store.
 */
export const FloorplanNodePreview = memo(function FloorplanNodePreview({
  node,
  parentNode = null,
  contextNodes: previewContextNodes = [],
  opacity = 0.5,
  className,
  selected = false,
  highlighted = false,
  hovered = false,
  moving = false,
  refused = false,
}: FloorplanNodePreviewProps) {
  const nodes = useScene((state) => state.nodes)
  const unit = useViewer((state) => state.unit)
  const renderContext = useFloorplanRender()
  const transform = useDrawnFrom(node)
  const highlightedIds = useViewer(
    useShallow(({ hoveredId, selection, previewSelectedIds, pointedIds }) =>
      selection.selectedIds.concat(previewSelectedIds, pointedIds, hoveredId ?? []),
    ),
  )

  const geometry = useMemo(() => {
    const definition = nodeRegistry.forNode(node)
    const builder = definition?.floorplan
    if (!builder) return null

    // The scene as it will be: what is stored, with the ghost and what comes with it.
    const contextNodes = editRecord<AnyNode>(nodes)
    for (const value of [...previewContextNodes, node, ...(parentNode ? [parentNode] : [])])
      contextNodes[value.id] = value
    const resolvedParent =
      parentNode ?? (node.parentId ? (contextNodes[node.parentId] ?? null) : null)
    const childIds = (node as AnyNode & { children?: AnyNodeId[] }).children ?? []
    const children = childIds.flatMap((id) => {
      const child = contextNodes[id]
      return child ? [child] : []
    })
    let siblings: AnyNode[] | undefined
    const ctx: GeometryContext = {
      resolve: <N = AnyNode>(id: AnyNodeId) => contextNodes[id] as N | undefined,
      children,
      get siblings() {
        siblings ??= useScene.document
          .byParent(node.parentId)
          .filter((n) => n.id !== node.id && n.type === node.type && n.parentId === node.parentId)
        return siblings
      },
      parent: resolvedParent,
      sceneNodes: contextNodes,
      extensions: { [DRAWING_OUTLINE_EXTENSION_KEY]: { valid: !refused, highlightedIds } },
      viewState: renderContext
        ? {
            selected,
            unit,
            highlighted,
            hovered,
            moving,
            palette: renderContext.palette,
          }
        : undefined,
    }
    ctx.levelData = definition.computeFloorplanLevelData?.({
      get siblings() {
        return [node, ...ctx.siblings]
      },
      nodes: contextNodes,
    })

    const built = (builder as (n: AnyNode, c: GeometryContext) => FloorplanGeometry | null)(
      node,
      ctx,
    )
    if (
      !built &&
      refused &&
      opensHost(placementNeeds(definition.placement, node)) &&
      'position' in node
    ) {
      const width = 'width' in node && typeof node.width === 'number' ? node.width : 1
      const yaw =
        'rotation' in node ? (Array.isArray(node.rotation) ? node.rotation[1] : node.rotation) : 0
      return {
        kind: 'group',
        transform: { translate: [node.position[0], node.position[2]], rotate: -yaw },
        children: [{ kind: 'rect', x: -width / 2, y: -0.05, width, height: 0.1, fill: '#ef4444' }],
      } satisfies FloorplanGeometry
    }
    return built
  }, [
    highlighted,
    highlightedIds,
    hovered,
    moving,
    node,
    nodes,
    parentNode,
    previewContextNodes,
    refused,
    renderContext,
    selected,
    unit,
  ])
  if (!geometry) return null
  // A composite preview can keep unchanged symbols across pointer moves.
  const parts =
    previewContextNodes.length &&
    !transform &&
    geometry.kind === 'group' &&
    !geometry.transform &&
    !geometry.metadata &&
    geometry.children.every(
      (c): c is FloorplanGeometry & { partId: string } => c.kind === 'group' && c.partId != null,
    )
      ? geometry.children
      : null

  return (
    <g className={className} opacity={parts ? undefined : opacity} pointerEvents="none">
      {parts ? (
        parts.map((part) => (
          <g key={part.partId} opacity={nodes[part.partId as AnyNodeId] ? 1 : opacity}>
            <FloorplanGeometryRenderer geometry={part} pointerEventsOverride="none" />
          </g>
        ))
      ) : (
        <FloorplanGeometryRenderer
          geometry={transform ? { kind: 'group', transform, children: [geometry] } : geometry}
          pointerEventsOverride="none"
        />
      )}
    </g>
  )
})

/**
 * Renders a faint, non-interactive ghost of the node being placed by a
 * registry placement tool (e.g. column), following the cursor in the floor
 * plan. The 3D view shows a translucent mesh preview; in 2D that mesh is
 * hidden (canvas `display:none`), so without this the user only saw the grid
 * cursor dot + alignment guides — no sense of the footprint they were about
 * to drop. The placement tool publishes a transient, already-positioned +
 * aligned node to `usePlacementPreview`; we build its `def.floorplan`
 * footprint with active sibling, level-data, and theme context so kind-specific
 * shapes match the committed renderer.
 *
 * Mounted inside the floor-plan scene `<g>` so the geometry's level-local
 * meters get the same world→SVG transform every other entry does.
 */
export const FloorplanPlacementPreviewLayer = memo(function FloorplanPlacementPreviewLayer() {
  const valid = usePlacementPreview((s) => s.valid)
  const reason = usePlacementPreview((s) => s.reason)
  const reasonAt = usePlacementPreview((s) => s.reasonAt)
  const node = usePlacementPreview((s) => s.node)
  const visible = useDrawnOverrides((s) => node && s.overrides.get(node.id)?.visible)
  const moving = useMovingNode()
  const carried =
    node && (visible ?? (moving?.id === node.id && same(node, useScene.document.get(node.id))))
  const parentNode = usePlacementPreview((s) => s.parentNode)
  const contextNodes = usePlacementPreview((s) => s.contextNodes)
  const dimensions = usePlacementPreview((s) => s.dimensions)
  const activeDimensionId = usePlacementPreview((s) => s.activeDimensionId)
  const dimensionInput = usePlacementPreview((s) => s.dimensionInput)
  const typingProjectedPosition = usePlacementTyping((s) => s.projectedPosition)
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const sceneRotationDeg = useFloorplanSceneRotation()
  const unitsPerPixel = useFloorplanRender()?.unitsPerPixel ?? 1
  const tool = useEditor((s) => s.tool)
  const drawnFrom = useDrawnFrom(node, tool)
  const turned = ((drawnFrom?.rotate ?? 0) * 180) / Math.PI
  // A drawing whose sides the drawing layer draws itself has no ghost, only what is read off it.
  if (!node && !dimensions.length && !typingProjectedPosition && !reason) return null

  return (
    <>
      <g
        data-floorplan-placement-preview
        data-invalid={!valid || undefined}
        style={valid ? undefined : { filter: 'sepia(1) saturate(20) hue-rotate(320deg)' }}
      >
        {node && !carried && (
          <FloorplanNodePreview
            contextNodes={contextNodes}
            node={node}
            parentNode={parentNode}
            refused={!valid}
          />
        )}
        <g transform={drawnFrom && `translate(${drawnFrom.translate.join(' ')}) rotate(${turned})`}>
          {typingProjectedPosition ? (
            <FloorplanPlacementTypingHud
              sceneRotationDeg={sceneRotationDeg + turned}
              unitsPerPixel={unitsPerPixel}
              x={typingProjectedPosition[0]}
              y={typingProjectedPosition[2]}
            />
          ) : null}
          <g data-floorplan-placement-dimensions>
            {dimensions
              .filter((dimension) => dimension.renderInFloorplan !== false)
              .map((dimension) => (
                <FloorplanDimensionRenderer
                  geometry={{
                    kind: 'dimension',
                    start: [dimension.start[0], dimension.start[2]],
                    end: [dimension.end[0], dimension.end[2]],
                    offsetNormal: dimension.offsetNormal,
                    offsetDistance: dimension.offsetDistance,
                    extensionOvershoot: 0.04,
                    text:
                      dimension.id === activeDimensionId && dimensionInput
                        ? dimensionInput
                        : formatLinearMeasurement(dimension.value, unit, metricNotation),
                    stroke: '#6366f1',
                  }}
                  key={dimension.id}
                  onSelect={
                    dimension.typeable
                      ? () => usePlacementPreview.getState().selectDimension(dimension.id)
                      : undefined
                  }
                  sceneRotationDeg={sceneRotationDeg + turned}
                />
              ))}
          </g>
        </g>
      </g>
      {reason && reasonAt ? (
        <FloorplanPlacementReason
          notice={valid}
          reason={reason}
          sceneRotationDeg={sceneRotationDeg}
          unitsPerPixel={unitsPerPixel}
          x={reasonAt[0]}
          y={reasonAt[2]}
        />
      ) : null}
    </>
  )
})

/**
 * Why the ghost is red, or what else a drop would do (`notice`): screen-sized, beside
 * the cursor and never under it.
 */
export function FloorplanPlacementReason({
  notice = false,
  reason,
  sceneRotationDeg,
  unitsPerPixel,
  x,
  y,
}: {
  notice?: boolean
  reason: string
  sceneRotationDeg: number
  unitsPerPixel: number
  x: number
  y: number
}) {
  return (
    <g
      data-floorplan-placement-reason={notice ? 'notice' : 'refused'}
      pointerEvents="none"
      transform={`translate(${x} ${y}) rotate(${-sceneRotationDeg}) scale(${Math.max(unitsPerPixel, 1e-6)})`}
    >
      <PlanSaidLabel align="start" refused={!notice} x={28} y={-14}>
        {reason}
      </PlanSaidLabel>
    </g>
  )
}
