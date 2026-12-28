'use client'

import {
  type AnyNode,
  type BoundaryNode,
  isNativeWall,
  isRoomBoundary,
  type OpenWallEnd,
  openWallEnds,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useDrawingFamilyPreview } from '../lib/drawing-family-preview'
import {
  collapseMutualOpenWallEnds,
  joinOpenWallEnd,
  openWallEndKey,
  visibleOpenWallEnds,
} from '../lib/floorplan/open-wall-ends'
import { sfxEmitter } from '../lib/sfx-bus'
import useEditor from '../store/use-editor'
import useInteractionScope from '../store/use-interaction-scope'

const NO_ENDS: OpenWallEnd[] = []
const NO_NODES: AnyNode[] = []

let lastAnalysis: {
  levelId: string
  nodes: readonly AnyNode[]
  found: ReturnType<typeof openWallEnds>
} | null = null

/**
 * The room-graph pass behind the open-end markers, shared by the floor plan
 * and the 3D view: split view mounts both, and they must not pay for it twice.
 * `nodes` is the level's walls and separators plus what the walls host: an
 * opening can stop core squaring a corner, and the preview must land where
 * Join walls will. Recomputed only when one of those nodes changes (compared
 * by reference), never per frame or on unrelated edits.
 */
export function analyseOpenWallEnds(levelId: string, nodes: readonly AnyNode[]) {
  const last = lastAnalysis
  if (
    last &&
    last.levelId === levelId &&
    last.nodes.length === nodes.length &&
    last.nodes.every((node, index) => node === nodes[index])
  ) {
    return last.found
  }
  const found = openWallEnds(Object.fromEntries(nodes.map((node) => [node.id, node])), levelId)
  lastAnalysis = { levelId, nodes, found }
  return found
}

/** Farther from a wall than this (m), another has no say in what its ends meet. */
const NEAR = 1

/** Where a wall runs, with room for its bend, as [least, most] along each axis. */
const extentOf = ({ start, end, ...wall }: BoundaryNode) => {
  const bend = 'curveOffset' in wall ? Math.abs(wall.curveOffset ?? 0) : 0
  return [0, 1].map(
    (axis) =>
      [
        Math.min(start[axis]!, end[axis]!) - bend,
        Math.max(start[axis]!, end[axis]!) + bend,
      ] as const,
  )
}
type Extent = ReturnType<typeof extentOf>
const isNear = (a: Extent, b: Extent) =>
  a.every(([least, most], axis) => least <= b[axis]![1] + NEAR && b[axis]![0] <= most + NEAR)

/**
 * The ends that still stand while the analysis catches up with an edit: no wall near theirs was
 * changed, added or taken away since, nor anything in one, which decides how they join. The rest
 * wait for the new answer, not at the old place.
 */
export function standingOpenWallEnds(
  ends: OpenWallEnd[],
  analysed: readonly AnyNode[],
  nodes: readonly AnyNode[],
): OpenWallEnd[] {
  if (analysed === nodes) return ends
  const was = new Set(analysed),
    now = new Set(nodes)
  const changed = new Set<string | null>()
  for (const node of [...analysed, ...nodes])
    if (!was.has(node) || !now.has(node)) changed.add(node.id).add(node.parentId)
  const walls = new Map<string, Extent>()
  for (const node of nodes) if (isRoomBoundary(node)) walls.set(node.id, extentOf(node))
  // Where they were, and where they are.
  const edited = [...analysed, ...nodes].flatMap((node) =>
    changed.has(node.id) && isRoomBoundary(node) ? [extentOf(node)] : [],
  )
  return ends.filter(({ wallId }) => {
    const wall = walls.get(wallId)
    return !!wall && !edited.some((other) => isNear(wall, other))
  })
}

/** Moving, placing, reshaping or dragging a handle: the markers step aside. */
export function useOpenWallEndsSuppressed(): boolean {
  return useInteractionScope(
    (state) =>
      state.scope.kind === 'moving' ||
      state.scope.kind === 'placing' ||
      state.scope.kind === 'reshaping' ||
      state.scope.kind === 'handle-drag',
  )
}

export type OpenWallEndsState = {
  /** The wall tool (any variant) or Divide is active. */
  drawing: boolean
  /** A wall or divide segment is mid-draft: markers stay visible but out of the way. */
  drafting: boolean
  /** Ends to mark, mutual pairs collapsed to the end that slides straight. */
  ends: OpenWallEnd[]
  /** Walls on the active level that bound no room. */
  roomlessWallIds: string[]
  /** Whether the overlay is up at all (drawing, or a near miss to show). */
  shown: boolean
}

/**
 * Open wall ends on the active level and when to show them. On while walls or
 * rooms are being drawn; otherwise only when a wall that bounds no room has a
 * near miss.
 */
