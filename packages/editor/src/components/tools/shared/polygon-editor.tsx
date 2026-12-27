import { emitter, type GridEvent, sceneRegistry } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { createPortal, type ThreeEvent, useFrame, useThree } from '@react-three/fiber'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  BoxGeometry,
  BufferGeometry,
  Float32BufferAttribute,
  type Group,
  type Line,
  type Object3D,
  OrthographicCamera,
  Vector3,
} from 'three'
import { EDITOR_LAYER } from '../../../lib/constants'
import type { GripPart } from '../../../lib/grip-spacing'
import { type HeldPress, holdPress, pressTravel } from '../../../lib/held-press'
import { outlineRefusal } from '../../../lib/outline-refusal'
import { pointOnLevel } from '../../../lib/point-on-level'
import { sayChanged } from '../../../lib/say-changed'
import { sfxEmitter } from '../../../lib/sfx-bus'
import usePlacementPreview from '../../../store/use-placement-preview'
import { VIEW_3D } from '../../../store/view-layout'
import {
  ARROW_COLOR as EDGE_ARROW_COLOR,
  ARROW_HOVER_COLOR as EDGE_ARROW_HOVER_COLOR,
  ARROW_SCALE as EDGE_ARROW_SCALE,
  HandleArrow,
  NO_RAYCAST,
} from '../../editor/handles/handle-arrow'
import { PointControl } from '../../editor/handles/point-control'
import { hoverPoint, revealRigGrips, spaceRigGrips } from '../../editor/handles/rig-grips'
import { snapToHalf } from '../item/placement-math'
import { suppressBoxSelectForPointer } from '../select/box-select-state'

const Y_OFFSET = 0.02

// Maps the screen-space direction of an edge's outward normal to the closest
// directional resize cursor, so an edge arrow advertises the axis it will
// actually drag along regardless of camera orbit. Input is an NDC delta
// (y up); the angle is folded to [0°, 180°) since resize cursors are
// bidirectional.
function resizeCursorForScreenDirection(dx: number, dy: number): string {
  const angle = ((((Math.atan2(dy, dx) * 180) / Math.PI) % 180) + 180) % 180
  if (angle < 22.5 || angle >= 157.5) return 'ew-resize'
  if (angle < 67.5) return 'nesw-resize'
  if (angle < 112.5) return 'ns-resize'
  return 'nwse-resize'
}

type PolygonPress = { pointerId: number; clientX?: number; clientY?: number; nativeEvent?: unknown }

type DragState = {
  isDragging: boolean
  mode: 'vertex' | 'polygon' | 'edge'
  vertexIndex: number | null
  edgeIndex?: number
  edgeNormal?: [number, number]
  initialPosition: [number, number]
  initialPolygon: Array<[number, number]>
  pointerId: number
  /**
   * From the ground point under the pointer at the press to the point grabbed
   * (a corner, or the outline's centre). A handle stands above the ground the
   * pointer is measured on, so those two differ; the drag keeps the difference
   * instead of throwing the corner onto the ground point behind the handle.
   */
  grabOffset?: [number, number]
}

export type PolygonEditorPlanPointSnapContext = {
  rawPoint: [number, number]
  gridPoint: [number, number]
  mode: DragState['mode']
  vertexIndex: number | null
  edgeIndex?: number
  initialPosition: [number, number]
  initialPolygon: Array<[number, number]>
  nativeEvent?: GridEvent['nativeEvent']
}

export interface PolygonEditorProps {
  polygon: Array<[number, number]>
  color?: string
  onPolygonChange: (polygon: Array<[number, number]>) => void
  /**
   * Fires on every drag tick with the in-flight polygon, then once with
   * `null` when the drag commits or is otherwise cleared. Hosts wire
   * this to `useLiveNodeOverrides` so the underlying mesh rebuilds at
   * pointer rate while `onPolygonChange` stays a single store commit
   * on release.
   */
  onPolygonPreview?: (polygon: ReadonlyArray<readonly [number, number]> | null) => void
  minVertices?: number
  /** Level ID to mount the editor to. If provided, uses createPortal for automatic level animation following. */
  levelId?: string
  /** Height of the surface being edited (e.g. slab elevation). Handles adapt to this. */
  surfaceHeight?: number
  /** Optional per-point surface height resolver (for sloped surfaces); falls back to `surfaceHeight`. */
  surfaceHeightAt?: (x: number, z: number) => number
  /** Whether to show the center handle that moves the entire polygon. */
  allowPolygonMove?: boolean
  /** Whether polygon edges can be dragged along their perpendicular normal. */
  allowEdgeMove?: boolean
  /** Called just before a vertex drag session starts. */
  onBeforeVertexDrag?: (vertexIndex: number, position: [number, number]) => void
  /** Called when a vertex handle enters or leaves hover. */
  onVertexHoverChange?: (vertexIndex: number | null) => void
  /** Called when a midpoint add-vertex handle enters or leaves hover. */
  onMidpointHoverChange?: (edgeIndex: number | null) => void
  /** Called when an edge move handle enters or leaves hover. */
  onEdgeHoverChange?: (edgeIndex: number | null) => void
  /** Called when any polygon drag starts or ends. */
  onDragStateChange?: (isDragging: boolean) => void
  /** Called once when a polygon drag starts. */
  onDragStart?: () => void
  /** Called once when a polygon drag commits on pointer release. */
  onDragCommit?: () => void
  /** Fires when a drag is called off (Escape, undo, a lost pointer): nothing was written. */
  onDragCancel?: () => void
  /** Whether to render the editor-owned polygon outline. */
  showBorderLine?: boolean
  /** Whether midpoint handles can add new vertices. */
  showMidpointHandles?: boolean
  /** Whether hovering a handle should also tint its connected edges and endpoint handles. */
  highlightConnectedHandles?: boolean
  /** Optional host-owned point snapper. Defaults to the existing half-grid snap. */
  resolvePlanPoint?: (context: PolygonEditorPlanPointSnapContext) => [number, number]
  /** The outline is only at hand, not being edited: its corners stay small until pointed at. */
  quiet?: boolean
}

