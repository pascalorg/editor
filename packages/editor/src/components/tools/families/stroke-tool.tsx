'use client'

import {
  type AnyNode,
  type GridEvent,
  levelFrame,
  nodeRegistry,
  resolveSiteGround,
  siteFrame,
  usePascalI18n,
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
import { drawingParentId } from '../../../lib/drawing-parent'
import { recipeStroke, strokeExtension } from '../../../lib/drawing-recipe'
import { clientToPlan } from '../../../lib/floorplan/plan-coords'
import { groundHeightAt } from '../../../lib/ground-surface'
import { isOver, siteGroundPoint } from '../../../lib/site-ground-pointer'
import { placesOnSiteGround } from '../../../lib/site-ground-tools'
import { clearSurfacePlanSnapFeedback } from '../../../lib/surface-plan-snap'
import { TOOL_INVALID_COLOR } from '../../../lib/tool-preview-colors'
import useEditor from '../../../store/use-editor'
import useFenceCurveDraft from '../../../store/use-fence-curve-draft'
import { useFloorplanDraftPreview } from '../../../store/use-floorplan-draft-preview'
import usePlacementPreview from '../../../store/use-placement-preview'
import { VIEW_2D, VIEW_3D } from '../../../store/view-layout'
import { CursorSphere } from '../shared/cursor-sphere'
import { pointedRunSurface } from '../shared/drawn-run-base'
import { ToolPreviewLine } from '../shared/tool-preview-line'
import { DraftPreview, useToolOptions } from './drawing-family-tool'

type Point = [number, number]
const UP = new Vector3(0, 1, 0)

/** One held stroke of the armed kind's recipe, in the view its press lands in. */
function useStroke(kind: string, view: string) {
  const definition = nodeRegistry.get(kind)
  const { recipe, brush } = strokeExtension(kind)!
  const selection = useViewer((s) => s.selection)
  const parentId = useScene(() => {
    const { document } = useScene
    const { levelId, buildingId } = selection
    const chosen = levelId || buildingId ? drawingParentId(definition, selection) : null
    // Outside any site, a kind of the site goes to the only one.
    const root = chosen ? undefined : document.get(drawingParentId(definition, {}) ?? '')
    return chosen ?? (root && document.byKind(root.type).length === 1 ? root.id : null)
  })
  const radius = useToolOptions(definition, () => brush?.radius() ?? 0)
  const color = useToolOptions(definition, () => brush?.color() ?? '')
  const i18n = usePascalI18n()
  const [message, setMessage] = useState<((of: typeof i18n) => string) | null>(null)
  /** Where the brush is, in the parent's frame. */
  const [cursor, setCursor] = useState<Point | null>(null)
  // What is drawn has one cursor, kept for both views until it is somewhere else.
  const hover = brush ? setCursor : followDraft
  const gesture = useMemo(
    () =>
      createBrushGesture(
        recipeStroke({
          kind,
          recipe,
          parentId,
          paints: !!brush,
          say: (next) => setMessage(() => next),
          options: () =>
            Object.fromEntries((definition?.toolOptions ?? []).map((o) => [o.id, o.value()])),
        }),
        // A camera move lifts a brush; what is drawn goes on under the pointer.
        { view, isCameraDragging: brush ? undefined : () => false },
      ),
    [kind, recipe, parentId, brush, definition, view],
  )
  const look = brush && { radius, color }
  return { gesture, parentId, brush: look, message: message?.(i18n), cursor, hover }
}
const followDraft = (point: Point | null) => {
  const { points, setDraft } = useFenceCurveDraft.getState()
  // A held stroke moves it itself.
  if (point && !points.length) setDraft(points, point)
}
type Building = Parameters<typeof siteFrame>[0]
/** The building of a storey, whichever is selected. */
const buildingOf = (
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string | null,
  otherwise: string | null = null,
) => (nodes[nodes[levelId ?? '']?.parentId ?? otherwise ?? ''] ?? null) as Building
const RINGS = [0.25, 0.5, 0.75, 1]
const ringOpacity = (fraction: number) => (1 - fraction * 0.7) * 0.6

/** The canvas side: strokes begun on it, and what is drawn in either view. */
export function CanvasStroke({ kind }: { kind: string }) {
  const { gesture, parentId, brush, message, cursor, hover } = useStroke(kind, VIEW_3D)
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
        if (placesOnSiteGround(kind)) {
          const { nodes } = useScene.getState()
          return siteGroundPoint(event, camera, canvas, nodes[parentId as never], nodes)
        }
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
    <CanvasBrush {...brush} cursor={cursor} message={message} parentId={parentId} />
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
  const building = buildingOf(nodes, levelId)
  const lift = ([x, z]: Point) => {
    if (aimed?.[0] === x && aimed[2] === z) return aimed[1]
    // A cursor the plan moved stands on the ground there, or on the floor.
    const base = building?.position[1] ?? 0
    return (groundHeightAt(...siteFrame(building)(x, z), base + floor) ?? base + floor) - base
  }
  return (
    <group>
      {node && (
        <group position-y={floor}>
          <Suspense fallback={null}>
            <DraftPreview invalid={false} node={node} />
          </Suspense>
        </group>
      )}
      {cursor && <CursorSphere height={height} position={[cursor[0], lift(cursor), cursor[1]]} />}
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
  message?: string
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
  const { gesture, brush, message, cursor, hover } = useStroke(kind, VIEW_2D)
  const groupRef = useRef<SVGGElement>(null)
  // The Site drawing is in Site metres already; a floor's is the building's.
  const { buildingId, levelId } = useViewer((s) => s.selection)
  const building = useScene((s) =>
    placesOnSiteGround(kind) && drawingType === 'floor-plan'
      ? buildingOf(s.nodes, levelId, buildingId)
      : null,
  )
  const paints = !!brush
  useEffect(() => {
    const group = groupRef.current
    const svg = group?.ownerSVGElement
    if (!group || !svg) return
    return installBrushInput({
      element: svg,
      gesture,
      point: (event): Point | null => {
        // The press holds the pointer, and what is drawn stays in the drawing.
        if (!paints && !isOver(svg, event)) return null
        const point = clientToPlan(event.clientX, event.clientY, group)
        return point && [...siteFrame(building)(...point)]
      },
      hover,
    })
  }, [gesture, building, hover, paints])
  useEffect(
    () => () => {
      const plan = useFloorplanDraftPreview.getState()
      plan.setCursorPoint(null)
      plan.setCursorPosition(null)
    },
    [],
  )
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
