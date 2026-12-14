'use client'

import {
  type AnyNode,
  type AnyNodeId,
  HedgeNode,
  hedgeCentreline,
  type SceneApi,
} from '@pascal-app/core'
import {
  isAngleSnapActive,
  isGridSnapActive,
  isMagneticSnapActive,
  isTypingTarget,
  markToolCancelConsumed,
  useEditor,
  useInteractionScope,
  visibleScene,
} from '@pascal-app/editor'
import { useCallback, useEffect } from 'react'
import { create } from 'zustand'
import { placeHedge } from './placement'

type Point = [number, number]
/** A hedge being drawn on from one of its ends: the draft starts at that end. */
type Extension = { id: HedgeNode['id']; atStart: boolean }
type Draft = {
  points: Point[]
  hover: Point | null
  /** The open hedge end the pointer has snapped onto, marked with a ring as a fence's end is. */
  end: Point | null
  error: string | null
  extend: Extension | null
}

/** A click this close to the last point ends the line there instead of adding a point. */
const FINISH_RADIUS_M = 0.15
/** How near an open hedge's end the pointer must come to snap onto it (the fence's reach). */
const END_SNAP_RADIUS_M = 0.28

/** An end of an open hedge, in Site metres, and which end it is. */
export type HedgeEnd = { id: HedgeNode['id']; atStart: boolean; point: Point }
const MAX_POINTS = 64

export const useHedgeDraft = create<Draft>(() => ({
  points: [],
  hover: null,
  end: null,
  error: null,
  extend: null,
}))
let owners = 0
const resetDraft = () =>
  useHedgeDraft.setState({ points: [], hover: null, end: null, error: null, extend: null })

/**
 * Goes back to drawing an existing open hedge from one of its ends: each click adds a point
 * past that end, and finishing (Enter, or a click on the last point) adds them to the hedge.
 */
export function startHedgeExtension(hedge: HedgeNode, atStart: boolean) {
  const end = atStart ? hedge.path[0] : hedge.path.at(-1)
  if (hedge.closed || !end) return
  useHedgeDraft.setState({
    points: [[end[0], end[1]]],
    hover: null,
    end: null,
    error: null,
    extend: { id: hedge.id, atStart },
  })
  useEditor.getState().setTool('hedge')
}

const lineLength = (points: Point[]) =>
  points.reduce(
    (sum, point, index) =>
      index === 0
        ? 0
        : sum + Math.hypot(point[0] - points[index - 1]![0], point[1] - points[index - 1]![1]),
    0,
  )

/** Length of the hedge's smoothed centreline, which its openings are measured along. */
const centreLength = (hedge: HedgeNode, path: Point[]) =>
  lineLength(hedgeCentreline({ ...hedge, path }).points)

/**
 * The hedge with the drawn points added at the end it was drawn on from. Drawn on before its
 * start, its openings move by what that adds to the centreline, so each stays where it was planted.
 */
export function extendedHedge(hedge: HedgeNode, { atStart }: Extension, drawn: Point[]) {
  const added = drawn.slice(1)
  if (!atStart) return { path: [...hedge.path, ...added] as Point[] }
  const path = [...[...added].reverse(), ...hedge.path] as Point[]
  const shift = centreLength(hedge, path) - centreLength(hedge, hedge.path as Point[])
  return { path, gaps: hedge.gaps.map((gap) => ({ ...gap, at: gap.at + shift })) }
}

/** Where the hedge drawn on from ends now, if it can still be drawn on from there. */
const liveEnd = (hedge: HedgeNode, atStart: boolean): Point | undefined => {
  const end = atStart ? hedge.path[0] : hedge.path.at(-1)
  return !hedge.closed && end ? [end[0], end[1]] : undefined
}

/** The open hedge end nearest `point` within the snap reach, leaving out the hedge `skip`. */
export function nearestHedgeEnd(
  nodes: Readonly<Record<string, AnyNode>>,
  point: Point,
  skip?: string,
): HedgeEnd | null {
  let best: HedgeEnd | null = null
  let bestDistance = END_SNAP_RADIUS_M
  for (const node of Object.values(nodes)) {
    if (node?.type !== 'hedge' || node.id === skip || node.closed || node.path.length < 2) continue
    for (const atStart of [true, false]) {
      const end = atStart ? node.path[0] : node.path.at(-1)
      if (!end) continue
      const distance = Math.hypot(end[0] - point[0], end[1] - point[1])
      if (distance >= bestDistance) continue
      bestDistance = distance
      best = { id: node.id, atStart, point: [end[0], end[1]] }
    }
  }
  return best
}

/**
 * Where a drawn point lands: on an open hedge's end when the pointer comes near one (as a fence
 * snaps onto a fence's end) in any snapping mode but off, otherwise as `snapHedgeDraftPoint` puts
 * it. Alt keeps the raw cursor.
 */
export function resolveHedgeDraftPoint(
  nodes: Readonly<Record<string, AnyNode>>,
  point: Point,
  force = false,
): { point: Point; end: HedgeEnd | null } {
  const snapped = snapHedgeDraftPoint(point, force)
  if (!force && (isGridSnapActive() || isMagneticSnapActive() || isAngleSnapActive())) {
    // The pointer, or the grid point it is drawn at, resting near an end lands on it.
    const skip = useHedgeDraft.getState().extend?.id
    const end = nearestHedgeEnd(nodes, point, skip) ?? nearestHedgeEnd(nodes, snapped, skip)
    if (end) return { point: end.point, end }
  }
  return { point: snapped, end: null }
}

