'use client'

import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  editRecord,
  emitter,
  type GridEvent,
  generateId,
  isToolKey,
  keyTurn,
  levelBaseElevationAt,
  type NodeEvent,
  nodeRegistry,
  type PlacementEditPlan,
  placementChoiceIndex,
  relativeSurfaceFrame,
  resolveCeilingHeight,
  sampleFenceSpline,
  spatialGridManager,
  TUNING,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import { transformPoint } from '@pascal-app/core/procedural-items'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { context as CanvasContext } from '@react-three/fiber'
import {
  type ComponentType,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useSyncExternalStore,
} from 'react'
import { Matrix4, Vector3 } from 'three'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import {
  clearPlacementSurface,
  publishPlacementSurface,
} from '../../../lib/active-placement-surface'
import { continuationContextOf } from '../../../lib/continuation'
import {
  createDrawingFamilyController,
  type DrawingInput,
  type DrawingPoint,
  type DrawingPreview,
} from '../../../lib/drawing-family'
import { useDrawingFamilyPreview } from '../../../lib/drawing-family-preview'
import { drawingHost, drawingTarget } from '../../../lib/drawing-hit'
import {
  drawingOutlineAdvice,
  drawingOutlineContinues,
  drawingOutlineJoins,
  drawingOutlineReachesBelow,
  drawingOutlineSource,
  drawingOutlineTab,
  drawingOutlineTurns,
  drawsByPoints,
  outlineExtension,
  subscribeToDrawingOutline,
  useDrawingOutline,
} from '../../../lib/drawing-outline'
import { legExtension, placementOf } from '../../../lib/drawing-outline-extension'
import { outlineSnapTargets } from '../../../lib/drawing-outline-targets'
import { pulledLeg, useDrawingPull } from '../../../lib/drawing-pull'
import { strokeExtension } from '../../../lib/drawing-recipe'
import { createRunController, type RunSource } from '../../../lib/drawing-run'
import { drawingSnapTargets, snapDrawnPoint } from '../../../lib/drawing-snap'
import {
  familyGroundPoint,
  familySurfacePoint,
  storeyPointer,
  storeySurfacePoint,
} from '../../../lib/family-surface-point'
import { same } from '../../../lib/gesture-changes'
import { getGridEventScreenProjection } from '../../../lib/grid-event-presentation'
import { goesAlongJoined, joinedEndSnapper } from '../../../lib/joined-end-snap'
import { selectPlacedNode } from '../../../lib/level-selection'
import { playRotationKeySFX } from '../../../lib/node-rotation'
import { nodeWith } from '../../../lib/node-with'
import { onePress } from '../../../lib/one-press'
import {
  authoredPlacementPoint,
  presentedPlacementPoint,
} from '../../../lib/placement-presentation'
import { toLocal } from '../../../lib/placement-scene'
import { publishRunSurface, stepNominalRunSize } from '../../../lib/run/run-geometry'
import { swallowNextClick } from '../../../lib/swallow-click'
import { toolShortcutLabel } from '../../../lib/tool-shortcuts'
import useEditor, {
  isAngleSnapActive,
  isGridSnapActive,
  isMagneticSnapActive,
} from '../../../store/use-editor'
import { useFloorplanDraftPreview } from '../../../store/use-floorplan-draft-preview'
import useInteractionScope, { useDrawnHole } from '../../../store/use-interaction-scope'
import usePlacementPreview, {
  type PlacementPreviewDimension,
} from '../../../store/use-placement-preview'
import {
  PLACEMENT_TYPING_LENGTH_ANGLE,
  type PlacementTypingField,
  type PlacementTypingReadings,
  routePlacementTypingKey,
  typedPlacementValues,
  usePlacementTyping,
} from '../../../store/use-placement-typing'
import { visibleScene } from '../../../store/view-layout'
import { CursorSphere } from '../shared/cursor-sphere'
import { DraftAxisGuides } from '../shared/draft-axis-guides'
import { DrawingSurfaceCorners, useDrawnSurfaceStorey } from '../shared/drawing-surface-corners'
import {
  type DrawnRunPlane,
  drawnRunPlane,
  floorRunBase,
  holdsGround,
  pointedRunSurface,
  pulledRunPlane,
} from '../shared/drawn-run-base'
import { publishHorizontalConstructionPlane } from '../shared/horizontal-construction-plane'
import { PlacementDimensionGuides } from '../shared/placement-dimension-guides'
import { PlacementTypingEntry } from '../shared/placement-typing-entry'
import { ToolPreviewLine } from '../shared/tool-preview-line'
import { GeometryPreview } from './family-geometry-preview'
import { RunCursor } from './run-cursor'
import { CanvasStroke } from './stroke-tool'

const identity = {
  position: [0, 0, 0] as [number, number, number],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as [[number, number, number], [number, number, number], [number, number, number]],
}

/** The length and the direction typed for the next leg; what cannot be placed is a leg of no length. */
function typedLeg(): { length: number | null; heading: number | null } {
  const [length, heading] = typedPlacementValues()
  if (length === undefined || heading === undefined) return { length: 0, heading: null }
  return { length, heading }
}

/** Something read from a kind's tool options, or from the editor's own modes, kept up to date. */
export function useToolOptions<T>(definition: AnyNodeDefinition | undefined, read: () => T): T {
  const options = definition?.toolOptions
  // One subscription per definition: a fresh callback each render would resubscribe every option.
  const subscribe = useCallback(
    (onChange: () => void) => {
      // A kind's drawing mode, where it has some, is the editor's.
      const stops = [
        useEditor.subscribe(onChange),
        ...(options ?? []).map((option) => option.subscribe(onChange)),
      ]
      return () => {
        for (const stop of stops) stop()
      }
    },
    [options],
  )
  return useSyncExternalStore(subscribe, read, read)
}

/**
 * Whether a drawing kind is drawing its outline. One whose tool is not ready (a lawn set to paint)
 * is drawn by a held stroke in both views; readiness follows the kind's tool options.
 */
export const useDrawingFamilyReady = (definition: AnyNodeDefinition | undefined): boolean =>
  useToolOptions(definition, () => definition?.toolReady?.() ?? true)

