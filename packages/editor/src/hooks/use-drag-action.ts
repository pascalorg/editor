'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type ChildQuery,
  createSceneApi,
  type DragAction,
  type DragSessionInput,
  emitter,
  type GridEvent,
  type Modifiers,
  type SpatialQuery,
  useScene,
} from '@pascal-app/core'
import {
  beginPerfAction,
  cancelPerfAction,
  commitPerfAction,
  notifyViewportActivity,
} from '@pascal-app/viewer'
import { useEffect, useRef } from 'react'
import { createDragSession } from '../lib/drag-session'
import { markGestureCancelled } from '../lib/input-marks'

const sceneApi = createSceneApi(useScene)

function modifiersFromGridEvent(event: GridEvent): Modifiers {
  // Both grid-event emit paths (use-grid-events.ts and the floorplan panel)
  // store the raw DOM event directly at `.nativeEvent` — there is no second
  // `.nativeEvent` hop.
  const ne = event.nativeEvent as Partial<MouseEvent> | undefined
  return {
    shift: ne?.shiftKey ?? false,
    alt: ne?.altKey ?? false,
    ctrl: ne?.ctrlKey ?? false,
    meta: ne?.metaKey ?? false,
  }
}

export type UseDragActionArgs<Ctx, Draft> = {
  /** When true the session is live: subscribes to grid events + Esc.
   * Flipping to false (or unmount) cancels and cleans up. */
  active: boolean
  action: DragAction<Ctx, Draft>
  /** Captured once at the moment `active` flips to true. */
  initial: DragSessionInput
  /** Relations cascade plumbing. */
  spatialQuery?: SpatialQuery
  childQuery?: ChildQuery
  /** Fires once after `action.commit` returns true. */
  onCommit?: () => void
  /** Fires once after `action.cancel` (Esc, unmount, or commit-returns-false). */
  onCancel?: () => void
  /**
   * Milliseconds after activation during which `grid:click` is swallowed.
   * Stops the very click that mounted this tool (a DOM button or 3D
   * handle elsewhere) from cascading into the grid and immediately
   * committing the drag. Defaults to 150ms — matches the legacy guard
   * used by every kind-owned tool entered via a click.
   */
  activationGraceMs?: number
}

/**
 * React hook wrapping the `createDragSession` adapter with the
 * editor's grid event emitter and an Esc-to-cancel keyboard binding.
 *
 * - Runs the edit through the shared gesture lifecycle
 * - Per `grid:move` stages preview + snap + apply without authored writes
 * - `grid:click` triggers commit; Escape triggers cancel
 *
 * For tests of the underlying behavior, drive `createDragSession` directly
 * (no React needed). This hook is the thin glue.
 */
export function useDragAction<Ctx, Draft>(args: UseDragActionArgs<Ctx, Draft>) {
  // Stable refs so handlers don't re-bind when callbacks change.
  const argsRef = useRef(args)
  argsRef.current = args

  useEffect(() => {
    if (!args.active) return

    const initial = argsRef.current.initial
    const nodeType = initial.node?.type
    const isEndpoint = initial.handleId === 'start' || initial.handleId === 'end'
    const actionName = isEndpoint && nodeType ? `drag:${nodeType}-endpoint` : 'drag:move'

    const session = createDragSession<Ctx, Draft>(argsRef.current.action, sceneApi, {
      spatialQuery: argsRef.current.spatialQuery,
      childQuery: argsRef.current.childQuery,
      onCommit: () => {
        commitPerfAction()
        argsRef.current.onCommit?.()
      },
      onCancel: () => {
        cancelPerfAction()
        markGestureCancelled()
        argsRef.current.onCancel?.()
      },
    })

    beginPerfAction(actionName, initial.node?.id ?? nodeType ?? '')
    session.start(initial)

    const activatedAt = Date.now()
    const graceMs = argsRef.current.activationGraceMs ?? 150

    const onMove = (event: GridEvent) => {
      const point: readonly [number, number] = [event.localPosition[0], event.localPosition[2]]
      session.move(point, modifiersFromGridEvent(event))
      notifyViewportActivity()
    }

    const onClick = (event: GridEvent) => {
      // Swallow the click that mounted this tool — otherwise the very
      // first grid:click cascades into commit() before any move().
      if (Date.now() - activatedAt < graceMs) {
        event.nativeEvent?.stopPropagation?.()
        return
      }
      session.commit()
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') session.cancel()
    }

    emitter.on('grid:move', onMove)
    emitter.on('grid:click', onClick)
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeyDown)
    }

    return () => {
      emitter.off('grid:move', onMove)
      emitter.off('grid:click', onClick)
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onKeyDown)
      }
      // If the parent flipped `active` to false (or unmounted) while we were
      // still mid-drag, treat it as a cancel — no dangling history pause.
      if (session.isActive()) {
        cancelPerfAction()
        markGestureCancelled()
      }
      session.dispose()
    }
  }, [args.active])
}

export type { AnyNode, AnyNodeId, DragAction, Modifiers }
