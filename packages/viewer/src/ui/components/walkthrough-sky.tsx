'use client'

import { usePascalI18n } from '@pascal-app/core'
import { useEffect, useRef } from 'react'
import { isTypingTarget } from '../../lib/typing-target'
import { registerWalkthroughKeys } from '../../lib/walkthrough-keys'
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

function takeSkyKey(event: KeyboardEvent): boolean {
  if (event.code === 'Escape' && useSkyPanel.getState().open) {
    useSkyPanel.setState({ open: false })
    return true
  }
  const act = SKY_KEYS[event.code]
  if (!act || isTypingTarget(event.target) || event.repeat || event.isComposing) return false
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false
  act()
  return true
}

/** Time, weather and the day/night cycle while walking or flying: the overview's chip, and two keys. */
export function WalkthroughSky({
  belowAudio,
  suspended,
  touch,
}: {
  /** Touch keeps the audio button in the corner the chip would take. */
  belowAudio: boolean
  /** The cursor is free. */
  suspended: boolean
  touch: boolean
}) {
  const i18n = usePascalI18n()
  const strip = useRef<HTMLDivElement | null>(null)

  // Ahead of the controller's own: Escape would end the walkthrough before it closed the panel.
  useEffect(() => registerWalkthroughKeys(takeSkyKey), [])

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
        touch && 'left-[max(1.5rem,env(safe-area-inset-left))]',
        touch &&
          (belowAudio
            ? 'top-[calc(max(1.5rem,env(safe-area-inset-top))+3.25rem)]'
            : 'top-[max(1.5rem,env(safe-area-inset-top))]'),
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