/**
 * Generic polygon editor component for editing polygon vertices
 * Used by zone and site boundary editors
 */
const EDGE_HANDLE_HEIGHT = 0.06
const EDGE_HANDLE_THICKNESS = 0.12
const EDGE_HANDLE_GEOMETRY = new BoxGeometry(1, 1, 1)

// What each grip is, for the rules that keep the grips of a rig apart and show them (`rig-grips.ts`).
const CORNER: GripPart = { role: 'corner', rank: 0, shape: 'polygon' }
const ADDED: GripPart = { role: 'add', rank: 0, shape: 'polygon' }
const SIDE: GripPart = { role: 'side', rank: 1, shape: 'polygon' }
const WHOLE: GripPart = { role: 'whole', rank: 3 }
/** A pointer that is at nothing, in pixels. */
const FAR = [1e6, 1e6] as const

function getEdgeNormal(start: [number, number], end: [number, number]): [number, number] | null {
  const dx = end[0] - start[0]
  const dz = end[1] - start[1]
  const length = Math.hypot(dx, dz)
  if (length < 1e-6) return null

  return [-dz / length, dx / length]
}

function stopHandlePointerDown(event: ThreeEvent<PointerEvent>) {
  event.stopPropagation()
  suppressBoxSelectForPointer(event, { markHandled: false })
}

const MIN_HANDLE_HEIGHT = 0.15

/** Resolve a PolygonEditor handle height at (x, z), sampling `surfaceHeightAt` when provided. */
export function resolvePolygonHandleHeight(
  x: number,
  z: number,
  surfaceHeight: number,
  surfaceHeightAt?: (x: number, z: number) => number,
): number {
  const localHeight = surfaceHeightAt ? surfaceHeightAt(x, z) : surfaceHeight
  const safeHeight = Number.isFinite(localHeight) ? localHeight : surfaceHeight
  return Math.max(MIN_HANDLE_HEIGHT, safeHeight + 0.02)
}

export type PolygonHandlePlacement = {
  baseY: number
  centerY: number
  height: number
  topY: number
}

/**
 * Resolve base, center, top, and height for a PolygonEditor handle at (x, z).
 * For non-negative surfaces (`safeHeight >= 0`, including low ramp toes below
 * `MIN_HANDLE_HEIGHT`), the cylinder stands from `editY` up to
 * `editY + Math.max(MIN_HANDLE_HEIGHT, safeHeight + 0.02)` so low ramp handles
 * never sink below `editY` or into the slab. For recessed or descending
 * negative surfaces (`safeHeight < 0`), the cylinder base drops to
 * `editY + safeHeight` so handles stay anchored on the surface instead of
 * floating at `editY`.
 */
export function resolvePolygonHandlePlacement(
  x: number,
  z: number,
  editY: number,
  surfaceHeight: number,
  surfaceHeightAt?: (x: number, z: number) => number,
): PolygonHandlePlacement {
  const localHeight = surfaceHeightAt ? surfaceHeightAt(x, z) : surfaceHeight
  const safeHeight = Number.isFinite(localHeight) ? localHeight : surfaceHeight
  const baseY = editY + Math.min(0, safeHeight)
  const height = Math.max(MIN_HANDLE_HEIGHT, safeHeight + 0.02)
  return {
    baseY,
    centerY: baseY + height / 2,
    height,
    topY: baseY + height,
  }
}

function HighlightedEdgeSegment({
  end,
  endY,
  start,
  startY,
}: {
  end: [number, number]
  endY: number
  start: [number, number]
  startY: number
}) {
  const y0 = startY
  const y1 = endY
  const geometry = useMemo(() => {
    const nextGeometry = new BufferGeometry()
    nextGeometry.setAttribute(
      'position',
      new Float32BufferAttribute([start[0], y0, start[1], end[0], y1, end[1]], 3),
    )
    return nextGeometry
  }, [end, start, y0, y1])

  useEffect(() => () => geometry.dispose(), [geometry])

  return (
    <line
      // @ts-expect-error R3F <line> element conflicts with SVG <line> type
      frustumCulled={false}
      geometry={geometry}
      layers={EDITOR_LAYER}
      raycast={NO_RAYCAST}
      renderOrder={12}
    >
      <lineBasicNodeMaterial
        color={EDGE_ARROW_HOVER_COLOR}
        depthTest
        depthWrite={false}
        linewidth={4}
        opacity={0.95}
        transparent
      />
    </line>
  )
}