export function useOpenWallEnds(): OpenWallEndsState {
  const levelId = useViewer((state) => state.selection.levelId)
  const mode = useEditor((state) => state.mode)
  const tool = useEditor((state) => state.tool)
  const spaces = useEditor(
    useShallow((state) => Object.values(state.spaces).filter((space) => space.levelId === levelId)),
  )
  const isDividing = useInteractionScope((state) => state.scope.kind === 'room-divide')
  const dividingDraft = useInteractionScope(
    (state) => state.scope.kind === 'room-divide' && state.scope.points.length > 0,
  )
  const wallDrafting = useDrawingFamilyPreview((state) => !!state.preview?.points.length)
  // Walls and separators first, then every node a wall hosts — one flat list,
  // so a door moving re-runs the analysis but an unrelated item edit does not.
  const analysisNodes = useScene(
    useShallow((state) => {
      const level = levelId ? state.nodes[levelId as AnyNode['id']] : undefined
      if (level?.type !== 'level') return [] as AnyNode[]
      const boundaries = level.children
        .map((id) => state.nodes[id])
        .filter((node): node is BoundaryNode => !!node && isRoomBoundary(node))
      const hosted = boundaries.flatMap((node) =>
        isNativeWall(node)
          ? node.children
              .map((id) => state.nodes[id])
              .filter((child): child is AnyNode => child !== undefined)
          : [],
      )
      return [...boundaries, ...hosted]
    }),
  )
  const boundaries = useMemo(() => analysisNodes.filter(isRoomBoundary), [analysisNodes])

  const drawing = (mode === 'build' && tool === 'wall') || isDividing
  const roomWallIds = useMemo(() => {
    const ids = new Set<string>()
    for (const space of spaces) for (const wallId of space.wallIds) ids.add(wallId)
    return ids
  }, [spaces])
  const roomlessWallIds = useMemo(
    () =>
      boundaries
        .filter((node) => isNativeWall(node) && !roomWallIds.has(node.id))
        .map((node) => node.id as string),
    [boundaries, roomWallIds],
  )
  const hasWalls = boundaries.some((node) => isNativeWall(node))
  const shouldAnalyse = !!levelId && hasWalls && (drawing || roomlessWallIds.length > 0)
  // The markers are a hint: the edited walls are shown first, then the ends are looked for.
  const settledNodes = useDeferredValue(analysisNodes, NO_NODES)
  const openEnds = useMemo(() => {
    if (!shouldAnalyse || !levelId || !settledNodes.length) return NO_ENDS
    const { ends, joined } = analyseOpenWallEnds(levelId, settledNodes)
    return visibleOpenWallEnds(
      standingOpenWallEnds(ends, settledNodes, analysisNodes),
      roomWallIds,
      drawing,
    ).map(joined)
  }, [shouldAnalyse, levelId, settledNodes, analysisNodes, roomWallIds, drawing])
  const ends = useMemo(() => {
    const walls = new Map(boundaries.map((node) => [node.id as string, node]))
    return collapseMutualOpenWallEnds(openEnds, (wallId) => {
      const wall = walls.get(wallId)
      return isNativeWall(wall) ? [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]] : null
    })
  }, [openEnds, boundaries])

  return {
    drawing,
    drafting: (drawing && wallDrafting) || dividingDraft,
    ends,
    roomlessWallIds,
    shown: drawing || ends.length > 0,
  }
}

const HOVER_RELEASE_MS = 250

function clearReleaseTimer(timer: { current: ReturnType<typeof setTimeout> | null }) {
  if (timer.current) clearTimeout(timer.current)
  timer.current = null
}

/**
 * Hover / pin / join for one view's markers — the floor plan and the 3D view
 * each keep their own, so hovering a dot in one does not pop a pill in the
 * other. A pinned pill closes on Escape or a press outside any
 * `[data-open-wall-end]` element.
 */
export function useOpenWallEndFocus(ends: readonly OpenWallEnd[], drafting: boolean) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const [pinnedKey, setPinnedKey] = useState<string | null>(null)
  const [refusal, setRefusal] = useState<{ key: string; message: string } | null>(null)
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimer = () => clearReleaseTimer(releaseTimer)
  useEffect(() => () => clearReleaseTimer(releaseTimer), [])

  const activeKey = pinnedKey ?? hoveredKey
  const activeEnd = drafting
    ? null
    : (ends.find((end) => end.candidate && openWallEndKey(end) === activeKey) ?? null)

  useEffect(() => {
    if (!pinnedKey) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[data-open-wall-end]')) return
      setPinnedKey(null)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [pinnedKey])

  useEffect(() => {
    if (!activeEnd) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      clearReleaseTimer(releaseTimer)
      setPinnedKey(null)
      setHoveredKey(null)
      setRefusal(null)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [activeEnd])

  return {
    activeKey,
    activeEnd,
    refusal: activeEnd && refusal?.key === openWallEndKey(activeEnd) ? refusal.message : null,
    keepHover: (key: string) => {
      clearTimer()
      setHoveredKey(key)
    },
    releaseHover: () => {
      clearTimer()
      releaseTimer.current = setTimeout(() => setHoveredKey(null), HOVER_RELEASE_MS)
    },
    togglePin: (key: string) => setPinnedKey((current) => (current === key ? null : key)),
    pin: (key: string) => setPinnedKey(key),
    join: (end: OpenWallEnd) => {
      const key = openWallEndKey(end)
      const message = joinOpenWallEnd(end)
      setRefusal(message ? { key, message } : null)
      if (message) return
      sfxEmitter.emit('sfx:structure-build')
      setPinnedKey(null)
      setHoveredKey(null)
    },
  }
}
