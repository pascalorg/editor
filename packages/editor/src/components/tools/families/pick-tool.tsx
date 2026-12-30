'use client'

import { type AnyNodeId, useScene } from '@pascal-app/core'
import { isTypingTarget } from '@pascal-app/viewer'
import { useLayoutEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import type { FloorplanToolContext } from '../../../lib/floorplan/floorplan-extension'
import { same } from '../../../lib/gesture-changes'
import { createPickSequence, type PickFrame, pickExtension } from '../../../lib/pick-sequence'
import { createPlanPicker } from '../../../lib/plan-pick'
import { clearSurfacePlanSnapFeedback, showPlanWallSnap } from '../../../lib/surface-plan-snap'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import { isViewVisible, VIEW_2D } from '../../../store/view-layout'

function consume(event: Event) {
  event.preventDefault()
  event.stopImmediatePropagation()
}

export function consumesPickPointer(event: Pick<PointerEvent, 'type' | 'button' | 'buttons'>) {
  return event.type === 'pointerdown' ? event.button === 0 : (event.buttons & 6) === 0
}

type Frame = PickFrame<unknown>
function mount(
  kind: string,
  level: AnyNodeId,
  options: Record<string, unknown>,
  context: Pick<FloorplanToolContext, 'selectNode' | 'finishTool'>,
) {
  const plans = new Map<SVGSVGElement, ((frame: Frame) => void)[]>()
  const show = (frame: Frame) => {
    for (const layers of plans.values()) layers[0]?.(frame)
  }
  const { recipe } = pickExtension(kind)!
  const sequence = createPickSequence(kind, level, recipe, options, show, context)
  const actions = { Escape: 'escape', Backspace: 'back', Enter: 'finish' } as const
  const key = (event: KeyboardEvent) => {
    if (isTypingTarget(event.target)) return
    const action = actions[event.key as keyof typeof actions]
    if (!action || !sequence.act(action)) return
    consume(event)
    if (action !== 'finish') markToolCancelConsumed()
  }
  useInteractionScope.getState().begin({ kind: 'drafting', tool: kind })
  window.addEventListener('keydown', key, true)
  window.addEventListener('blur', clearSurfacePlanSnapFeedback)
  return {
    kind,
    level,
    options,
    plans,
    sequence,
    show,
    close() {
      sequence.dispose()
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', clearSurfacePlanSnapFeedback)
      clearSurfacePlanSnapFeedback()
      useInteractionScope.getState().endIf((s) => s.kind === 'drafting' && s.tool === kind)
    },
  }
}

let active: ReturnType<typeof mount> | undefined

export function PlanPick(context: FloorplanToolContext) {
  const { activeLevelId: level, finishTool, selectNode } = context
  const options = useShallow((c: FloorplanToolContext) => ({
    ...c.toolDefaults,
    drawingType: c.drawingType,
  }))(context)
  const kind = useEditor((s) => s.tool)!
  const visible = useEditor((s) => isViewVisible(s, VIEW_2D))
  const group = useRef<SVGGElement>(null)
  const [frame, paint] = useState<Frame | null>(null)
  const Preview = pickExtension(kind)!.Preview
  useLayoutEffect(() => {
    const element = group.current
    const svg = element?.ownerSVGElement
    if (!visible || !element || !svg || !level) return
    // Different React roots can attach the new mode before the last old plan detaches.
    if (active?.kind !== kind || active.level !== level || !same(active.options, options)) {
      active?.close()
      active = mount(kind, level, options, { finishTool, selectNode })
    }
    const { plans, sequence, show, close } = active
    const layers = plans.get(svg) ?? []
    plans.set(svg, layers)
    layers.push(paint)
    show(sequence.frame)
    const pick = createPlanPicker(element, level, {
      fallback: 'grid',
      get gridStep() {
        return useEditor.getState().gridSnapStep
      },
    })
    const pointer = (event: MouseEvent) => ({
      source: element,
      x: event.clientX,
      y: event.clientY,
      pick(need: 'plan', refresh: boolean) {
        if (need !== 'plan') return null
        const { clientX, clientY, altKey } = event
        const over = refresh ? document.elementFromPoint(clientX, clientY) : event.target
        const target = over instanceof Element && svg.contains(over) ? over : svg
        const result = pick({ clientX, clientY, altKey, target }, useScene.getState().nodes)
        if (result) showPlanWallSnap(result.surface)
        return result?.hit ?? null
      },
    })
    const move = (event: PointerEvent) => {
      if (layers[0] !== paint) return
      if (consumesPickPointer(event)) consume(event)
      if (event.type === 'pointermove') sequence.hover(pointer(event))
    }
    const leave = (event: PointerEvent) => {
      if (event.target === svg && sequence.clear(element)) clearSurfacePlanSnapFeedback()
    }
    const click = (event: MouseEvent) => {
      if (event.button !== 0 || layers[0] !== paint) return
      consume(event)
      if (event.type === 'dblclick') sequence.doubleClick()
      else if (event.detail <= 1) sequence.act('click', pointer(event))
    }
    svg.addEventListener('pointerdown', move, true)
    svg.addEventListener('pointermove', move, true)
    svg.addEventListener('pointerleave', leave, true)
    svg.addEventListener('click', click, true)
    svg.addEventListener('dblclick', click, true)
    return () => {
      svg.removeEventListener('pointerdown', move, true)
      svg.removeEventListener('pointermove', move, true)
      svg.removeEventListener('pointerleave', leave, true)
      svg.removeEventListener('click', click, true)
      svg.removeEventListener('dblclick', click, true)
      if (active?.sequence !== sequence) return
      layers.splice(layers.indexOf(paint), 1)
      if (!layers.length) plans.delete(svg)
      if (plans.size) {
        if (sequence.clear(element)) clearSurfacePlanSnapFeedback()
        show(sequence.frame)
      } else {
        close()
        active = undefined
      }
    }
  }, [kind, level, visible, options, finishTool, selectNode])
  useLayoutEffect(() => {
    if (frame) active?.sequence.painted(frame)
  }, [frame])
  return <g ref={group}>{visible && level && frame && <Preview {...context} {...frame} />}</g>
}
