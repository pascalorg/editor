'use client'

import type { AnyNode, AnyNodeId } from '@pascal-app/core'
import { TUNING, useLocale, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { FloorplanDimensionHitsProvider } from '@pascal-app/viewer/ui'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { editByHand } from '../../../lib/edit-consent'
import {
  parseDimensionInput,
  planDimensionDrive,
  resolveDimensionDrive,
} from '../../../lib/floorplan/dimension-drive'
import { formatScheduleLength } from '../../../lib/floorplan/schedules'
import { isIdle } from '../../../lib/interaction/scope'
import { commitRoomPush } from '../../../lib/room-handle-drag'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'

/**
 * Click-to-type dimensions — WS3.
 *
 * Single-clicking a dimension label opens an inline input over the label
 * plate, pre-filled with the current text. Enter commits, Esc cancels.
 * Committing DRIVES geometry: the anchor the dimension runs toward moves
 * along the dimension direction by the delta, and connected wall junctions
 * follow (`planDimensionDrive`); a dimension across a wall slides the whole
 * wall, as its push arrow does (`commitRoomPush`). When nothing bindable is under the far
 * anchor the value is written as `textOverride` on a construction-dimension
 * node instead, and the label renders an "override" badge.
 *
 * The label is found by DOM delegation on the attributes the viewer's
 * dimension renderer emits under `FloorplanDimensionHitsGate`, so this works identically for
 * `dimension` and `dimension-string` geometry, for automatic wall dimensions,
 * contextual dimensions and manual construction-dimension nodes — and on
 * sheets, which mount the same renderer.
 */

type EditGateEditorState = Pick<
  ReturnType<typeof useEditor.getState>,
  'workspaceMode' | 'mode' | 'isPreviewMode' | 'isCaptureMode' | 'isFirstPersonMode'
>

/**
 * Typing a dimension moves geometry, so it is only offered on an editable
 * scene in idle select mode — never in studio, sheets, preview, capture or
 * read-only (which is how version preview locks the graph). While something is drawn or moved,
 * its own length lies under the pointer and must let the click through.
 */
export function isDimensionEditAllowed(
  editor: EditGateEditorState,
  scene: { readOnly: boolean },
  idle: boolean,
): boolean {
  return (
    idle &&
    editor.workspaceMode === 'edit' &&
    editor.mode === 'select' &&
    !editor.isPreviewMode &&
    !editor.isCaptureMode &&
    !editor.isFirstPersonMode &&
    !scene.readOnly
  )
}

export function useDimensionEditAllowed(): boolean {
  const readOnly = useScene((state) => state.readOnly)
  const idle = useInteractionScope((state) => isIdle(state.scope))
  return useEditor((state) => isDimensionEditAllowed(state, { readOnly }, idle))
}

/** Plan dimension labels under the editor carry their typeable hit rects while typing is allowed. */
export function FloorplanDimensionHitsGate({ children }: { children: ReactNode }) {
  return (
    <FloorplanDimensionHitsProvider value={useDimensionEditAllowed()}>
      {children}
    </FloorplanDimensionHitsProvider>
  )
}

/**
 * The typeable dimension value under a press, with the node typing it drives:
 * the pressed element's or, when the plan's dashed group box lies over it, the
 * one beneath (a multi-selection's walls keep their dimensions inside it).
 */
export function typeableDimensionAt(
  target: EventTarget | null,
  clientX: number,
  clientY: number,
): { label: Element; ownerNodeId: AnyNodeId } | null {
  const resolve = (element: Element | null | undefined) => {
    const hit = element?.closest?.('[data-floorplan-dimension-hit]')
    const label = hit?.closest('[data-floorplan-annotation-label]')
    const ownerNodeId = hit?.closest('[data-node-id]')?.getAttribute('data-node-id')
    return label && ownerNodeId ? { label, ownerNodeId: ownerNodeId as AnyNodeId } : null
  }
  const element = target as Element | null
  const direct = resolve(element)
  if (direct || !element?.closest?.('[data-group-selection-box]')) return direct
  for (const below of document.elementsFromPoint(clientX, clientY)) {
    const found = resolve(below)
    if (found) return found
  }
  return null
}

type EditTarget = {
  ownerNodeId: AnyNodeId
  text: string
  value: number
  witnessStart: [number, number]
  witnessEnd: [number, number]
  rect: { left: number; top: number; width: number; height: number }
}

const MIN_INPUT_WIDTH_PX = 76

export function FloorplanDimensionEditOverlay(): React.ReactElement | null {
  const [target, setTarget] = useState<EditTarget | null>(null)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const unit = useViewer((state) => state.unit)
  const locale = useLocale()

  useEffect(() => {
    let down: { x: number; y: number } | null = null
    const onPointerDown = (event: PointerEvent) => {
      down = { x: event.clientX, y: event.clientY }
    }
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) {
        return
      }
      if (
        down &&
        Math.hypot(event.clientX - down.x, event.clientY - down.y) > TUNING.press.dragPx
      ) {
        return
      }
      if (
        !isDimensionEditAllowed(
          useEditor.getState(),
          useScene.getState(),
          isIdle(useInteractionScope.getState().scope),
        )
      )
        return
      const found = typeableDimensionAt(event.target, event.clientX, event.clientY)
      if (!found) return
      const { label, ownerNodeId } = found

      const value = number(label.getAttribute('data-floorplan-dimension-value'))
      const witnessStart = point(
        label.getAttribute('data-floorplan-dimension-witness-start-x'),
        label.getAttribute('data-floorplan-dimension-witness-start-y'),
      )
      const witnessEnd = point(
        label.getAttribute('data-floorplan-dimension-witness-end-x'),
        label.getAttribute('data-floorplan-dimension-witness-end-y'),
      )
      if (value === null || !witnessStart || !witnessEnd) return

      event.preventDefault()
      event.stopPropagation()
      const box = label.getBoundingClientRect()
      const text = label.getAttribute('data-floorplan-dimension-text') ?? ''
      setTarget({
        ownerNodeId,
        text,
        value,
        witnessStart,
        witnessEnd,
        rect: {
          left: box.left + box.width / 2,
          top: box.top + box.height / 2,
          width: Math.max(MIN_INPUT_WIDTH_PX, box.width + 24),
          height: Math.max(22, box.height + 6),
        },
      })
      setDraft(text)
      setError(null)
    }

    // Document, not window: drag and marquee handlers swallow the click that
    // ends them with a window capture listener registered after this one, and
    // only a listener further down the capture path is skipped by it.
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('click', onClick, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('click', onClick, true)
    }
  }, [])

  useEffect(() => {
    if (!target) return
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [target])

  const commit = useCallback(() => {
    if (!target) return
    const nextLength = parseDimensionInput(draft, unit, locale)
    if (nextLength === null) {
      setError(`Cannot read "${draft.trim()}"`)
      return
    }
    const close = () => {
      setTarget(null)
      setError(null)
    }
    const outcome = commitDimensionValue({ target, nextLength, unit, answered: close })
    if (!outcome.ok) {
      setError(outcome.reason)
      return
    }
    close()
  }, [draft, locale, target, unit])

  if (!target) return null
  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      className="pointer-events-none fixed inset-0 z-[70]"
      data-floorplan-dimension-edit-overlay=""
    >
      <div
        className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2"
        style={{ left: target.rect.left, top: target.rect.top, width: target.rect.width }}
      >
        <input
          className="w-full rounded-sm border border-primary bg-card px-1 py-0.5 text-center font-mono text-foreground text-xs shadow-sm outline-none"
          onBlur={() => setTarget(null)}
          onChange={(event) => {
            setDraft(event.target.value)
            setError(null)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              setTarget(null)
              setError(null)
            }
            event.stopPropagation()
          }}
          ref={inputRef}
          spellCheck={false}
          value={draft}
        />
        {error ? (
          <div className="mt-0.5 whitespace-nowrap rounded-sm bg-card px-1 text-[10px] text-destructive shadow-sm">
            {error}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}

type CommitOutcome = { ok: true } | { ok: false; reason: string }

/**
 * Apply a typed dimension value. Exported for tests — it is the seam between
 * the pure drive math and the scene store.
 */
export function commitDimensionValue(args: {
  target: Pick<EditTarget, 'ownerNodeId' | 'witnessStart' | 'witnessEnd' | 'value'>
  nextLength: number
  unit?: 'metric' | 'imperial'
  /** A question about it was answered with its button: it is written. */
  answered?: () => void
}): CommitOutcome {
  const store = useScene.getState()
  const nodes = store.nodes as Readonly<Record<string, AnyNode>>
  const resolution = resolveDimensionDrive({
    nodes,
    ownerNodeId: args.target.ownerNodeId,
    start: args.target.witnessStart,
    end: args.target.witnessEnd,
  })

  if (!resolution.drivable) {
    // Fallback: annotate rather than move. Only a construction-dimension
    // node can carry an override — anything else has nowhere to put it.
    const owner = nodes[args.target.ownerNodeId]
    if (owner?.type !== 'construction-dimension') {
      return { ok: false, reason: `Not drivable — ${resolution.reason}` }
    }
    store.updateNode(args.target.ownerNodeId, {
      textOverride: formatScheduleLength(args.nextLength, args.unit ?? 'imperial'),
    } as Partial<AnyNode>)
    return { ok: true }
  }

  if (resolution.target.kind === 'wall-offset') {
    // The wall's own push: the whole wall slides along its normal, connected
    // walls follow through the junction planner, rooms and floors re-form —
    // one undo step, exactly as dragging its side arrow that far.
    const delta = args.nextLength - args.target.value
    if (Math.abs(delta) < 1e-9) return editByHand([])
    return commitRoomPush(
      { wallId: resolution.target.wallId, t0: 0, t1: 1 },
      resolution.target.direction,
      delta,
      args.answered,
    )
  }

  const plan = planDimensionDrive({
    nodes,
    target: resolution.target,
    currentLength: args.target.value,
    nextLength: args.nextLength,
  })
  if (!plan) return { ok: false, reason: 'Value would collapse the geometry' }
  const changes = plan.updates.map((update) => ({
    id: update.id,
    data: update.data as Partial<AnyNode>,
  }))
  return editByHand(
    changes,
    () => {
      store.updateNodes(changes)
      for (const { id } of changes) store.markDirty(id)
    },
    args.answered,
  )
}

function number(value: string | null): number | null {
  if (value === null) return null
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : null
}

function point(x: string | null, y: string | null): [number, number] | null {
  const parsedX = number(x)
  const parsedY = number(y)
  return parsedX === null || parsedY === null ? null : [parsedX, parsedY]
}