export const PolygonEditor: React.FC<PolygonEditorProps> = ({
  polygon,
  color = '#3b82f6',
  onPolygonChange,
  onPolygonPreview,
  minVertices = 3,
  levelId,
  surfaceHeight = 0,
  surfaceHeightAt,
  allowPolygonMove = false,
  allowEdgeMove = false,
  onBeforeVertexDrag,
  onVertexHoverChange,
  onMidpointHoverChange,
  onEdgeHoverChange,
  onDragStateChange,
  onDragStart,
  onDragCommit,
  onDragCancel,
  showBorderLine = true,
  showMidpointHandles = true,
  highlightConnectedHandles = false,
  resolvePlanPoint,
  quiet = false,
}) => {
  const [levelNode, setLevelNode] = useState<Object3D | null>(() =>
    levelId ? (sceneRegistry.nodes.get(levelId) ?? null) : null,
  )

  useEffect(() => {
    if (!levelId) {
      setLevelNode(null)
      return
    }

    let frameId = 0

    const resolveLevelNode = () => {
      const nextLevelNode = sceneRegistry.nodes.get(levelId) ?? null
      setLevelNode((currentLevelNode) => {
        if (currentLevelNode === nextLevelNode) {
          return currentLevelNode
        }
        return nextLevelNode
      })

      if (!nextLevelNode) {
        frameId = window.requestAnimationFrame(resolveLevelNode)
      }
    }

    resolveLevelNode()

    return () => {
      if (frameId) {
        window.cancelAnimationFrame(frameId)
      }
    }
  }, [levelId])

  // When using portal, edit at Y_OFFSET (local to level)
  // When not using portal, edit at world origin
  const editY = levelNode ? Y_OFFSET : 0

  const camera = useThree((state) => state.camera)

  // Handle-hover cursor, applied to document.body like the registry arrow
  // handles (see handle-arrow.tsx). Tracked in a ref so we only ever clear a
  // cursor we set ourselves.
  const activeBodyCursorRef = useRef<string | null>(null)
  const setBodyCursor = useCallback((cursor: string) => {
    activeBodyCursorRef.current = cursor
    document.body.style.cursor = cursor
  }, [])
  const clearBodyCursor = useCallback(() => {
    if (activeBodyCursorRef.current && document.body.style.cursor === activeBodyCursorRef.current) {
      document.body.style.cursor = ''
    }
    activeBodyCursorRef.current = null
  }, [])
  useEffect(() => () => clearBodyCursor(), [clearBodyCursor])

  const edgeResizeCursor = useCallback(
    (midpoint: [number, number], outwardNormal: [number, number]) => {
      const from = new Vector3(midpoint[0], editY, midpoint[1])
      const to = new Vector3(midpoint[0] + outwardNormal[0], editY, midpoint[1] + outwardNormal[1])
      if (levelNode) {
        levelNode.localToWorld(from)
        levelNode.localToWorld(to)
      }
      from.project(camera)
      to.project(camera)
      return resizeCursorForScreenDirection(to.x - from.x, to.y - from.y)
    },
    [camera, editY, levelNode],
  )

  // Local state for dragging
  const [dragState, setDragState] = useState<DragState | null>(null)
  const [previewPolygon, setPreviewPolygon] = useState<Array<[number, number]> | null>(null)
  const previewPolygonRef = useRef<Array<[number, number]> | null>(null)
  const previousInputDraggingRef = useRef(false)

  const onDragStateChangeRef = useRef(onDragStateChange)
  useEffect(() => {
    onDragStateChangeRef.current = onDragStateChange
  }, [onDragStateChange])

  const onDragStartRef = useRef(onDragStart)
  useEffect(() => {
    onDragStartRef.current = onDragStart
  }, [onDragStart])

  const onDragCommitRef = useRef(onDragCommit)
  useEffect(() => {
    onDragCommitRef.current = onDragCommit
  }, [onDragCommit])

  const onDragCancelRef = useRef(onDragCancel)
  useEffect(() => {
    onDragCancelRef.current = onDragCancel
  }, [onDragCancel])

  const onPolygonPreviewRef = useRef(onPolygonPreview)
  useEffect(() => {
    onPolygonPreviewRef.current = onPolygonPreview
  }, [onPolygonPreview])

  // An outline that crosses itself or encloses nothing is drawn red here, with why; the host never
  // hears of it, so nothing is built from it, and it is not written.
  const refusedRef = useRef(false)
  const polygonRef = useRef(polygon)
  const updatePreviewPolygon = useCallback(
    (nextPolygon: Array<[number, number]> | null) => {
      previewPolygonRef.current = nextPolygon
      setPreviewPolygon(nextPolygon)
      const reason = nextPolygon && outlineRefusal(nextPolygon, polygonRef.current)
      if (reason || refusedRef.current) {
        const [x, z] = cursorPositionRef.current
        usePlacementPreview
          .getState()
          .setValidity(!reason, reason, reason ? pointOnLevel(levelId ?? null, [x, 0, z]) : null)
      }
      refusedRef.current = !!reason
      // Notify the host so it can mirror the in-flight polygon onto
      // `useLiveNodeOverrides` (drag rebuilds the mesh at pointer rate)
      // and clear that override when we hand `null` back at commit /
      // cancel / external-undo time.
      onPolygonPreviewRef.current?.(reason ? null : nextPolygon)
    },
    [levelId],
  )

  // Keep ref in sync
  useEffect(() => {
    previewPolygonRef.current = previewPolygon
  }, [previewPolygon])

  useEffect(() => {
    polygonRef.current = polygon
  }, [polygon])

  const [hoveredVertex, setHoveredVertex] = useState<number | null>(null)
  const [hoveredMidpoint, setHoveredMidpoint] = useState<number | null>(null)
  const [hoveredEdge, setHoveredEdge] = useState<number | null>(null)
  // Read at the next press only: as state it re-rendered every handle on each pointer move.
  const cursorPositionRef = useRef<[number, number]>([0, 0])

  useEffect(() => {
    onVertexHoverChange?.(hoveredVertex)
  }, [hoveredVertex, onVertexHoverChange])

  useEffect(() => () => onVertexHoverChange?.(null), [onVertexHoverChange])

  useEffect(() => {
    onMidpointHoverChange?.(hoveredMidpoint)
  }, [hoveredMidpoint, onMidpointHoverChange])

  useEffect(() => () => onMidpointHoverChange?.(null), [onMidpointHoverChange])

  useEffect(() => {
    onEdgeHoverChange?.(hoveredEdge)
  }, [hoveredEdge, onEdgeHoverChange])

  useEffect(() => () => onEdgeHoverChange?.(null), [onEdgeHoverChange])

  const lineRef = useRef<Line>(null!)
  const previousPositionRef = useRef<[number, number] | null>(null)

  useEffect(() => {
    onDragStateChangeRef.current?.(dragState?.isDragging ?? false)
  }, [dragState?.isDragging])

  useEffect(
    () => () => {
      if (previewPolygonRef.current !== null) {
        onPolygonPreviewRef.current?.(null)
      }
      onDragStateChangeRef.current?.(false)
    },
    [],
  )

  // The ground point last reported under the pointer, unsnapped (plan metres).
  const lastPointerPointRef = useRef<[number, number] | null>(null)

  const startDrag = useCallback((nextDragState: DragState, press: PolygonPress) => {
    previousInputDraggingRef.current = useViewer.getState().inputDragging
    useViewer.getState().setInputDragging(true)
    // An edge drag already works from the pointer's own travel.
    const pointer = nextDragState.mode === 'edge' ? null : lastPointerPointRef.current
    setDragState(
      pointer
        ? {
            ...nextDragState,
            grabOffset: [
              nextDragState.initialPosition[0] - pointer[0],
              nextDragState.initialPosition[1] - pointer[1],
            ],
          }
        : nextDragState,
    )
    travelledRef.current = pressTravel(press)
    draggedRef.current = false
    pressRef.current = holdPress({
      kind: 'outline-drag',
      press,
      view: VIEW_3D,
      onRelease: () => {
        if (draggedRef.current) return commitRef.current()
        // A click: the corner an edge's middle showed under the press goes with it.
        dropDragRef.current()
        onDragCancelRef.current?.()
      },
      onCancel: () => {
        dropDragRef.current()
        onDragCancelRef.current?.()
      },
    })
    onDragStartRef.current?.()
  }, [])
  const travelledRef = useRef<ReturnType<typeof pressTravel>>(() => true)
  const draggedRef = useRef(false)
  const pressRef = useRef<HeldPress | null>(null)
  const commitRef = useRef(() => {})
  const dropDragRef = useRef(() => {})
  // The outline changed under the drag, or the editor went away: the press holds nothing any more.
  useEffect(() => {
    if (!dragState) pressRef.current?.end()
  }, [dragState])
  useEffect(() => () => pressRef.current?.cancel('unmount'), [])

  useEffect(() => {
    if (!dragState?.isDragging) return

    return () => {
      useViewer.getState().setInputDragging(previousInputDraggingRef.current)
    }
  }, [dragState?.isDragging])

  // Track the last polygon prop to detect external changes (undo/redo) or
  // our own post-commit prop update arriving while a preview is still in
  // flight. Either way, drop the stale preview/drag.
  //
  // This block runs during render, so it may only touch THIS component's
  // own state (setPreviewPolygon / setDragState — React re-renders in
  // place, which is the sanctioned "adjust state on prop change" pattern).
  // The host `onPolygonPreview(null)` notification clears
  // `useLiveNodeOverrides` — a store OTHER components subscribe to (e.g.
  // NodeArrowHandles) — so calling it here throws "Cannot update a
  // component while rendering a different component". Defer it to the
  // effect below.
  const lastPolygonRef = useRef(polygon)
  const pendingPreviewClearRef = useRef(false)
  if (polygon !== lastPolygonRef.current) {
    lastPolygonRef.current = polygon
    // `previewPolygonRef` is the synchronously-updated source of truth for
    // an in-flight preview (state can lag it by a render).
    if (previewPolygonRef.current !== null || previewPolygon !== null) {
      previewPolygonRef.current = null
      setPreviewPolygon(null)
      pendingPreviewClearRef.current = true
    }
    if (dragState) setDragState(null)
  }

  // Flush the deferred host preview-clear (see note above) after the
  // commit, where writing to other stores is allowed.
  useEffect(() => {
    if (pendingPreviewClearRef.current) {
      pendingPreviewClearRef.current = false
      if (draggedRef.current) sayChanged()
      onPolygonPreviewRef.current?.(null)
    }
  })

  // The polygon to display (preview during drag, or actual polygon)
  const displayPolygon = previewPolygon ?? polygon
  const refused = !!previewPolygon && !!outlineRefusal(previewPolygon, polygon)
  const bordered = showBorderLine || refused

  const polygonCenter = useMemo(() => {
    if (displayPolygon.length === 0) return [0, 0] as [number, number]
    let sumX = 0
    let sumZ = 0
    for (const [x, z] of displayPolygon) {
      sumX += x
      sumZ += z
    }
    return [sumX / displayPolygon.length, sumZ / displayPolygon.length] as [number, number]
  }, [displayPolygon])

  // Calculate midpoints for adding new vertices
  const midpoints = useMemo(() => {
    if (displayPolygon.length < 2) return []
    return displayPolygon.map(([x1, z1], index) => {
      const nextIndex = (index + 1) % displayPolygon.length
      const [x2, z2] = displayPolygon[nextIndex]!
      return [(x1! + x2) / 2, (z1! + z2) / 2] as [number, number]
    })
  }, [displayPolygon])

  const edgeHandles = useMemo(() => {
    if (displayPolygon.length < 2) return []

    let cx = 0
    let cz = 0
    for (const [x, z] of displayPolygon) {
      cx += x
      cz += z
    }
    cx /= displayPolygon.length
    cz /= displayPolygon.length

    return displayPolygon.flatMap(([x1, z1], index) => {
      const nextIndex = (index + 1) % displayPolygon.length
      const [x2, z2] = displayPolygon[nextIndex]!
      const dx = x2 - x1
      const dz = z2 - z1
      const length = Math.hypot(dx, dz)
      if (length < 1e-6) return []

      const midpoint: [number, number] = [(x1 + x2) / 2, (z1 + z2) / 2]
      // Outward normal: edge perpendicular flipped to point away from the
      // polygon centroid. Independent of winding order so arrows always
      // face outward even on hand-traced (mixed-winding) polygons.
      let nx = -dz / length
      let nz = dx / length
      if (nx * (midpoint[0] - cx) + nz * (midpoint[1] - cz) < 0) {
        nx = -nx
        nz = -nz
      }

      return [
        {
          index,
          length,
          midpoint,
          rotationY: -Math.atan2(dz, dx),
          outwardNormal: [nx, nz] as [number, number],
          outwardAngle: -Math.atan2(nz, nx),
        },
      ]
    })
  }, [displayPolygon])

  const activeVertexIndex = dragState?.mode === 'vertex' ? dragState.vertexIndex : hoveredVertex
  const activeEdgeIndex = dragState?.mode === 'edge' ? dragState.edgeIndex : hoveredEdge

  const highlightedEdgeIndices = useMemo(() => {
    const next = new Set<number>()
    const edgeCount = displayPolygon.length
    if (!highlightConnectedHandles || edgeCount < 2) return next

    if (activeVertexIndex !== null && activeVertexIndex !== undefined) {
      next.add(activeVertexIndex)
      next.add((activeVertexIndex - 1 + edgeCount) % edgeCount)
    }
    if (hoveredMidpoint !== null) {
      next.add(hoveredMidpoint)
    }
    if (activeEdgeIndex !== null && activeEdgeIndex !== undefined) {
      next.add(activeEdgeIndex)
    }

    return next
  }, [
    activeEdgeIndex,
    activeVertexIndex,
    displayPolygon.length,
    highlightConnectedHandles,
    hoveredMidpoint,
  ])

  const isVertexLinked = (index: number) =>
    highlightedEdgeIndices.has(index) ||
    highlightedEdgeIndices.has((index - 1 + displayPolygon.length) % displayPolygon.length)
  const [hoveredWhole, setHoveredWhole] = useState(false)
  const arrowScale = (camera instanceof OrthographicCamera ? 1 / camera.zoom : 1) * EDGE_ARROW_SCALE

  const rig = useRef<Group>(null)
  const dragging = dragState !== null
  useFrame(({ camera, size, pointer }) => {
    if (!rig.current) return
    if (!dragging) spaceRigGrips(rig.current, camera, size)
    revealRigGrips(
      rig.current,
      camera,
      size,
      // At hand only, it gains points where it is pointed at; edited, a finger sees them all.
      hoverPoint(pointer, size) ?? (quiet ? FAR : null),
      dragging,
    )
  })

  // Update vertex position using grid cursor position
  const handleVertexDrag = useCallback(
    (vertexIndex: number, position: [number, number]) => {
      const basePolygon = previewPolygonRef.current ?? polygon
      const newPolygon = [...basePolygon]
      newPolygon[vertexIndex] = position
      updatePreviewPolygon(newPolygon)
    },
    [polygon, updatePreviewPolygon],
  )

  const dropDrag = useCallback(() => {
    updatePreviewPolygon(null)
    setDragState(null)
    clearBodyCursor()
  }, [clearBodyCursor, updatePreviewPolygon])

  // Commit polygon changes
  const commitPolygonChange = useCallback(() => {
    if (previewPolygonRef.current && !refusedRef.current) {
      onPolygonChange(previewPolygonRef.current)
    }
    onDragCommitRef.current?.()
    dropDrag()
  }, [dropDrag, onPolygonChange])
  useEffect(() => {
    commitRef.current = commitPolygonChange
    dropDragRef.current = dropDrag
  }, [commitPolygonChange, dropDrag])

  // Handle adding a new vertex at midpoint
  const handleAddVertex = useCallback(
    (afterIndex: number, position: [number, number]) => {
      const basePolygon = previewPolygon ?? polygon
      const newPolygon = [
        ...basePolygon.slice(0, afterIndex + 1),
        position,
        ...basePolygon.slice(afterIndex + 1),
      ]

      updatePreviewPolygon(newPolygon)
      return {
        polygon: newPolygon,
        vertexIndex: afterIndex + 1,
      }
    },
    [polygon, previewPolygon, updatePreviewPolygon],
  )

  // Handle deleting a vertex
  const handleDeleteVertex = useCallback(
    (index: number) => {
      const basePolygon = previewPolygon ?? polygon
      if (basePolygon.length <= minVertices) return // Need at least minVertices points

      const newPolygon = basePolygon.filter((_, i) => i !== index)
      if (outlineRefusal(newPolygon, basePolygon)) return
      onPolygonChange(newPolygon)
      updatePreviewPolygon(null)
    },
    [polygon, previewPolygon, onPolygonChange, minVertices, updatePreviewPolygon],
  )

  // Listen to grid:move events to track cursor position
  useEffect(() => {
    const onGridMove = (event: GridEvent) => {
      const from = event.nativeEvent?.pointerId
      if (dragState?.isDragging && from !== undefined && from !== dragState.pointerId) return
      const point = levelNode ? event.localPosition : event.position
      const pointerPoint: [number, number] = [point[0], point[2]]
      lastPointerPointRef.current = pointerPoint
      if (dragState?.isDragging) {
        if (!travelledRef.current(event.nativeEvent)) return
        draggedRef.current = true
      }
      // What is dragged goes where the pointer went since the press, from where it was grabbed.
      const grabOffset = dragState?.isDragging ? dragState.grabOffset : undefined
      const rawPoint: [number, number] = grabOffset
        ? [pointerPoint[0] + grabOffset[0], pointerPoint[1] + grabOffset[1]]
        : pointerPoint
      // Snapping follows the active mode (snapToHalf returns raw in Off / non-grid);
      // no Shift bypass — Shift cycles the mode, Off is the bypass.
      const gridPoint: [number, number] = [snapToHalf(rawPoint[0]), snapToHalf(rawPoint[1])]
      const newPosition =
        dragState?.isDragging && resolvePlanPoint
          ? resolvePlanPoint({
              rawPoint,
              gridPoint,
              mode: dragState.mode,
              vertexIndex: dragState.vertexIndex,
              edgeIndex: dragState.edgeIndex,
              initialPosition: dragState.initialPosition,
              initialPolygon: dragState.initialPolygon,
              nativeEvent: event.nativeEvent,
            })
          : gridPoint

      // Play snap sound when cursor moves to a new grid cell during drag
      if (
        dragState?.isDragging &&
        previousPositionRef.current &&
        (newPosition[0] !== previousPositionRef.current[0] ||
          newPosition[1] !== previousPositionRef.current[1])
      ) {
        sfxEmitter.emit('sfx:grid-snap')
      }

      previousPositionRef.current = newPosition
      cursorPositionRef.current = newPosition

      // Update vertex position during drag
      if (dragState?.isDragging) {
        if (dragState.mode === 'vertex' && dragState.vertexIndex !== null) {
          handleVertexDrag(dragState.vertexIndex, newPosition)
        } else if (dragState.mode === 'polygon') {
          const deltaX = newPosition[0] - dragState.initialPosition[0]
          const deltaZ = newPosition[1] - dragState.initialPosition[1]
          updatePreviewPolygon(
            dragState.initialPolygon.map(([x, z]) => [x + deltaX, z + deltaZ] as [number, number]),
          )
        } else if (
          dragState.mode === 'edge' &&
          dragState.edgeIndex !== undefined &&
          dragState.edgeNormal
        ) {
          const [normalX, normalZ] = dragState.edgeNormal
          const pointerDeltaX = newPosition[0] - dragState.initialPosition[0]
          const pointerDeltaZ = newPosition[1] - dragState.initialPosition[1]
          const normalDistance = pointerDeltaX * normalX + pointerDeltaZ * normalZ
          const edgeStartIndex = dragState.edgeIndex
          const edgeEndIndex = (edgeStartIndex + 1) % dragState.initialPolygon.length
          const nextPolygon = dragState.initialPolygon.map((point, index) => {
            if (index !== edgeStartIndex && index !== edgeEndIndex) {
              return point
            }

            return [point[0] + normalX * normalDistance, point[1] + normalZ * normalDistance] as [
              number,
              number,
            ]
          })
          updatePreviewPolygon(nextPolygon)
        }
      }
    }

    emitter.on('grid:move', onGridMove)
    return () => {
      emitter.off('grid:move', onGridMove)
    }
  }, [dragState, handleVertexDrag, levelNode, resolvePlanPoint, updatePreviewPolygon])

  // Update line geometry when polygon changes
  useEffect(() => {
    if (!bordered || !lineRef.current || displayPolygon.length < 2) return

    const borderYAt = (x: number, z: number) => {
      if (!surfaceHeightAt) return editY + 0.01
      const localY = surfaceHeightAt(x, z)
      return editY + (Number.isFinite(localY) ? localY : surfaceHeight) + 0.01
    }

    const positions: number[] = []
    for (const [x, z] of displayPolygon) {
      positions.push(x!, borderYAt(x!, z!), z!)
    }
    // Close the loop
    const first = displayPolygon[0]!
    positions.push(first[0]!, borderYAt(first[0]!, first[1]!), first[1]!)

    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))

    lineRef.current.geometry.dispose()
    lineRef.current.geometry = geometry
  }, [bordered, displayPolygon, editY, surfaceHeight, surfaceHeightAt])

  if (displayPolygon.length < minVertices) return null

  const canDelete = displayPolygon.length > minVertices
  const handlePlacementAt = (x: number, z: number) =>
    resolvePolygonHandlePlacement(x, z, editY, surfaceHeight, surfaceHeightAt)
  const handleYAt = (x: number, z: number) =>
    surfaceHeightAt
      ? editY +
        (Number.isFinite(surfaceHeightAt(x, z)) ? surfaceHeightAt(x, z) : surfaceHeight) +
        0.01
      : editY + surfaceHeight + 0.01
  const edgeHandleYAt = (x: number, z: number) =>
    handlePlacementAt(x, z).topY - EDGE_HANDLE_HEIGHT / 2

  // The edge BAR and border line are visual only (raycast disabled) so they never steal clicks from
  // the points on them — a side is dragged by its arrow, which stands clear of it.
  const grabbed = (e: ThreeEvent<PointerEvent>) => {
    if (e.button !== 0 || pressRef.current?.active) return false
    stopHandlePointerDown(e)
    setHoveredEdge(null)
    return true
  }
  const editorContent = (
    <group ref={rig}>
      {/* Border line */}
      {bordered && (
        <line
          frustumCulled={false}
          layers={EDITOR_LAYER}
          raycast={NO_RAYCAST}
          // @ts-expect-error R3F <line> element conflicts with SVG <line> type
          ref={lineRef}
          renderOrder={10}
        >
          <bufferGeometry />
          <lineBasicNodeMaterial
            color={refused ? '#ef4444' : color}
            depthTest={false}
            depthWrite={false}
            linewidth={2}
            opacity={0.8}
            transparent
          />
        </line>
      )}

      {highlightConnectedHandles &&
        highlightedEdgeIndices.size > 0 &&
        Array.from(highlightedEdgeIndices).map((edgeIndex) => {
          const start = displayPolygon[edgeIndex]
          const end = displayPolygon[(edgeIndex + 1) % displayPolygon.length]
          if (!(start && end)) return null
          return (
            <HighlightedEdgeSegment
              end={end}
              endY={edgeHandleYAt(end[0], end[1])}
              key={`highlight-edge-${edgeIndex}`}
              start={start}
              startY={edgeHandleYAt(start[0], start[1])}
            />
          )
        })}

      {/* While one is dragged the others stay as marks of the outline. */}
      {displayPolygon.map((point, index) => {
        const held = dragState?.mode === 'vertex' && dragState.vertexIndex === index
        return (
          <group key={`vertex-${index}`} userData={{ grip: CORNER, gripHeld: held }}>
            <PointControl
              held={held}
              hover={hoveredVertex === index}
              onDoubleClick={(e) => {
                if (e.button !== 0) return
                e.stopPropagation()
                if (canDelete) handleDeleteVertex(index)
              }}
              onHoverChange={(hovered) => {
                activeBodyCursorRef.current = 'move'
                setHoveredVertex(hovered ? index : null)
              }}
              onPointerDown={(e) => {
                if (!grabbed(e)) return
                onBeforeVertexDrag?.(index, point)
                startDrag(
                  {
                    isDragging: true,
                    mode: 'vertex',
                    vertexIndex: index,
                    initialPosition: point,
                    initialPolygon: displayPolygon.map(([px, pz]) => [px, pz] as [number, number]),
                    pointerId: e.pointerId,
                  },
                  e,
                )
              }}
              position={[point[0], handleYAt(point[0], point[1]), point[1]]}
              kind={quiet && !isVertexLinked(index) ? 'quiet' : 'corner'}
            />
          </group>
        )
      })}

      {allowPolygonMove && (!dragState || dragState.mode === 'polygon') && (
        <group userData={{ grip: WHOLE }}>
          <HandleArrow
            cursor="move"
            hover={hoveredWhole || dragState?.mode === 'polygon'}
            onHoverChange={setHoveredWhole}
            onPointerDown={(e) => {
              if (!grabbed(e)) return
              startDrag(
                {
                  isDragging: true,
                  mode: 'polygon',
                  vertexIndex: null,
                  initialPosition: polygonCenter,
                  initialPolygon: displayPolygon.map(([px, pz]) => [px, pz] as [number, number]),
                  pointerId: e.pointerId,
                },
                e,
              )
            }}
            placement={{
              position: [
                polygonCenter[0],
                handleYAt(polygonCenter[0], polygonCenter[1]) + 0.08,
                polygonCenter[1],
              ],
              baseScale: arrowScale,
            }}
            shape="move-cross"
          />
        </group>
      )}
      {allowEdgeMove &&
        edgeHandles.map(({ index, length, midpoint, rotationY, outwardNormal, outwardAngle }) => {
          const held = dragState?.mode === 'edge' && dragState.edgeIndex === index
          const lit = held || hoveredEdge === index || highlightedEdgeIndices.has(index)
          const edgeStart = displayPolygon[index]
          const edgeEnd = displayPolygon[(index + 1) % displayPolygon.length]
          const edgeStartY = edgeStart
            ? edgeHandleYAt(edgeStart[0], edgeStart[1])
            : edgeHandleYAt(midpoint[0], midpoint[1])
          const edgeEndY = edgeEnd ? edgeHandleYAt(edgeEnd[0], edgeEnd[1]) : edgeStartY
          const edgeDy = edgeEndY - edgeStartY
          const localEdgeY = (edgeStartY + edgeEndY) / 2
          const edgeLength3D = Math.hypot(length, edgeDy)
          const edgePitch = Math.atan2(edgeDy, length)
          return (
            <Fragment key={`edge-${index}`}>
              <mesh
                geometry={EDGE_HANDLE_GEOMETRY}
                layers={EDITOR_LAYER}
                position={[midpoint[0], localEdgeY, midpoint[1]]}
                raycast={NO_RAYCAST}
                rotation={[0, rotationY, edgePitch]}
                scale={[edgeLength3D, EDGE_HANDLE_HEIGHT, EDGE_HANDLE_THICKNESS]}
              >
                <meshBasicMaterial
                  color={lit ? EDGE_ARROW_HOVER_COLOR : EDGE_ARROW_COLOR}
                  opacity={held ? 0.5 : lit ? 0.38 : 0.14}
                  transparent
                />
              </mesh>
              {/* The side's arrow points out of the outline; dragging it moves this side alone. */}
              <group userData={{ grip: SIDE, gripHeld: held }}>
                <HandleArrow
                  cursor="ew-resize"
                  hover={lit}
                  onHoverChange={(hovered) => setHoveredEdge(hovered ? index : null)}
                  onPointerEnter={() => setBodyCursor(edgeResizeCursor(midpoint, outwardNormal))}
                  onPointerLeave={() => {
                    if (!dragState) clearBodyCursor()
                  }}
                  onPointerDown={(e) => {
                    const start = displayPolygon[index]
                    const end = displayPolygon[(index + 1) % displayPolygon.length]
                    const edgeNormal = start && end && getEdgeNormal(start, end)
                    if (!grabbed(e) || !edgeNormal) return
                    startDrag(
                      {
                        isDragging: true,
                        mode: 'edge',
                        vertexIndex: null,
                        edgeIndex: index,
                        edgeNormal,
                        initialPosition: cursorPositionRef.current,
                        initialPolygon: displayPolygon.map(
                          ([px, pz]) => [px, pz] as [number, number],
                        ),
                        pointerId: e.pointerId,
                      },
                      e,
                    )
                  }}
                  placement={{
                    position: [midpoint[0], handleYAt(midpoint[0], midpoint[1]), midpoint[1]],
                    rotation: [0, outwardAngle, 0],
                    baseScale: arrowScale,
                  }}
                  shape="chevron"
                  thin
                />
              </group>
            </Fragment>
          )
        })}

      {showMidpointHandles &&
        !dragState &&
        midpoints.map((point, index) => (
          <group key={`midpoint-${index}`} userData={{ grip: ADDED }}>
            <PointControl
              hover={hoveredMidpoint === index}
              onHoverChange={(hovered) => {
                activeBodyCursorRef.current = 'move'
                setHoveredMidpoint(hovered ? index : null)
              }}
              onPointerDown={(e) => {
                if (!grabbed(e)) return
                onBeforeVertexDrag?.(index + 1, point)
                const inserted = handleAddVertex(index, point)
                startDrag(
                  {
                    isDragging: true,
                    mode: 'vertex',
                    vertexIndex: inserted.vertexIndex,
                    initialPosition: point,
                    initialPolygon: inserted.polygon,
                    pointerId: e.pointerId,
                  },
                  e,
                )
                setHoveredMidpoint(null)
              }}
              position={[point[0], handleYAt(point[0], point[1]), point[1]]}
              kind="add"
            />
          </group>
        ))}
    </group>
  )

  // Mount to level node if available, otherwise render at world origin
  return levelNode ? createPortal(editorContent, levelNode) : editorContent
}