/** The node a kind is drawn in: the one of its scope that holds what is selected. */
export function drawingParentId(
  definition: AnyNodeDefinition | undefined,
  {
    levelId,
    buildingId,
    of,
  }: { levelId?: string | null; buildingId?: string | null; of?: string | null },
): string | null {
  const parentKind = definition?.floorplanScope ?? 'level'
  const get = (id: string) => useScene.document.get(id as AnyNodeId)
  let id =
    of ??
    levelId ??
    buildingId ??
    useScene.getState().rootNodeIds.find((root) => get(root)?.type === parentKind) ??
    null
  while (id && get(id)?.type !== parentKind) id = get(id)?.parentId ?? null
  return id
}

/** Both adapters mount this controller; only the visible input owner subscribes. */
export function DrawingFamilyTool({ headless = false }: { headless?: boolean }) {
  const tool = useEditor((s) => s.tool)
  const levelId = useViewer((s) => s.selection.levelId)
  const drawingHole = useDrawnHole()
  const definition = drawingHole ? undefined : nodeRegistry.get(tool ?? '')
  const ready = useDrawingFamilyReady(definition)
  useDrawnSurfaceStorey()
  if (!ready)
    // The plan view mounts its own side of the stroke (`floorplan-registered-tool-layer`).
    return headless || !tool || !strokeExtension(tool) ? null : (
      <CanvasStroke key={`${tool}:${levelId}`} kind={tool} />
    )
  return (
    <>
      {!headless && <DrawingSurfaceCorners />}
      <DrawingFamilyDraft headless={headless} />
    </>
  )
}

type DraftComponent = ComponentType<{ node: AnyNode; invalid?: boolean }>
const draftPreviews = new WeakMap<object, DraftComponent>()

/** A plan can draft nodes of several kinds: each one shows its own kind's preview. */
export function DraftPreview({ node, invalid }: { node: AnyNode; invalid: boolean }) {
  const load = nodeRegistry.forNode(node)?.preview
  let Preview: DraftComponent = GeometryPreview
  if (load) {
    Preview = draftPreviews.get(load) ?? (lazy(load) as DraftComponent)
    draftPreviews.set(load, Preview)
  }
  return <Preview invalid={invalid} node={node} />
}

/** The length read beside a side: lifted clear of it, on its outer side. */
function sideLength(
  id: string,
  start: readonly [number, number, number],
  end: readonly [number, number, number],
  inside?: readonly [number, number, number],
): PlacementPreviewDimension[] {
  const length = Math.hypot(...end.map((v, i) => v - start[i]!))
  if (length <= 0.05) return []
  const normal = [-(end[2] - start[2]) / length, (end[0] - start[0]) / length] as const
  // A side of a closed shape is measured outside it.
  const inward =
    inside && (inside[0] - start[0]) * normal[0] + (inside[2] - start[2]) * normal[1] > 0
  return [
    {
      id,
      start: [start[0], start[1] + 0.22, start[2]],
      end: [end[0], end[1] + 0.22, end[2]],
      offsetNormal: inward ? [-normal[0], -normal[1]] : [...normal],
      offsetDistance: 0.25,
      value: length,
    },
  ]
}

/** The leg under way, from the last corner to the pointer. */
function drawnLeg({ cursor, points }: DrawingPreview) {
  const last = points.at(-1)
  if (!cursor || !last) return null
  const start = Math.hypot(last[0] - cursor[0], last[2] - cursor[2]) < 0.001 ? points.at(-2) : last
  return start ? { start, end: cursor } : null
}

/** The leg as the typed fields read it: its length and its heading, as `typedLeg` takes them. */
function legReading(preview: DrawingPreview): PlacementTypingReadings {
  const leg = drawnLeg(preview)
  if (!leg) return [null, null]
  const [dx, dy, dz] = leg.end.map((v, i) => v - leg.start[i]!) as [number, number, number]
  // Whole degrees first: a hair under a full turn reads 0, as it is typed.
  const degrees = (Math.round((Math.atan2(dz, dx) * 180) / Math.PI) + 360) % 360
  return [Math.hypot(dx, dy, dz), (degrees * Math.PI) / 180]
}

/** What is measured while drawing: the leg under way, or the two sides a corner is pulling. */
function drawnLengths(preview: DrawingPreview): PlacementPreviewDimension[] {
  const { cursor, points, outline } = preview
  // Being typed, it reads in the fields.
  if (!cursor || usePlacementTyping.getState().isActive) return []
  if (points.length === 1 && outline?.length === 4)
    return [
      ...sideLength('drawing-length', outline[1]!, outline[2]!, outline[0]),
      ...sideLength('drawing-width', outline[2]!, outline[3]!, outline[0]),
    ]
  const leg = drawnLeg(preview)
  return leg ? sideLength('drawing-length', leg.start, leg.end) : []
}

const drawnVertices = (preview: DrawingPreview): DrawingPoint[] => {
  if (preview.outline?.length) return preview.outline
  const vertices = [...preview.points, ...(preview.cursor ? [preview.cursor] : [])]
  if (!preview.curve || vertices.length < 2) return vertices
  const y = vertices[0]![1]
  return sampleFenceSpline(vertices.map(([x, , z]) => [x, z])).map((at) => [at.x, y, at.y])
}

/** The node the points are measured from: a plan may put what it builds somewhere else. */
const drawingParent = (preview: DrawingPreview | null) =>
  preview?.parentId ?? preview?.nodes[0]?.parentId

/** World poses with the draft's own plan applied: its new nodes, its changes and its moves. */
function previewPoses(preview: DrawingPreview, nodes: Readonly<Record<string, AnyNode>>) {
  const overlay = editRecord(nodes as Record<string, AnyNode>)
  for (const [id, patch] of Object.entries(preview.overrides))
    if (nodes[id]) overlay[id] = nodeWith(nodes[id], patch)
  for (const draft of [...preview.nodes, ...preview.drafts]) overlay[draft.id] = draft
  return worldPoses(overlay, { explicitParents: true })
}

