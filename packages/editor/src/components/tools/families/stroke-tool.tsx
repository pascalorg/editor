'use client'

import {
  type GridEvent,
  levelFrame,
  nodeRegistry,
  resolveSiteGround,
  siteFrame,
  useScene,
} from '@pascal-app/core'
import { getLevelPresentationY, useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { createPortal, useThree } from '@react-three/fiber'
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { Vector3 } from 'three'
import { gridEventAt } from '../../../hooks/use-grid-events'
import {
  clearPlacementSurface,
  publishPlacementSurface,
} from '../../../lib/active-placement-surface'
import { createBrushGesture, installBrushInput } from '../../../lib/brush-gesture'
import { outlineExtension } from '../../../lib/drawing-outline'
import { recipeStroke } from '../../../lib/drawing-recipe'
import { clientToPlan } from '../../../lib/floorplan/plan-coords'
import { siteGroundPoint } from '../../../lib/site-ground-pointer'
import { placesOnSiteGround } from '../../../lib/site-ground-tools'
import { clearSurfacePlanSnapFeedback } from '../../../lib/surface-plan-snap'
import { TOOL_INVALID_COLOR } from '../../../lib/tool-preview-colors'
import useEditor from '../../../store/use-editor'
import useFenceCurveDraft from '../../../store/use-fence-curve-draft'
import usePlacementPreview from '../../../store/use-placement-preview'
import { CursorSphere } from '../shared/cursor-sphere'
import { pointedRunSurface } from '../shared/drawn-run-base'
import { ToolPreviewLine } from '../shared/tool-preview-line'
import { DraftPreview, drawingParentId, useToolOptions } from './drawing-family-tool'

type Point = [number, number]
const UP = new Vector3(0, 1, 0)

/** One held stroke of the armed kind's recipe, in the view its press lands in. */
function useStroke(kind: string) {
  const definition = nodeRegistry.get(kind)
  const { recipe, brush } = outlineExtension(kind)!
  const selection = useViewer((s) => s.selection)
  // Outside any site, a kind of the site goes to the only one.
  const parentId = useScene(
    () => drawingParentId(definition, selection) ?? drawingParentId(definition, {}),
  )
  const radius = useToolOptions(definition, () => brush?.radius() ?? 0)
  const color = useToolOptions(definition, () => brush?.color() ?? '')
  const [message, say] = useState<string | null>(null)
  /** Where the brush is, in the parent's frame. */
  const [cursor, setCursor] = useState<Point | null>(null)
  // What is drawn has one cursor, kept for both views until it is somewhere else.
  const hover = brush ? setCursor : followDraft
  const gesture = useMemo(
    () =>
      createBrushGesture(
        recipeStroke({
          ...{ kind, recipe: recipe!, parentId, say, paints: !!brush },
          options: () =>
            Object.fromEntries((definition?.toolOptions ?? []).map((o) => [o.id, o.value()])),
        }),
      ),
    [kind, recipe, parentId, brush, definition],
  )
  return { gesture, parentId, brush: brush && { radius, color }, message, cursor, hover }
}
const followDraft = (point: Point | null) => {
  const { points, setDraft } = useFenceCurveDraft.getState()
  if (point) setDraft(points, point)
}
const RINGS = [0.25, 0.5, 0.75, 1]
const ringOpacity = (fraction: number) => (1 - fraction * 0.7) * 0.6

/** The canvas side: strokes begun on it, and what is drawn in either view. */
export function CanvasStroke({ kind }: { kind: string }) {
  const { gesture, parentId, brush, message, cursor, hover } = useStroke(kind)
  const camera = useThree((state) => state.camera)
  const canvas = useThree((state) => state.gl.domElement)
  const paints = !!brush
  /** The point last aimed at on this side, on its surface, in the building. */
  const [aimed, setAimed] = useState<GridEvent['localPosition']>()
  useEffect(() => {
    let last: { event: GridEvent; point: Point } | null = null
    const aim = (event: GridEvent): Point => {
      if (last?.event === event) return last.point
      const pointed = pointedRunSurface(event)
      if (pointed)
        publishPlacementSurface(
          new Vector3(event.position[0], pointed.worldY, event.position[2]),
          UP,
        )
      const at = pointed?.localPoint ?? event.localPosition
      setAimed(at)
      last = { event, point: [at[0], at[2]] }
      return last.point
    }
    return installBrushInput({
      element: canvas,
      gesture,
      point: (event) => {
        if (placesOnSiteGround(kind))
          return siteGroundPoint(
            event,
            camera,
            canvas,
            useScene.getState().nodes[parentId as never],
          )
        const at = gridEventAt(event)
        return at && aim(at)
      },
      hover,
    })
  }, [gesture, camera, canvas, kind, parentId, hover])
  useEffect(() => {
    if (paints) return
    clearSurfacePlanSnapFeedback()
    return () => {
      useFenceCurveDraft.getState().reset()
      usePlacementPreview.getState().clear()
      clearPlacementSurface()
      // What was chosen for the next one goes with the tool.
      useEditor.getState().setToolDefaults(kind, null)
    }
  }, [paints, kind])
  return brush ? (
    <CanvasBrush {...{ ...brush, cursor, message, parentId }} />
  ) : (
    <CanvasDraft kind={kind} levelId={parentId} aimed={aimed} />
  )
}

function CanvasDraft({
  kind,
  levelId,
  aimed,
}: {
  kind: string
  levelId: string | null
  aimed?: GridEvent['localPosition']
}) {
  const node = usePlacementPreview((s) => s.node)
  const cursor = useFenceCurveDraft((s) => s.cursor)
  const defaults = useEditor((s) => s.toolDefaults[kind])
  const levelMode = useViewer((s) => s.levelMode)
  const nodes = useScene((s) => s.nodes)
  const height = [node, defaults, nodeRegistry.get(kind)?.defaults()]
    .map((of) => (of as { height?: unknown } | null | undefined)?.height)
    .find((value) => typeof value === 'number') as number | undefined
  const floor = levelId ? getLevelPresentationY(levelId, nodes, levelMode) : 0
  // A cursor the plan moved stands on the floor.
  const lift = cursor && aimed?.[0] === cursor[0] && aimed[2] === cursor[1] ? aimed[1] : floor
  return (
    <group>
      {node && (
        <group position-y={floor}>
          <Suspense fallback={null}>
            <DraftPreview invalid={false} node={node} />
          </Suspense>
        </group>
      )}
      {cursor && <CursorSphere height={height} position={[cursor[0], lift, cursor[1]]} />}
    </group>
  )
}

/**
 * The target on the Site ground: the editor's own cursor. Site metres; mount it under the scene
 * root, not under the active building.
 */
export function SiteGroundTarget({
  at,
  ground,
}: {
  at: Point | null
  ground: { heightAt: (x: number, z: number) => number }
}) {
  const [x, z] = at ?? []
  const y = at ? ground.heightAt(...at) : undefined
  useEffect(() => {
    if (x !== undefined && y !== undefined && z !== undefined)
      publishPlacementSurface(new Vector3(x, y, z), UP, 'surface')
    else clearPlacementSurface()
    return clearPlacementSurface
  }, [x, y, z])
  return <CursorSphere position={[x ?? 0, y ?? 0, z ?? 0]} visible={!!at} />
}

type BrushLook = {
  radius: number
  color: string
  cursor: Point | null
  message: string | null
}

function CanvasBrush({
  radius,
  color,
  cursor,
  message,
  parentId,
}: BrushLook & { parentId: string | null }) {
  const scene = useThree((state) => state.scene)
  const ground = resolveSiteGround(parentId, useScene.getState().nodes)
  const above = (x: number, z: number): [number, number, number] => [
    x,
    ground.heightAt(x, z) + 0.035,
    z,
  ]
  return createPortal(
    <group userData={{ pascalExport: 'strip' }}>
      <SiteGroundTarget at={cursor} ground={ground} />
      {cursor &&
        RINGS.map((fraction) => (
          <ToolPreviewLine
            color={color}
            key={fraction}
            lineWidth={2}
            opacity={ringOpacity(fraction)}
            points={Array.from({ length: 65 }, (_, i) =>
              above(
                cursor[0] + Math.cos((i * Math.PI) / 32) * radius * fraction,
                cursor[1] + Math.sin((i * Math.PI) / 32) * radius * fraction,
              ),
            )}
          />
        ))}
      {message && cursor && (
        <Html position={above(...cursor)} style={{ pointerEvents: 'none', width: 260 }}>
          <p className="rounded-lg bg-background p-2 text-xs text-foreground" role="status">
            {message}
          </p>
        </Html>
      )}
    </group>,
    scene,
  )
}

/** The plan side: strokes begun on it, and its brush. What is drawn shows as every plan ghost. */
export function PlanStroke({
  kind,
  drawingType,
}: {
  kind: string
  drawingType: 'floor-plan' | 'site-plan'
}) {
  const { gesture, brush, message, cursor, hover } = useStroke(kind)
  const groupRef = useRef<SVGGElement>(null)
  // The Site drawing is in Site metres already; a floor's is the building's.
  const buildingId = useViewer((s) => s.selection.buildingId)
  const building = useScene((s) =>
    buildingId && placesOnSiteGround(kind) && drawingType === 'floor-plan'
      ? s.nodes[buildingId]
      : null,
  ) as Parameters<typeof siteFrame>[0]
  useEffect(() => {
    const group = groupRef.current
    const svg = group?.ownerSVGElement
    if (!group || !svg) return
    return installBrushInput({
      element: svg,
      gesture,
      point: (event): Point | null => {
        const point = clientToPlan(event.clientX, event.clientY, group)
        return point && [...siteFrame(building)(...point)]
      },
      hover,
    })
  }, [gesture, building, hover])
  const [x, y] = cursor ? levelFrame(building)(...cursor) : []
  return (
    <g pointerEvents="none" ref={groupRef}>
      {brush &&
        cursor &&
        RINGS.map((fraction) => (
          <circle
            cx={x}
            cy={y}
            fill={brush.color}
            fillOpacity={0.035}
            key={fraction}
            r={brush.radius * fraction}
            stroke={brush.color}
            strokeOpacity={ringOpacity(fraction)}
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        ))}
      {message && cursor && (
        <text fill={TOOL_INVALID_COLOR} fontSize={0.18} x={x} y={y! - 0.25}>
          {message}
        </text>
      )}
    </g>
  )
}
