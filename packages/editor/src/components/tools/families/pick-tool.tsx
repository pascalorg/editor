'use client'

import {
  type AnyNodeId,
  emitter,
  formatVolumeLabel,
  getLinearUnitLabel,
  type LinearUnit,
  type MeasurementPoint,
  measurementPrismVolume,
  metersToLinearUnit,
  parseLinearMeasurementInput,
  TUNING,
  useLocale,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { useThree } from '@react-three/fiber'
import type { ReactNode, SyntheticEvent } from 'react'
import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import type { FloorplanToolContext } from '../../../lib/floorplan/floorplan-extension'
import { same } from '../../../lib/gesture-changes'
import { holdPress } from '../../../lib/held-press'
import { selectPlacedNode } from '../../../lib/level-selection'
import {
  formatMeasurementInputValue,
  type MeasurementDraft,
  measurementPolygonMidpoints,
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
import { useMeasurementDraft } from '../../../store/use-measurement-draft'
import { isViewVisible, VIEW_2D, VIEW_3D } from '../../../store/view-layout'

function consume(event: Event) {
  event.preventDefault()
  event.stopImmediatePropagation()
}

export function consumesPickPointer(event: Pick<PointerEvent, 'type' | 'button' | 'buttons'>) {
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
    for (const layers of roots.values()) layers[0]?.paint({ ...frame, height })
  }
  const { recipe } = pickExtension(kind)!
  const sequence = createPickSequence(kind, level, recipe, options, show, context, i18n)
  const initial = sequence.frame.draft
  if (initial?.need === 'surface') useViewer.getState().setSelection({ selectedIds: [] })
  const actions = { Escape: 'escape', Backspace: 'back', Enter: 'finish' } as const
  const key = (event: KeyboardEvent) => {
    if (!roots.size || event.defaultPrevented || isTypingTarget(event.target) || sequence.held)
      return
    const action = actions[event.key as keyof typeof actions]
    if (!action || !sequence.act(action)) return
    consume(event)
    if (action !== 'finish') markToolCancelConsumed()
  }
  const cancel = (event?: { history?: boolean }) => {
    clearSurfacePlanSnapFeedback()
    if (!roots.size || sequence.held || initial?.need !== 'surface') return
    if (sequence.act(event?.history ? 'history' : 'escape')) markToolCancelConsumed()
  }
  useInteractionScope.getState().begin({ kind: 'drafting', tool: kind })
  window.addEventListener('keydown', key, true)
  document.addEventListener('keydown', key, true)
  window.addEventListener('blur', clearSurfacePlanSnapFeedback)
  emitter.on('tool:cancel', cancel)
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
      emitter.off('tool:cancel', cancel)
      if (sessions.size) return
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
    draft.preference?.kind === 'plane' &&
    Math.abs(draft.preference.normal[1]) <= 1e-6 &&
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
    const points = sequence.gripState().points
    const touch = press?.pointerType === 'touch'
    const vertex = closest(event, points, touch ? 22 : TUNING.measure.pointPx)
    if (vertex !== null) return { index: vertex, insert: false }
    if (!press || draft.grips !== 'ring') return null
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
    if (event.type === 'dblclick') return sequence.doubleClick()
    if (event.detail > 1) return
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
      if (canvas || inspect) target.addEventListener('pointerleave', leave as EventListener, true)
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

/** Leaving a painted line or grip is still inside the plan. Only its SVG ends a hover. */
export function PlanPickBoundary({
  group,
  children,
}: {
  group?: RefObject<SVGGElement | null>
  children?: ReactNode
}) {
  const local = useRef<SVGGElement>(null)
  const ref = group ?? local
  useLayoutEffect(() => {
    const svg = ref.current?.ownerSVGElement
    if (!svg) return
    const leave = (event: PointerEvent) => {
      if (event.target !== svg) return
      if (sessions.size) {
        for (const { sequence } of sessions)
          if (!sequence.held && sequence.clear(svg)) clearSurfacePlanSnapFeedback()
      } else {
        const draft = useMeasurementDraft.getState()
        if (draft.hoverOwner === '2d') draft.setHover('2d', null)
      }
    }
    svg.addEventListener('pointerleave', leave, true)
    return () => svg.removeEventListener('pointerleave', leave, true)
  }, [ref])
  return <g ref={ref}>{children}</g>
}

export function PlanPick(context: FloorplanToolContext) {
  const group = useRef<SVGGElement>(null)
  const frame = usePick(group, context)
  const Preview = pickExtension(useEditor((s) => s.tool)!)!.Preview
  return (
    <PlanPickBoundary group={group}>
      {frame && <Preview {...context} {...frame} />}
    </PlanPickBoundary>
  )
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

export function parseMeasurementExtrusionHeight(
  value: string,
  unit: LinearUnit,
  locale = 'en',
): number | null {
  return parseLinearMeasurementInput(value, unit, locale)
}

type DraftProps = { state: MeasurementDraft; height: PickControls['height'] }
const stop = (event: SyntheticEvent) => {
  event.stopPropagation()
  event.nativeEvent.stopImmediatePropagation()
}
export function ExtrusionHeight({ state, height, plan = false }: DraftProps & { plan?: boolean }) {
  const { extrusionHeight, baseNormal, points } = state
  const unit = useViewer((s) => s.unit)
  const locale = useLocale()
  const formatted = extrusionHeight
    ? formatMeasurementInputValue(metersToLinearUnit(extrusionHeight, unit), locale)
    : ''
  const [editing, setEditing] = useState<string | null>(null)
  const parse = (text: string) => parseMeasurementExtrusionHeight(text, unit, locale) ?? 0
  const value = editing !== null && parse(editing) === extrusionHeight ? editing : formatted
  const commit = () => height(extrusionHeight, true)
  const volume = measurementPrismVolume(
    points,
    baseNormal!.map((n) => n * extrusionHeight) as MeasurementPoint,
  )
  const id = plan ? 'measurement-extrusion-height' : 'measurement-3d-extrusion-height'
  return (
    <div
      className={`flex ${plan ? 'h-full w-full' : 'w-[300px] translate-y-9'} items-center gap-1.5 rounded-md border border-border/70 bg-background/95 p-1.5 text-foreground shadow-lg`}
      data-measurement-extrusion-control
      onClick={stop}
      onPointerDown={stop}
    >
      <label className="sr-only" htmlFor={id}>
        Extrusion height
      </label>
      <div className="relative min-w-0 flex-1">
        <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center font-medium text-muted-foreground text-xs">
          H
        </span>
        <input
          aria-label="Extrusion height"
          className={`h-8 w-full rounded-md border border-border bg-background pr-7 pl-6 text-sm outline-none ${plan ? 'focus:border-cyan-400' : 'focus:border-indigo-400'}`}
          id={id}
          inputMode="decimal"
          placeholder="0"
          step="0.1"
          type="text"
          value={value}
          onBlur={() => setEditing(null)}
          onChange={(event) => {
            setEditing(event.target.value)
            height(parse(event.target.value))
          }}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            }
          }}
        />
        <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-muted-foreground text-xs">
          {getLinearUnitLabel(unit)}
        </span>
      </div>
      <span className="shrink-0 font-mono font-semibold text-[11px] tabular-nums text-foreground">
        V {formatVolumeLabel(volume, unit)}
      </span>
      <button
        className={`h-8 shrink-0 rounded-full px-3 font-medium text-xs disabled:cursor-not-allowed disabled:opacity-40 ${plan ? 'bg-cyan-500 text-black' : 'bg-indigo-500 text-white'}`}
        disabled={Math.abs(extrusionHeight) < 0.001}
        onClick={commit}
        type="button"
      >
        Create
      </button>
    </div>
  )
}