const frameMatrix = ({ axes, position }: ReturnType<typeof relativeSurfaceFrame>) =>
  new Matrix4().fromArray([...axes[0], 0, ...axes[1], 0, ...axes[2], 0, ...position, 1])

/** Where a draft carried by another draft stands, in the frame both are drafted in. */
export function draftFrame(
  { id }: AnyNode,
  drafts: readonly AnyNode[],
  frameId: string,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  const overlay = editRecord(nodes as Record<string, AnyNode>)
  for (const draft of drafts) overlay[draft.id] = draft
  const poses = worldPoses(overlay, { explicitParents: true })
  return frameMatrix(
    relativeSurfaceFrame(poses.pose(id) ?? identity, poses.pose(frameId) ?? identity),
  )
}

function DrawingFamilyDraft({ headless }: { headless: boolean }) {
  const tool = useEditor((s) => s.tool)
  const levelId = useViewer((s) => s.selection.levelId)
  const buildingId = useViewer((s) => s.selection.buildingId)
  const canvas = useContext(CanvasContext)
  const scene = useEditor(visibleScene)
  const holeId = useDrawnHole()
  const holeOutline = useInteractionScope((s) =>
    s.scope.kind === 'reshaping' ? s.scope.outline : undefined,
  )
  const node = holeId ? useScene.document.get(holeId) : undefined
  const definition = node ? nodeRegistry.forNode(node) : nodeRegistry.get(tool ?? '')
  const outline = useSyncExternalStore(
    subscribeToDrawingOutline,
    () => (holeId ? (holeOutline ?? 'polygon') : tool ? drawingOutlineSource(tool) : 'polygon'),
    () => 'polygon' as const,
  )
  // One leg or a chain of them, changed while drawing, goes on with what is drawn.
  const source =
    outline === 'line' && tool && !drawingOutlineJoins(tool) ? ('polygon' as const) : outline
  const preview = useDrawingFamilyPreview((s) => s.preview)
  const extension = !holeId && tool ? legExtension(tool) : undefined
  const recipe = extension?.recipe
  const section = recipe?.section
  const Picture = extension?.Preview
  // The canvas stays mounted behind the plan. A recipe keeps its anchor there across layouts.
  const ownsInput = recipe ? !headless : headless === (scene === '2d')
  useEffect(() => {
    const family = placementOf(definition)
    if (
      !definition ||
      (!recipe && family?.family !== 'draw-area' && family?.family !== 'draw-along-path')
    )
      return
    if (!ownsInput) return
    if (holeId && (family?.family !== 'draw-area' || !family.options.holes || !node)) return
    const parentKind = definition.floorplanScope ?? 'level'
    const groundScoped = parentKind === 'site'
    const parentId = drawingParentId(definition, { of: node?.parentId, levelId, buildingId })
    if (!parentId) return
    if (definition.drafting)
      useInteractionScope.getState().begin({ kind: 'drafting', tool: definition.kind })
    let turns = 0
    let legEvent: GridEvent | undefined
    let mesh: object | undefined
    let space = false
    let rightPress: { x: number; y: number; time: number } | null = null
    let last: DrawingInput | null = null
    let lastView: '2d' | '3d' | undefined
    const below = !holeId && drawingOutlineReachesBelow(tool!)
    const joins = !holeId && drawingOutlineJoins(tool!)
    /** A line of the storey: its points catch as its kind says, and it stands on what it starts on. */
    const line = !holeId && !joins && !!definition.pointSnap
    const rides = joins || line
    const captureTargets = () =>
      recipe
        ? undefined
        : below
          ? outlineSnapTargets(parentId)
          : drawingSnapTargets(parentId, holeId ?? undefined)
    let targets = captureTargets()
    let highlighted = ''
    const highlight = (ids: readonly string[] = []) => {
      const next = ids.join()
      if (next === highlighted) return
      highlighted = next
      useViewer.getState().setPreviewSelectedIds([...ids])
    }
    let finished = false
    const finishTool = () => {
      finished = true
      if (holeId) useInteractionScope.getState().end()
      else {
        useEditor.getState().setTool(null)
        useEditor.getState().setMode('select')
      }
    }
    const seed = () =>
      node ??
      (definition.schema.parse({
        ...definition.defaults(),
        ...useEditor.getState().toolDefaults[tool!],
        id: generateId(definition.kind),
        type: definition.kind,
        parentId,
      }) as AnyNode)
    /** How high the surface a hole is cut in lies. */
    const holeHeight = () =>
      family?.family === 'draw-area' && family.options.elevation === 'ceiling'
        ? resolveCeilingHeight(node as never, useScene.getState().nodes)
        : Number((node as Record<string, unknown> | undefined)?.elevation ?? 0)
    // The pointer is read on the surface being cut, not on the floor behind it.
    const publishHoleSurface = ([x, , z]: readonly [number, number, number] = [0, 0, 0]) => {
      const parent =
        worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(parentId) ?? identity
      publishPlacementSurface(
        new Vector3(...transformPoint(parent, [x, holeHeight(), z])),
        new Vector3(0, 1, 0),
        'fixed-plane',
      )
    }
    if (holeId) publishHoleSurface()
    const show = (next: DrawingPreview | null) => {
      useDrawingFamilyPreview.setState({ preview: next })
      highlight(next?.targetIds)
      if (section) {
        const a = next?.points[0],
          b = next?.cursor
        useFloorplanDraftPreview.getState().setRunDraft(
          a && b
            ? [
                [a[0], a[2]],
                [b[0], b[2]],
              ]
            : null,
        )
        if (b) publishRunSurface(next?.sample?.surface ?? null, b, parentId as AnyNodeId)
        else clearPlacementSurface()
        if (!next) usePlacementTyping.getState().clear()
      } else if (holeId) publishHoleSurface(next?.cursor ?? undefined)
      else if (!next?.cursor) {
        // A line hovers on the surface it points at before it has begun.
        if (!rides) clearPlacementSurface()
      } else if (groundScoped && next.cursor) {
        const nodes = useScene.getState().nodes
        const parent = worldPoses(nodes, { explicitParents: true }).pose(parentId) ?? identity
        const point = transformPoint(parent, familyGroundPoint(nodes[parentId], next.cursor))
        publishPlacementSurface(new Vector3(...point), new Vector3(0, 1, 0), 'surface')
      }
      let reasonAt: [number, number, number] | null = null
      if (next && !next.valid && next.cursor && levelId) {
        const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
        const from = relativeSurfaceFrame(
          poses.pose(parentId) ?? identity,
          poses.pose(levelId) ?? identity,
        )
        const [x, y, z] = next.cursor
        reasonAt = from.position.map(
          (v, i) => v + x * from.axes[0][i]! + y * from.axes[1][i]! + z * from.axes[2][i]!,
        ) as [number, number, number]
      }
      usePlacementPreview.getState().setValidity(next?.valid ?? true, next?.reason, reasonAt)
      useEditor.getState().setDraftVertexCount(next?.points.length ?? 0)
      const drawn = next?.nodes.at(-1)
      if (next && joins) {
        // Its sides are drawn as they are: the kind's own plan symbol would join them to the whole
        // level at every pointer move.
        usePlacementPreview.getState().set(null, null, drawnLengths(next))
      } else if (next && drawn)
        usePlacementPreview.getState().set(drawn, null, drawnLengths(next), next.drafts)
      // Nothing to build yet still has a reason to give.
      else if (next) usePlacementPreview.getState().set(null)
      else usePlacementPreview.getState().clear()
      const typing = usePlacementTyping.getState()
      typing.setProjectedPosition(next?.cursor ?? null)
      if (next && typing.isActive) typing.setFieldDefaults(legReading(next))
    }
    let runEvent: Parameters<typeof drawnRunPlane>[2] = null
    const makeRun = () => {
      if (!family?.family) throw new Error('A joined run needs a drawing definition.')
      const { create } = family
      if (!create)
        throw new Error(`"${definition.kind}" joins what it draws and has no plan for it.`)
      const snapEnd = joinedEndSnapper(definition.kind, parentId)
      return createRunController<DrawnRunPlane>({
        source: source as RunSource,
        seed,
        create: (drawn, nodes, outline) => create(drawn, nodes, outline) as PlacementEditPlan,
        look: (drawn) =>
          family.placedFields?.(drawn, {
            nodes: useScene.getState().nodes,
            supportElevation: null,
          }) ?? {},
        snap: (input, points, run) =>
          snapEnd({
            raw: [input.point[0], input.point[2]],
            points,
            alt: !!input.alt,
            directed: source !== 'rectangle',
            run,
            length: input.length,
            heading: input.heading,
          }),
        covered: (start, end) => goesAlongJoined(definition.kind, parentId, start, end),
        baseAt: (point, targetIds) => drawnRunPlane(point, targetIds, runEvent),
        pull: () => {
          const { pull } = useDrawingPull.getState()
          return pull?.kind === definition.kind
            ? { ...pull, base: pulledRunPlane(pull.sourceId, pull.start, !headless) }
            : null
        },
        onPreview: show,
      })
    }
    const context = continuationContextOf(definition.kind)
    const make = () => {
      if (recipe) {
        return createDrawingFamilyController({
          onPreview: show,
          leg: {
            kind: definition.kind,
            defaults(patch) {
              const editor = useEditor.getState()
              editor.setToolDefaults(definition.kind, {
                ...editor.toolDefaults[definition.kind],
                ...patch,
              })
            },
            parentId,
            recipe,
            options: () => ({
              ...useEditor.getState().toolDefaults[definition.kind],
              ...(context && { continuation: useEditor.getState().getContinuation(context) }),
              turns,
            }),
            placed(ids, leave) {
              if (section) usePlacementTyping.getState().clear()
              if (leave) finishTool()
              if (ids.length === 1) selectPlacedNode(ids[0] as AnyNodeId)
              else useViewer.getState().setSelection({ selectedIds: [...ids] })
            },
          },
        })
      }
      if (joins) return makeRun()
      if (!family?.family) throw new Error('An outline needs a drawing definition.')
      targets = captureTargets()
      return createDrawingFamilyController({
        node: seed(),
        definition: family,
        hole: !!holeId,
        curve: source === 'curve',
        single: () => !holeId && drawingOutlineSource(tool!) === 'line',
        ...(line && {
          line: {
            snap: snapDrawnPoint,
            // A press in the plan view points at no height, whatever else is on screen.
            baseAt: (point) =>
              runEvent?.event.localRay ? drawnRunPlane(point, [], runEvent) : floorRunBase(point),
          },
        }),
        outline:
          source === 'polygon' || source === 'line' || source === 'curve'
            ? undefined
            : {
                source,
                below,
                turned: () => useDrawingOutline.getState().turned,
                ...(!holeId && {
                  advice: (point) =>
                    drawingOutlineAdvice(tool!, parentId, useScene.getState().nodes, point),
                }),
              },
        onPreview: show,
      })
    }
    let controller = make()
    const completed = (result: string[] | { selectExisting: string }) => {
      if ('selectExisting' in result) {
        usePlacementTyping.getState().clear()
        finishTool()
        selectPlacedNode(result.selectExisting as AnyNodeId)
        return
      }
      const ids = result
      if (!ids.length) return
      usePlacementTyping.getState().clear()
      // The next one is drawn with the same tool, and nothing drawn gets in its way.
      if (joins) return
      // A kind with drawing modes of its own keeps to the one picked. A curve is bent next.
      const repeats =
        continuationContextOf(tool!) === 'point'
          ? useEditor.getState().continuationByContext.point === 'repeat'
          : source !== 'curve'
      if (!holeId && repeats) {
        controller = make()
        return
      }
      if (!holeId && drawingOutlineContinues(tool!)) controller = make()
      else finishTool()
      // What was drawn can land on another level (a roof goes above the walls it covers).
      if (ids.length === 1) selectPlacedNode(ids[0] as AnyNodeId)
      else useViewer.getState().setSelection({ selectedIds: ids })
    }
    /**
     * The pointer left the view, or moves the camera. What is being typed goes on standing where
     * it was: it belongs to the leg, and Enter places it wherever the pointer is.
     */
    const pointerGone = () => {
      if (usePlacementTyping.getState().isActive) return false
      last = null
      legEvent = mesh = undefined
      controller.leave()
      return true
    }
    const navigating = (native?: {
      shiftKey?: boolean
      ctrlKey?: boolean
      metaKey?: boolean
      buttons?: number
    }) =>
      space ||
      native?.shiftKey ||
      !!((native?.buttons ?? 0) & 6) ||
      useViewer.getState().cameraDragging
    /**
     * Each point of a line lies on the surface it points at. A joined run keeps to the plane it
     * started on.
     */
    const runInput = (event: GridEvent, clicked: boolean): Partial<DrawingInput> => {
      const held = controller.base() as DrawnRunPlane | null
      const pointed =
        headless || (held && joins && !(clicked && !holdsGround(held)))
          ? null
          : pointedRunSurface(event)
      const rests = !!held && !(line && pointed)
      runEvent = headless ? null : { event, pointed }
      if (rests && held.plane) publishHorizontalConstructionPlane(event, held.plane)
      else if (pointed)
        publishPlacementSurface(
          new Vector3(event.position[0], pointed.worldY, event.position[2]),
          new Vector3(0, 1, 0),
        )
      const [x, y, z] = (!rests && pointed?.localPoint) || event.localPosition
      return { point: [x, y, z], cap: held ? (pointed?.elevation ?? held.elevation) : null }
    }
    const inputFor = (event: GridEvent, clicked = false): DrawingInput | null => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (navigating(native)) {
        press.interrupt()
        native?.preventDefault?.()
        pointerGone()
        return null
      }
      if (recipe) {
        const nodes = useScene.getState().nodes
        const hit = 'node' in event ? (event as NodeEvent) : undefined
        if (hit) mesh = native
        else if (!clicked && native && mesh === native) return null
        legEvent = event
        const projection = getGridEventScreenProjection(event)
        const view = projection ? '2d' : '3d'
        lastView = view
        const over = hit?.node.id ?? event.surfaceHit?.hostId
        const world = hit
          ? authoredPlacementPoint(event.position, over, nodes)
          : familySurfacePoint(event, undefined, nodes)
        const raw = toLocal(world, parentId, nodes)
        const step = !native?.altKey && isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
        const point = raw.map((v, i) =>
          step && i !== 1 ? Math.round(v / step) * step : v,
        ) as DrawingPoint
        const host = drawingHost(event, world, nodes)
        return {
          point,
          gridStep: step,
          canvas: projection ? undefined : canvas?.getState(),
          event,
          alt: native?.altKey,
          screenY: projection?.pointer[1] ?? native?.clientY,
          angleSnap: !native?.altKey && (isAngleSnapActive() || step > 0),
          sample: { point, raw, view, host },
          screen:
            projection?.pointer ??
            (native?.clientX == null ? undefined : [native.clientX, native.clientY]),
          ...typedLeg(),
          modifiers: {
            altKey: !!native?.altKey,
            shiftKey: native?.shiftKey,
            ctrlKey: native?.ctrlKey,
            metaKey: native?.metaKey,
          },
        }
      }
      if (joins)
        return {
          point: [0, 0, 0],
          gridStep: 0,
          angleSnap: false,
          alt: native?.altKey,
          ...typedLeg(),
          ...runInput(event, clicked),
        }
      if (line) {
        if (targets?.nodes !== useScene.getState().nodes) targets = captureTargets()
        return {
          targets,
          magnetic: isMagneticSnapActive(),
          gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
          angleSnap: isAngleSnapActive(),
          alt: native?.altKey,
          ...typedLeg(),
          point: event.localPosition,
          ...runInput(event, clicked),
        }
      }
      const nodes = useScene.getState().nodes
      // A leg going straight up or down takes its height from the pointer, wherever that is.
      const rises = 'rising' in controller && controller.rising()
      const onStorey =
        parentId === levelId && !holeId && !rises
          ? storeySurfacePoint(event, parentId, nodes)
          : null
      const local =
        onStorey?.point ??
        relativeSurfaceFrame(
          {
            ...identity,
            position: familySurfacePoint(event, groundScoped ? nodes[parentId] : undefined, nodes),
          },
          worldPoses(nodes, { explicitParents: true }).pose(parentId) ?? identity,
        ).position
      /**
       * What a shape started here lies on: the slab under the pointer, else the surface of the storey
       * it points at, else what the storey stands on.
       */
      let storeyElevation: number | null = null
      const floor = () => {
        const storeyId = levelId ?? parentId
        const surface = spatialGridManager.getPointedSupportSurface(
          storeyId,
          [local[0], 1_000_000, local[2]],
          [0, -1, 0],
        )
        storeyElevation = levelBaseElevationAt(nodes, storeyId, local[0], local[2])
        if (surface.slabId) return surface.elevation
        return onStorey?.onSurface ? local[1] : storeyElevation
      }
      if (onStorey && !onStorey.onSurface && family?.family === 'draw-along-path')
        local[1] = floor()
      let support: number | null = null
      if (family?.family === 'draw-area') {
        if (holeId) support = holeHeight()
        else if (useEditor.getState().toolDefaults[tool!]?.recessed) support = 0
        else if (family.options.elevation === 'ground' && groundScoped) {
          support = familyGroundPoint(nodes[parentId], local)[1]
        } else if (family.options.elevation === 'ground') {
          support = floor()
        } else if (family.options.elevation === 'ceiling') {
          support = resolveCeilingHeight(seed() as never, useScene.getState().nodes)
        } else support = 0
      }
      if (targets?.nodes !== useScene.getState().nodes) targets = captureTargets()
      return {
        targets,
        screenY: native?.clientY,
        magnetic: isMagneticSnapActive(),
        point: local,
        pointer: storeyPointer(event, parentId, nodes),
        supportElevation: support,
        storeyElevation,
        gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : 0,
        angleSnap: isAngleSnapActive(),
        alt: native?.altKey,
        ...typedLeg(),
      }
    }
    const move = (event: GridEvent) => {
      const input = inputFor(event)
      if (input) {
        last = input
        if (heldPull()) pulledLeg.place = placePulledLeg
        controller.move(input)
      }
    }
    const place = (input: DrawingInput, double = false) => {
      completed(controller.click(input, double))
      // What was typed for a refused leg stays, to be corrected.
      if (!section && controller.preview()?.valid !== false) usePlacementTyping.getState().clear()
    }
    const click = (event: GridEvent) => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (native?.ctrlKey || native?.metaKey) return
      const clicked = inputFor(event, true)
      // The canvas also reports the grid behind a mesh. Only a new move or a change
      // of view replaces the visible hit.
      const visible =
        !('node' in event) &&
        last?.sample?.host &&
        useScene.document.get(last.sample.host.id) &&
        last.sample.view === clicked?.sample?.view &&
        (last.screen
          ? last.screen[0] === native?.clientX && last.screen[1] === native?.clientY
          : !section)
          ? last
          : null
      const input = drawingTarget(visible, clicked)
      if (!input) return
      last = input
      if (typedPlacementValues().includes(undefined)) return
      place(input, (native?.detail ?? 0) >= 2)
    }
    // Taken twice, a press lands on its own point, which finishes the drawing.
    const press = onePress()
    const gridClick = (event: GridEvent) => {
      if (heldPull() || press.isAnswered()) return
      press.answer()
      click(event)
    }
    const doubleClick = (event: GridEvent) => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (native?.ctrlKey || native?.metaKey || navigating(native)) return
      if (!press.lost) {
        if (section) drop()
        else completed(controller.finish())
      }
    }
    const hit = (event: NodeEvent, commit: boolean) => {
      if (navigating(event.nativeEvent?.nativeEvent ?? event.nativeEvent)) return
      const grid = recipe ? event : ({ ...event, localPosition: event.position } as GridEvent)
      if (commit) {
        if (press.isAnswered()) return
        press.answer()
        click(grid)
        // Done on the release, the tool is gone when the press's own click comes, which would
        // clear the selection.
        if (finished) swallowNextClick(event.nativeEvent?.nativeEvent ?? null)
        event.stopPropagation()
      } else move(grid)
    }
    const hitMove = (event: NodeEvent) => hit(event, false)
    const hitClick = (event: NodeEvent) => hit(event, true)
    const hitLeave = (event: NodeEvent) => {
      if (event.node.id === last?.sample?.host?.id) pointerGone()
    }
    const refreshTyped = () => {
      if (!last) return
      last = { ...last, ...typedLeg() }
      controller.move(last)
    }
    /** A curve is taken back point by point, everything else at once. */
    const drop = () => {
      usePlacementTyping.getState().clear()
      if (source === 'curve' && controller.preview()?.points.length) {
        controller.backspace()
        return true
      }
      return controller.cancel()
    }
    const cancel = () => {
      const held = drop()
      if (section && !held) return
      markToolCancelConsumed()
      if (!held) {
        finishTool()
        if (lastView === '3d') useViewer.getState().setSelection({ selectedIds: [] })
      }
    }
    const toolCancel = (event?: { history: true }) => {
      // With nothing drawn yet, undo goes ahead and the tool stays in hand.
      if (event?.history && !holeId) {
        if (drop()) markToolCancelConsumed()
      } else cancel()
    }
    /** A leg of a line or an outline has a length and a direction to type; one going up, a length. */
    const beginTyping = (activeField: PlacementTypingField) => {
      if (!(recipe?.takesLength ?? drawsByPoints(source)) || !controller.preview()?.points.length)
        return false
      const labels = PLACEMENT_TYPING_LENGTH_ANGLE
      usePlacementTyping.getState().begin({
        labels: section || controller.rising() ? labels.slice(0, 1) : labels,
        activeField,
      })
      return true
    }
    const placeTyped = () => {
      const typed = typedPlacementValues()
      if (!last || typed.includes(undefined) || !(typed[0] || typed[1] != null)) return
      completed(controller.click(last))
      if (section && usePlacementTyping.getState().isActive) return
      usePlacementTyping.getState().clear()
      last = { ...last, length: null, heading: null }
    }
    const key = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return
      if (event.key === 'Enter') event.preventDefault()
      if (!usePlacementTyping.getState().isActive && (event.ctrlKey || event.metaKey)) return
      if (event.code === 'Space' && !usePlacementTyping.getState().isActive) {
        space = true
        press.interrupt()
        return
      }
      if (recipe?.takesLength === false && /^(?:[0-9.,]|Backspace|Enter)$/.test(event.key)) {
        // Keep a digit from switching phase, or Backspace from deleting the selection.
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      const active = !!controller.preview()?.points.length
      if (section && !event.altKey) {
        const size = isToolKey(event.key, 'larger') ? 1 : isToolKey(event.key, 'smaller') ? -1 : 0
        if (size) {
          event.preventDefault()
          event.stopImmediatePropagation()
          const editor = useEditor.getState()
          const defaults = editor.toolDefaults[definition.kind] ?? {}
          const diameter = Number(defaults.diameter ?? definition.defaults().diameter)
          editor.setToolDefaults(definition.kind, {
            ...defaults,
            diameter: stepNominalRunSize(section.sizes, diameter, size),
          })
          return
        }
        if (
          active &&
          event.key.toUpperCase() === toolShortcutLabel('item') &&
          !usePlacementTyping.getState().isActive &&
          controller.preview()?.valid
        ) {
          event.preventDefault()
          event.stopImmediatePropagation()
          return
        }
      }
      const choice = definition.toolChoices?.find(
        (c) => c.key.toLowerCase() === event.key.toLowerCase(),
      )
      const turn =
        !holeId && outlineExtension(definition.kind)?.turns && recipe && keyTurn(event.key)
      if ((choice || turn) && !usePlacementTyping.getState().isActive) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (event.repeat) return
        if (choice) {
          const editor = useEditor.getState()
          const defaults = editor.toolDefaults[definition.kind] ?? {}
          const index = placementChoiceIndex(choice, defaults)
          editor.setToolDefaults(definition.kind, {
            ...defaults,
            ...choice.patches[(index + 1) % choice.patches.length],
          })
        } else if (turn) {
          turns += turn
          if (last) controller.move(last)
        }
        playRotationKeySFX()
        return
      }
      // Runs keep Tab for their arrows, including while a length is being entered.
      const typed =
        section && active && event.key === 'Tab'
          ? null
          : routePlacementTypingKey(event, {
              begin: beginTyping,
              tabBegins: !holeId && drawingOutlineTab(tool!) === 'angle',
            })
      if (typed === 'commit') placeTyped()
      // The first Esc takes back what was typed; the drawing goes on under the pointer.
      else if (typed && typed !== 'held') refreshTyped()
      if (typed || event.ctrlKey || event.metaKey) return
      if (event.key === 'Escape') {
        if (section && active) {
          event.preventDefault()
          event.stopImmediatePropagation()
          drop()
        }
        return
      }
      if (isToolKey(event.key, 'turn') && !event.repeat && !event.altKey) {
        if (holeId || !drawingOutlineTurns(tool!)) return
        event.preventDefault()
        event.stopImmediatePropagation()
        useDrawingOutline.getState().turn()
        playRotationKeySFX()
        return
      }
      // A rectangle or a picked boundary takes no ray or early finish.
      if (!drawsByPoints(source) && event.key !== 'Backspace') {
        if (event.key === 'Tab' || event.key === 'Enter') event.preventDefault()
        return
      }
      if (event.key === 'Tab' || event.key === 'Enter' || event.key === 'Backspace') {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (event.key === 'Tab') controller.cycleRay(event.shiftKey)
        else if (event.key === 'Enter') completed(controller.finish())
        else controller.backspace()
        return
      }
      if (
        isToolKey(event.key, 'vertical') &&
        ((section && active && !event.altKey) ||
          (family?.family === 'draw-along-path' && family.options.vertical))
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!event.repeat) controller.toggleVertical()
      }
    }
    const keyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') space = false
    }
    const leave = () => {
      if (pointerGone() && rides) clearPlacementSurface()
    }
    const heldPull = () => {
      const { pull } = useDrawingPull.getState()
      return joins && pull?.kind === definition.kind && pull.dragging ? pull : null
    }
    const placePulledLeg = () => {
      // Let go where nothing of it shows, there is nothing to place.
      if (!(last && controller.preview()?.cursor)) {
        controller.cancel()
        useDrawingPull.getState().pull?.end()
      } else if (!typedPlacementValues().includes(undefined)) place({ ...last, ...typedLeg() })
    }
    const blur = () => {
      space = false
      leave()
    }
    const pressed = (event: PointerEvent) => {
      if (event.button === 2)
        rightPress = { x: event.clientX, y: event.clientY, time: performance.now() }
    }
    const release = (event: PointerEvent) => {
      if (
        event.button === 2 &&
        rightPress &&
        performance.now() - rightPress.time < TUNING.press.cancelMs &&
        Math.hypot(event.clientX - rightPress.x, event.clientY - rightPress.y) <
          TUNING.press.cancelPx
      ) {
        controller.cancel()
        finishTool()
      }
      rightPress = null
    }
    // The HUD chip turns the form too; either way the draft follows.
    const stopTurn = useDrawingOutline.subscribe((state, before) => {
      if (state.turned !== before.turned) controller.refresh()
    })
    // A preset or an option picked with the tool already in hand is what gets drawn. A joined run
    // reads its values at every step.
    const stopPicked = useEditor.subscribe((state, before) => {
      if (holeId || state.tool !== tool) return
      if (recipe) {
        if (visibleScene(state) !== visibleScene(before)) pointerGone()
        const restart =
          context && state.continuationByContext[context] !== before.continuationByContext[context]
        if (restart) controller.cancel()
        if (
          restart ||
          !same(state.toolDefaults[tool!], before.toolDefaults[tool!]) ||
          state.snappingModeByContext !== before.snappingModeByContext ||
          state.gridSnapStep !== before.gridSnapStep
        ) {
          if (legEvent) move(legEvent)
          else controller.refresh()
        }
        return
      }
      if (state.toolDefaults[tool!] === before.toolDefaults[tool!]) return
      if ('reseed' in controller) controller.reseed(seed())
    })
    // What is pulled follows the node it is pulled from.
    const stopPull = useDrawingPull.subscribe(({ pull }, { pull: before }) => {
      if (joins && pull && before && pull.start !== before.start) controller.refresh()
    })
    // Capture prevents Backspace deleting the selected node before the family consumes it.
    window.addEventListener('keydown', key, true)
    window.addEventListener('keyup', keyUp)
    window.addEventListener('blur', blur)
    const unwatch = press.watch(navigating, pressed)
    window.addEventListener('pointerup', release, true)
    emitter.on('grid:leave', leave)
    emitter.on('grid:move', move)
    emitter.on('grid:click', gridClick)
    emitter.on('grid:double-click', doubleClick)
    // The grid's surface query already supplies the face in the storey's frame.
    // A mesh reports the same press earlier, in its own local coordinates.
    if (!rides && !definition.drafting?.surfaceQuery) {
      emitter.on('node:move', hitMove)
      emitter.on('node:leave', hitLeave)
      emitter.on('node:click', hitClick)
      emitter.on('node:pointerdown', press.down)
    }
    emitter.on('tool:cancel', toolCancel)
    return () => {
      stopTurn()
      if (definition.drafting)
        useInteractionScope
          .getState()
          .endIf((s) => s.kind === 'drafting' && s.tool === definition.kind)
      stopPicked()
      stopPull()
      if (pulledLeg.place === placePulledLeg) pulledLeg.place = null
      // A run just pulled out of a handle is the next mount's to draw: nothing has moved yet.
      const { pull } = useDrawingPull.getState()
      if (!pull?.dragging || controller.preview()?.cursor) controller.cancel()
      show(null)
      clearPlacementSurface()
      usePlacementTyping.getState().clear()
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('keyup', keyUp)
      window.removeEventListener('blur', blur)
      unwatch()
      window.removeEventListener('pointerup', release, true)
      emitter.off('grid:leave', leave)
      emitter.off('grid:move', move)
      emitter.off('grid:click', gridClick)
      emitter.off('grid:double-click', doubleClick)
      emitter.off('node:move', hitMove)
      emitter.off('node:leave', hitLeave)
      emitter.off('node:click', hitClick)
      emitter.off('node:pointerdown', press.down)
      emitter.off('tool:cancel', toolCancel)
    }
  }, [
    definition,
    levelId,
    tool,
    holeId,
    node,
    headless,
    ownsInput,
    canvas,
    buildingId,
    source,
    recipe,
    section,
  ])
  // What was chosen for this drawing lasts while its tool is armed: a view or an outline change
  // mounts the input again without starting over.
  useEffect(
    () => () => {
      const editor = useEditor.getState()
      if (!tool || (editor.mode === 'build' && editor.tool === tool)) return
      if (legExtension(tool)?.recipe.section) {
        const { continuation: _, ...rest } = editor.toolDefaults[tool] ?? {}
        editor.setToolDefaults(tool, rest)
      } else editor.setToolDefaults(tool, null)
      useDrawingOutline.getState().reset()
    },
    [tool],
  )
  if (headless || !preview || (scene === '2d' && !Picture)) return null
  const vertices = drawnVertices(preview)
  const joins = !holeId && !!tool && drawingOutlineJoins(tool)
  /** A straight leg of a line, set out against the axes. */
  const corner =
    !joins && !holeId && !preview.curve && definition?.pointSnap && preview.points.at(-1)
  const { cursor, pointed } = preview
  const closed = definition?.placement?.family === 'draw-area'
  const nodes = useScene.getState().nodes
  const parentId = drawingParent(preview) ?? levelId!
  const placed = Picture
    ? worldPoses(nodes, { explicitParents: true })
    : previewPoses(preview, nodes)
  // A draft may hang from a node the same plan creates or moves; its own gap is the parent's.
  const frameOf = (id: string) => {
    const pose = placed.pose(id) ?? placed.pose(parentId) ?? identity
    return frameMatrix(
      relativeSurfaceFrame(
        { ...pose, position: presentedPlacementPoint(pose.position, parentId, nodes) },
        buildingId ? (placed.pose(buildingId) ?? identity) : identity,
      ),
    )
  }
  const guide = preview.guide
  return (
    <>
      {!Picture && (
        <Suspense fallback={null}>
          {[...preview.nodes, ...preview.drafts].map((n) => (
            <group
              key={n.id}
              matrix={frameOf('position' in n ? n.id : (n.parentId ?? parentId))}
              matrixAutoUpdate={false}
            >
              <group position-y={preview.lift ?? 0}>
                <DraftPreview invalid={!preview.valid} node={n} />
              </group>
            </group>
          ))}
        </Suspense>
      )}
      <group matrix={frameOf(parentId)} matrixAutoUpdate={false}>
        {Picture && <Picture preview={preview} />}
        {guide && definition && (
          <RunCursor
            preview={preview}
            profile={{
              ...definition.defaults(),
              ...useEditor.getState().toolDefaults[definition.kind],
            }}
          />
        )}
        {corner && <DraftAxisGuides end={cursor} start={corner} />}
        {cursor && !guide && (
          <CursorSphere position={[cursor[0], pointed ?? cursor[1], cursor[2]]} />
        )}
        {!guide && !joins && vertices.length > 1 && (
          <ToolPreviewLine
            points={closed ? [...vertices, vertices[0]!] : vertices}
            color={preview.valid ? '#818cf8' : '#ef4444'}
            lineWidth={2}
          />
        )}
        {preview.cursor && <PlacementTypingEntry position={preview.cursor} />}
      </group>
    </>
  )
}