/** Both views snap in Site metres; Alt keeps the raw cursor. */
export function snapHedgeDraftPoint(point: Point, force = false): Point {
  if (force) return point
  const last = useHedgeDraft.getState().points.at(-1)
  if (last && isAngleSnapActive()) {
    const [dx, dz] = [point[0] - last[0], point[1] - last[1]]
    const angle = Math.round(Math.atan2(dz, dx) / (Math.PI / 12)) * (Math.PI / 12)
    const length = Math.hypot(dx, dz)
    return [last[0] + Math.cos(angle) * length, last[1] + Math.sin(angle) * length]
  }
  const step = isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
  return step > 0 ? [Math.round(point[0] / step) * step, Math.round(point[1] / step) * step] : point
}

/**
 * The hedge being drawn, shared by the 3D tool and the plan tool: each click adds a point of its
 * line, in Site metres; a click on the last point, or Enter, plants it through the operation the
 * agents call; Backspace takes the last point back and Escape leaves the tool.
 */
export function useHedgeDraftController({
  sceneApi,
  selectNode,
  finishTool,
  siteId,
  view,
}: {
  sceneApi: SceneApi
  selectNode: (id: AnyNodeId) => void
  finishTool: () => void
  siteId?: string
  view: '2d' | '3d'
}) {
  const draft = useHedgeDraft()
  /** Back to the hedge drawn on, selected as it was before. */
  const leaveExtension = useCallback(
    (id: HedgeNode['id']) => {
      resetDraft()
      if (sceneApi.get(id)?.type === 'hedge') selectNode(id)
      finishTool()
    },
    [sceneApi, selectNode, finishTool],
  )
  const plant = useCallback(() => {
    const { points, extend } = useHedgeDraft.getState()
    if (extend) {
      const hedge = sceneApi.get(extend.id)
      if (hedge?.type !== 'hedge') return leaveExtension(extend.id)
      // Nothing drawn past the end: the hedge stays as it was.
      if (points.length < 2) return leaveExtension(extend.id)
      const end = liveEnd(hedge, extend.atStart)
      if (!end) return leaveExtension(extend.id)
      // The hedge was changed while drawing (an undo): the line starts again from its end as it
      // is now, shown before it is planted.
      const start = points[0]!
      if (Math.hypot(end[0] - start[0], end[1] - start[1]) > 1e-6) {
        useHedgeDraft.setState({
          points: [end, ...points.slice(1)],
          error: 'The hedge changed while drawing: check the line and finish again.',
        })
        return
      }
      const data = extendedHedge(hedge, extend, points)
      if (!HedgeNode.safeParse({ ...hedge, ...data }).success) {
        useHedgeDraft.setState({ error: 'The hedge can not take these points.' })
        return
      }
      sceneApi.update(extend.id, data)
      return leaveExtension(extend.id)
    }
    if (points.length < 2) {
      useHedgeDraft.setState({ error: 'Add at least two points.' })
      return
    }
    if (
      placeHedge(sceneApi, points, selectNode, siteId, (error) => useHedgeDraft.setState({ error }))
    ) {
      resetDraft()
      finishTool()
    }
  }, [sceneApi, selectNode, siteId, finishTool, leaveExtension])
  const addPoint = useCallback(
    (point: Point, end?: HedgeEnd | null) => {
      const { points, extend } = useHedgeDraft.getState()
      // A line begun on an open hedge's end goes on from that hedge, as its + handle does.
      const joined = end && !extend && points.length === 0 ? sceneApi.get(end.id) : null
      if (end && joined?.type === 'hedge') {
        useHedgeDraft.setState({
          points: [end.point],
          hover: end.point,
          end: null,
          error: null,
          extend: { id: end.id, atStart: end.atStart },
        })
        return
      }
      const last = points.at(-1)
      const onLast = last && Math.hypot(point[0] - last[0], point[1] - last[1]) < FINISH_RADIUS_M
      const hedge = extend ? sceneApi.get(extend.id) : null
      // Drawn on from an end, the hedge's own points count towards the most it can have.
      const kept = hedge?.type === 'hedge' ? hedge.path.length - 1 : 0
      if (onLast || kept + points.length >= MAX_POINTS) return plant()
      useHedgeDraft.setState({ points: [...points, point], hover: point, error: null })
    },
    [plant, sceneApi],
  )
  useEffect(() => {
    if (owners++ === 0) useInteractionScope.getState().begin({ kind: 'drafting', tool: 'hedge' })
    return () => {
      if (--owners === 0) {
        resetDraft()
        useInteractionScope
          .getState()
          .endIf((scope) => scope.kind === 'drafting' && scope.tool === 'hedge')
      }
    }
  }, [])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        isTypingTarget(event.target) ||
        (visibleScene(useEditor.getState()) === '2d' ? '2d' : '3d') !== view
      )
        return
      if (!['Escape', 'Enter', 'Backspace'].includes(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Enter') return plant()
      if (event.key === 'Backspace')
        return useHedgeDraft.setState((state) => ({
          // Drawn on from an end, that end is the hedge's own and is not taken back.
          points:
            state.extend && state.points.length <= 1 ? state.points : state.points.slice(0, -1),
          error: null,
        }))
      markToolCancelConsumed()
      const { extend } = useHedgeDraft.getState()
      if (extend) return leaveExtension(extend.id)
      resetDraft()
      finishTool()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [view, finishTool, plant, leaveExtension])
  // The hint card lists the finishing key only once there is something to finish (as the slab's).
  const placed = draft.points.length
  useEffect(() => {
    useEditor.getState().setDraftVertexCount(placed)
  }, [placed])
  useEffect(() => () => useEditor.getState().setDraftVertexCount(0), [])
  const line = draft.hover && draft.points.length ? [...draft.points, draft.hover] : draft.points
  return { addPoint, line, error: draft.error }
}
