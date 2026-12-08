'use client'

import { type AnyNodeId, emitter, type OpenWallEnd } from '@pascal-app/core'
import { MEASUREMENT_DANGLING_COLOR } from '@pascal-app/viewer'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { openWallEndsSummary } from '../../lib/floorplan/open-wall-ends'

// The viewer area holds the floor plan and the 3D view side by side, so its
// top centre clears both views' corner controls in 2D, 3D and split alike.
function viewerArea(): HTMLElement | null {
  const viewer = document.querySelector('[data-pascal-viewer-3d]')
  // The stage shares the viewer's bounds but sits outside the isolated canvas,
  // so the hint can clear the toolbar and overlay band without measuring them.
  return viewer?.closest<HTMLElement>('[data-pascal-editor-stage]') ?? viewer?.parentElement ?? null
}

/**
 * "2 wall ends aren't joined — rooms can't close", centred at the top of the
 * viewer area. Mounted by one view only (the floor plan when it shows, else
 * the 3D view), so split view shows it once.
 * Show walks the joinable ends one by one: it focuses the 3D camera on the
 * wall and asks the view to pin that end's Join pill.
 */
export function OpenWallEndsHint({
  ends,
  onShow,
}: {
  ends: readonly OpenWallEnd[]
  onShow: (end: OpenWallEnd) => void
}) {
  const [host, setHost] = useState<HTMLElement | null>(null)
  useEffect(() => {
    let current: HTMLElement | null = null
    const syncHost = () => {
      if (current?.isConnected) return
      current = viewerArea()
      setHost(current)
    }
    const observer = new MutationObserver(syncHost)
    observer.observe(document.body, { childList: true, subtree: true })
    syncHost()
    return () => observer.disconnect()
  }, [])
  const [cursor, setCursor] = useState(0)
  const joinable = ends.filter((end) => end.candidate)
  const summary = openWallEndsSummary(joinable.length)
  if (!(host && summary)) return null

  const showNext = () => {
    const target = joinable[cursor % joinable.length]
    if (!target) return
    setCursor((value) => value + 1)
    onShow(target)
    emitter.emit('camera-controls:focus', { nodeId: target.wallId as AnyNodeId })
  }

  return createPortal(
    <div
      className="pointer-events-auto absolute top-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full border border-border bg-background/95 py-1 pr-1 pl-3 text-xs shadow-lg backdrop-blur-md"
      data-open-wall-end=""
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
    >
      <span
        aria-hidden
        className="h-2 w-2 shrink-0 rounded-full"
        style={{ backgroundColor: MEASUREMENT_DANGLING_COLOR }}
      />
      <span className="text-foreground">{summary}</span>
      <button
        className="rounded-full px-3 py-1 font-medium text-foreground transition-colors hover:bg-accent"
        onClick={(event) => {
          event.stopPropagation()
          showNext()
        }}
        type="button"
      >
        Show
      </button>
    </div>,
    host,
  )
}