/** A straight side drawn as two points and a thickness shows how thick it will stand. */
export function PlanBands({
  nodes,
  at,
  stroke = '#818cf8',
}: {
  nodes: readonly AnyNode[]
  at: (point: readonly number[]) => string
  stroke?: string
}) {
  return nodes.map((node) => {
    const { start, end, thickness, path } = node as {
      start?: number[]
      end?: number[]
      thickness?: number
      path?: unknown
    }
    return start?.length === 2 && end?.length === 2 && thickness && !path ? (
      <polyline
        fill="none"
        key={node.id}
        points={`${at([start[0]!, 0, start[1]!])} ${at([end[0]!, 0, end[1]!])}`}
        stroke={stroke}
        strokeLinecap="square"
        strokeOpacity={0.35}
        strokeWidth={thickness}
      />
    ) : null
  })
}

export function DrawingFamilyPlanPreview() {
  const levelId = useViewer((s) => s.selection.levelId)
  const preview = useDrawingFamilyPreview((s) => s.preview)
  if (!preview) return null
  const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
  const frame = relativeSurfaceFrame(
    poses.pose(drawingParent(preview) ?? levelId!) ?? identity,
    poses.pose(levelId!) ?? identity,
  )
  const at = (p: readonly number[]) =>
    [0, 2]
      .map(
        (i) =>
          frame.position[i]! +
          p[0]! * frame.axes[0][i]! +
          p[1]! * frame.axes[1][i]! +
          p[2]! * frame.axes[2][i]!,
      )
      .join()
  const Shape = preview.outline?.length || preview.area ? 'polygon' : 'polyline'
  const stroke = preview.valid ? '#818cf8' : '#ef4444'
  return (
    <g data-drawing-plan-preview pointerEvents="none">
      <PlanBands at={at} nodes={preview.nodes} stroke={stroke} />
      <Shape
        points={drawnVertices(preview).map(at).join(' ')}
        fill="none"
        stroke={stroke}
        strokeWidth={2}
        vectorEffect="non-scaling-stroke"
      />
    </g>
  )
}

export function DrawingFamilyDimensions() {
  const preview = useDrawingFamilyPreview((s) => s.preview)
  const levelId = useViewer((s) => s.selection.levelId)
  const buildingId = useViewer((s) => s.selection.buildingId)
  const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
  const frame = relativeSurfaceFrame(
    poses.pose(drawingParent(preview) ?? levelId!) ?? identity,
    buildingId ? (poses.pose(buildingId) ?? identity) : identity,
  )
  return (
    <group matrix={frameMatrix(frame)} matrixAutoUpdate={false}>
      <PlacementDimensionGuides />
    </group>
  )
}
