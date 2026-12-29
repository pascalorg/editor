'use client'

import { usePascalI18n } from '@pascal-app/core'
import { useEffect, useRef } from 'react'
import { isTypingTarget } from '../../lib/typing-target'
import useViewer from '../../store/use-viewer'
import { cn } from '../lib/cn'
import { cycleWeather } from '../lib/weather'
import { SKY_DOCK_BOTTOM, SKY_DOCK_HEIGHT, SkyControl, useSkyPanel } from './sky-control'

/**
 * The sky's keys in first person. R and T, the first choice, work the doors there; these two are
 * free in the walkthroughs and the drone, and stand at the same place on every Latin keyboard.
 */
const SKY_KEYS: Readonly<Record<string, () => void>> = {
  KeyN: () => useViewer.getState().toggleDayNightCycle(),
  KeyB: cycleWeather,
}

function onSkyKey(event: KeyboardEvent) {
  const closesPanel = event.code === 'Escape' && useSkyPanel.getState().open
  if (!closesPanel) {
    if (!SKY_KEYS[event.code] || isTypingTarget(event.target)) return
    if (event.repeat || event.isComposing) return
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  }
  event.preventDefault()
  event.stopPropagation()
  if (closesPanel) useSkyPanel.setState({ open: false })
  else SKY_KEYS[event.code]!()
}

/** Time, weather and the day/night cycle while walking or flying: the overview's chip, and two keys. */
export function WalkthroughSky({
  suspended,
  touch,
}: {
  /** The cursor is free. */
  suspended: boolean
  touch: boolean
}) {
  const i18n = usePascalI18n()
  const strip = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    // Ahead of the controllers, which listen on the document: Escape would end the walkthrough
    // before it closed the panel.
    window.addEventListener('keydown', onSkyKey, true)
    return () => window.removeEventListener('keydown', onSkyKey, true)
  }, [])

  useEffect(() => {
    if (suspended) return
    // Back in the walk, neither the panel nor a button still in focus may take its keys.
    useSkyPanel.setState({ open: false })
    const focused = document.activeElement
    if (focused && strip.current?.contains(focused)) (focused as HTMLElement).blur()
  }, [suspended])

  const kbdClass = 'rounded border border-border/60 bg-white/10 px-1.5 py-0.5 font-mono text-[10px]'
  return (
    <div
      className={cn(
        'absolute flex items-center gap-2',
        touch &&
          'top-[max(1.5rem,env(safe-area-inset-top))] left-[max(1.5rem,env(safe-area-inset-left))]',
      )}
      data-walkthrough-sky
      ref={strip}
      // Above the row of key hints, which can reach both sides of the window.
      style={touch ? undefined : { bottom: SKY_DOCK_BOTTOM + 44, left: SKY_DOCK_BOTTOM }}
    >
      <SkyControl
        className="static"
        compact={touch}
        dark
        height={touch ? 44 : SKY_DOCK_HEIGHT.viewer}
      />
      {touch ? null : (
        <div className="flex items-center gap-1.5 rounded-full border border-border/40 bg-background/70 px-3 py-1 text-muted-foreground text-xs backdrop-blur-xl">
          <kbd className={kbdClass}>N</kbd>
          {i18n._({ id: 'viewer.walkthroughHud.sky.cycle', message: 'day and night' })}
          <span className="text-muted-foreground/60">·</span>
          <kbd className={kbdClass}>B</kbd>
          {i18n._({ id: 'viewer.walkthroughHud.sky.weather', message: 'weather' })}
        </div>
      )}
    </div>
  )
}
