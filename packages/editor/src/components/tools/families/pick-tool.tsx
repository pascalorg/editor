'use client'

import {
  type AnyNodeId,
  emitter,
  type MeasurementPoint,
  TUNING,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import type { FloorplanToolContext } from '../../../lib/floorplan/floorplan-extension'
import { same } from '../../../lib/gesture-changes'
import { holdPress } from '../../../lib/held-press'
import { selectPlacedNode } from '../../../lib/level-selection'
import {
  measurementPolygonMidpoints,
  standingMeasurementPlane,
} from '../../../lib/measurement-draft'
import {
  createPickSequence,
  type PickControls,
  type PickFrame,
  type PickPointer,
  pickExtension,
} from '../../../lib/pick-sequence'
import { closestPlanVertexIndex, createPlanPicker, inspectPlan } from '../../../lib/plan-pick'
import { createInspection } from '../../../lib/quick-measurement'
import { createCanvasPicker, createMeasurementSurfaceQuerySession } from '../../../lib/surface-pick'
import { clearSurfacePlanSnapFeedback, showPlanWallSnap } from '../../../lib/surface-plan-snap'
import { swallowNextClick } from '../../../lib/swallow-click'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import { isViewVisible, VIEW_2D, VIEW_3D } from '../../../store/view-layout'

function consume(event: Event) {
  event.preventDefault()
  event.stopImmediatePropagation()
}

function consumesPickPointer(event: Pick<PointerEvent, 'type' | 'button' | 'buttons'>) {
  return event.type === 'pointerdown' ? event.button === 0 : (event.buttons & 6) === 0
}

type Frame = PickFrame<unknown>
type Root = SVGSVGElement | HTMLCanvasElement
type Paint = (frame: Frame & PickControls) => void
type Layer = { paint: Paint; listen: () => void }
function mount(
  kind: string,
  level: AnyNodeId,
  options: Record<string, unknown>,
  context: Pick<FloorplanToolContext, 'selectNode' | 'finishTool'>,
  i18n: ReturnType<typeof usePascalI18n>,
) {
  const roots = new Map<Root, Layer[]>()
  const height: PickControls['height'] = (height, finish) => {
    if (sequence.frame.draft?.need !== 'pull') return
    sequence.act({ height })
    if (finish) sequence.act('finish')
  }
  const show = (frame: Frame) => {
    if (!frame.hover && frame.draft?.need !== 'inspect') clearSurfacePlanSnapFeedback()
    for (const layers of roots.values()) layers[0]?.paint({ ...frame, height })
  }
  const { recipe } = pickExtension(kind)!
  const sequence = createPickSequence(kind, level, recipe, options, show, context, i18n)
  const initial = sequence.frame.draft
  if (initial?.need === 'surface') useViewer.getState().setSelection({ selectedIds: [] })
  const actions = { Backspace: 'back', Enter: 'finish' } as const
  const key = (event: KeyboardEvent) => {
    if (!roots.size || event.defaultPrevented || isTypingTarget(event.target) || sequence.held)
      return
    const action = actions[event.key as keyof typeof actions]
    if (!action || !sequence.act(action)) return
    consume(event)
    if (action !== 'finish') markToolCancelConsumed()
  }
  useInteractionScope.getState().begin({ kind: 'drafting', tool: kind })
  window.addEventListener('keydown', key, true)
  document.addEventListener('keydown', key, true)
  window.addEventListener('blur', clearSurfacePlanSnapFeedback)
  if (!sessions.size) emitter.on('tool:cancel', cancel)
  const session = {
    kind,
    level,
    options,
    height,
    roots,
    sequence,
    close() {
      if (!sessions.delete(session)) return
      stop()
      sequence.dispose()
      window.removeEventListener('keydown', key, true)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', clearSurfacePlanSnapFeedback)
      if (sessions.size) return
      emitter.off('tool:cancel', cancel)
      clearSurfacePlanSnapFeedback()
      useInteractionScope.getState().endIf((s) => s.kind === 'drafting' && s.tool === kind)
    },
  }
  const stop = useEditor.subscribe((s) => {
    if (s.tool !== kind) session.close()
  })
  sessions.add(session)
  return session
}

type Session = ReturnType<typeof mount>
const sessions = new Set<Session>()

/** One Escape is for one plan: the one with points, so that an empty one does not end the tool. */
function cancel(event?: { history?: boolean }) {
  clearSurfacePlanSnapFeedback()
  const open = [...sessions].filter(({ roots }) => roots.size)
  const drawn = open.find(({ sequence }) => sequence.frame.draft?.anchors.length)
  const { sequence } = drawn ?? open[0] ?? {}
  const need = sequence?.frame.draft?.need
  const undoes = need === 'surface' || need === 'pull'
  if (!sequence || sequence.held || (event?.history && !undoes)) return
  if (sequence.act(event?.history ? 'history' : 'escape')) markToolCancelConsumed()
}

function attach(
  session: Session,
  root: Root,
  paint: (value: { session: Session; frame: Frame & PickControls }) => void,
  group?: SVGGElement,
  canvas?: ReturnType<typeof createCanvasPicker>,
) {
  const { roots, level, sequence } = session
  const view = group ? '2d' : '3d'
  const inspect =
    sequence.frame.draft?.need === 'inspect'
      ? createInspection(
          view,
          (event, refresh) =>
            group
              ? inspectPlan(group, event, refresh)
              : useViewer.getState().cameraDragging
                ? null
                : canvas!.inspect(event, refresh),
          () => render({ ...sequence.frame, height: session.height }),
        )
      : undefined
  const render: Paint = (frame) => paint({ session, frame: { ...frame, inspect: inspect?.state } })
  const layers = roots.get(root) ?? []
  roots.set(root, layers)
  const fallback = sequence.frame.draft?.need === 'plan' ? 'grid' : 'projected'
  const plan = !inspect && group && createPlanPicker(group, level, fallback)
  const standingRing = (draft: Frame['draft']) =>
    group &&
    draft?.need === 'surface' &&
    standingMeasurementPlane(draft.state) &&
    !draft.state.vertexDrag
  const pointer = (event: MouseEvent): PickPointer => ({
    source: root,
    view,
    x: event.clientX,
    y: event.clientY,
    pick(draft, refresh, anchors, locked) {
      if (draft.need === 'inspect') return null
      if (draft.need === 'pull') return { height: canvas?.pull(event, draft) }
      const preference = draft.need === 'surface' ? draft.preference : null
      if (canvas)
        return canvas.surface(
          event,
          anchors,
          locked,
          event.altKey && preference?.kind === 'horizontal' ? null : (preference ?? null),
          refresh,
        )
      if (!plan || standingRing(draft)) {
        clearSurfacePlanSnapFeedback()
        return null
      }
      const { clientX, clientY, altKey } = event
      const over = refresh ? document.elementFromPoint(clientX, clientY) : event.target
      const target = over instanceof Element && root.contains(over) ? over : root
      const result = plan(
        { clientX, clientY, altKey, target },
        useScene.getState().nodes,
        anchors,
        locked,
        refresh,
      )
      if (result) showPlanWallSnap(result.surface)
      return result
    },
  })
  const closest = (event: MouseEvent, points: MeasurementPoint[], threshold: number) =>
    group
      ? closestPlanVertexIndex(group, event, points, threshold)
      : canvas!.closest(event, points, threshold)
  const grip = (event: MouseEvent, press?: PointerEvent) => {
    const draft = sequence.frame.draft
    if (draft?.need !== 'surface' || !draft.grips) return null
    const { points } = draft.state
    const touch = press?.pointerType === 'touch'
    const vertex = closest(event, points, touch ? 22 : TUNING.measure.pointPx)
    if (vertex !== null) return { index: vertex, insert: false }
    if (!press || draft.grips !== 'ring' || standingRing(draft)) return null
    const middle = closest(
      event,
      measurementPolygonMidpoints(points).map((m) => m.point),
      touch ? 18 : TUNING.measure.middlePx,
    )
    return middle === null ? null : { index: middle, insert: true }
  }
  const ignore = (event: MouseEvent) =>
    !!(event.target as Element | null)?.closest?.('[data-measurement-extrusion-control]') ||
    !!(canvas && useViewer.getState().cameraDragging)
  let drag: ReturnType<typeof holdPress> | undefined
  const move = (event: PointerEvent) => {
    if (inspect) {
      if (event.type === 'pointermove') inspect.move(event)
      return
    }
    if (ignore(event) || sequence.held) return
    const planOnly = sequence.frame.draft?.need === 'plan'
    if (planOnly && consumesPickPointer(event)) consume(event)
    if (event.type === 'pointermove') return sequence.hover(pointer(event))
    if (event.button !== 0 || planOnly) return
    const handle = grip(event, event)
    if (group || handle) consume(event)
    if (!handle) return
    const { cursor } = document.body.style
    const secondTouch = (next: PointerEvent) => {
      if (next.pointerType !== 'touch' || next.pointerId === event.pointerId) return
      consume(next)
      drag?.cancel()
    }
    if (event.pointerType === 'touch') window.addEventListener('pointerdown', secondTouch, true)
    const end = (action?: 'cancel' | 'release') => {
      window.removeEventListener('pointerdown', secondTouch, true)
      document.body.style.cursor = cursor
      sequence.unhold()
      drag = undefined
      if (action) sequence.act(action)
    }
    drag = holdPress({
      press: event,
      onStart: () => {
        if (!sequence.grip(view, handle.index, handle.insert)) {
          end()
          return false
        }
        document.body.style.cursor = 'grabbing'
        return true
      },
      onMove: (move) => {
        const over = (move.target as Element | null)?.closest?.('svg, canvas')
        if (over && over !== root && roots.has(over as Root)) return
        sequence.hover(pointer(move))
      },
      onClick: (up) => {
        end()
        if (handle.insert) swallowNextClick(up ?? null)
      },
      onCancel: () => end('cancel'),
      onRelease: () => end('release'),
    })
    if (drag.active) sequence.hold(drag)
    else end()
  }
  const leave = (event: PointerEvent) => {
    if (inspect) {
      if (
        event.target === root &&
        (!canvas || document.elementFromPoint(event.clientX, event.clientY) !== root)
      )
        inspect.leave()
      return
    }
    if (event.target === root && !sequence.held && sequence.clear(root))
      clearSurfacePlanSnapFeedback()
  }
  const click = (event: MouseEvent) => {
    if (event.button !== 0 || ignore(event) || sequence.held) return
    if (inspect) {
      if (event.type === 'click' && inspect.pin()) consume(event)
      return
    }
    consume(event)
    const draft = sequence.frame.draft
    if ((group && draft?.need === 'pull') || standingRing(draft)) return
    if (event.type === 'dblclick') {
      if (draft?.need !== 'pull') sequence.act('finish')
      return
    }
    if (event.detail > 1) return
    if (draft?.need === 'pull') return sequence.act('finish')
    const handle = grip(event)
    if (handle) {
      if (
        handle.index === 0 &&
        draft?.need === 'surface' &&
        draft.grips === 'ring' &&
        draft.anchors.length >= 3
      )
        sequence.act('finish')
      return
    }
    sequence.act('click', pointer(event))
  }
  const target: EventTarget = root
  // Multiple hosts can render into one canvas or SVG. Only its first layer paints and listens.
  const layer: Layer = {
    paint(frame) {
      inspect?.refresh()
      render(frame)
    },
    listen() {
      target.addEventListener('pointerdown', move as EventListener, true)
      target.addEventListener('pointermove', move as EventListener, true)
      target.addEventListener('pointerleave', leave as EventListener, true)
      target.addEventListener('click', click as EventListener, true)
      target.addEventListener('dblclick', click as EventListener, true)
      render({ ...sequence.frame, height: session.height })
    },
  }
  layers.push(layer)
  if (layers.length === 1) layer.listen()
  return () => {
    target.removeEventListener('pointerdown', move as EventListener, true)
    target.removeEventListener('pointermove', move as EventListener, true)
    target.removeEventListener('pointerleave', leave as EventListener, true)
    target.removeEventListener('click', click as EventListener, true)
    target.removeEventListener('dblclick', click as EventListener, true)
    inspect?.dispose()
    canvas?.dispose()
    drag?.cancel('unmount')
    const index = layers.indexOf(layer)
    layers.splice(index, 1)
    if (!sessions.has(session) || index !== 0) return
    if (!layers.length) roots.delete(root)
    if (sequence.clear(root)) clearSurfacePlanSnapFeedback()
    layers[0]?.listen()
    // A layout switch can detach the last visible pane before attaching its replacement.
    if (!roots.size) queueMicrotask(() => !roots.size && session.close())
  }
}
const canvasContext = {
  selectNode: selectPlacedNode,
  finishTool() {
    useEditor.getState().setTool(null)
    useEditor.getState().setMode('select')
  },
}

function usePick(
  group?: RefObject<SVGGElement | null>,
  context?: FloorplanToolContext,
  canvas?: { root: HTMLCanvasElement; picker: ReturnType<typeof createCanvasPicker> },
) {
  const kind = useEditor((s) => s.tool)!
  const armed = useEditor((s) => s.toolMode)
  const level = useViewer((s) => (context ? context.activeLevelId : s.selection.levelId))
  const visible = useEditor((s) => isViewVisible(s, group ? VIEW_2D : VIEW_3D))
  const normalize = pickExtension(kind)!.normalize
  const defaults = useEditor((s) => (context ? context.toolDefaults : s.toolDefaults[kind]))
  const drawingType = context?.drawingType
  const options = useMemo(
    () => normalize({ ...defaults, drawingType }),
    [normalize, defaults, drawingType],
  )
  const i18n = usePascalI18n()
  const { finishTool, selectNode } = context ?? canvasContext
  const [painted, paint] = useState<{ session: Session; frame: Frame & PickControls }>()
  const matches = useMemo(
    () => (s: Session) =>
      !s.sequence.closed && s.kind === kind && s.level === level && same(s.options, options),
    [kind, level, options],
  )
  useLayoutEffect(() => {
    const element = group?.current
    const root = element?.ownerSVGElement ?? canvas?.root
    if (!visible || !root || !level || armed !== useEditor.getState().toolMode) return
    const session =
      [...sessions].find(matches) ?? mount(kind, level, options, { finishTool, selectNode }, i18n)
    return attach(session, root, paint, element ?? undefined, canvas?.picker)
  }, [armed, matches, kind, level, visible, options, finishTool, selectNode, group, canvas, i18n])
  const current = visible && painted && matches(painted.session) ? painted : null
  useLayoutEffect(() => {
    current?.session.sequence.painted(current.frame)
  }, [current])
  return current?.frame
}

export function PlanPick(context: FloorplanToolContext) {
  const group = useRef<SVGGElement>(null)
  const frame = usePick(group, context)
  const Preview = pickExtension(useEditor((s) => s.tool)!)!.Preview
  return <g ref={group}>{frame && <Preview {...context} {...frame} />}</g>
}

export function CanvasPick() {
  const { camera, gl, scene } = useThree()
  const kind = useEditor((s) => s.tool)!
  const level = useViewer((s) => s.selection.levelId)
  const query = useMemo(() => createMeasurementSurfaceQuerySession(scene), [scene])
  useLayoutEffect(() => () => query.dispose(), [query])
  const canvas = useMemo(
    () =>
      level
        ? {
            root: gl.domElement,
            picker: createCanvasPicker(camera, gl.domElement, level, query, scene),
          }
        : undefined,
    [camera, gl, level, query, scene],
  )
  const frame = usePick(undefined, undefined, canvas)
  const Preview = pickExtension(kind)?.CanvasPreview
  return frame && Preview ? <Preview {...frame} query={query} /> : null
}
