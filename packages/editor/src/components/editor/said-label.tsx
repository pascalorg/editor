'use client'

import type { ReactNode } from 'react'

/**
 * Words over the views: why an edit is refused, or what else it does. Wraps to two or three lines,
 * where a measure keeps its pill (`MeasurementPillRow`).
 */
export function SaidLabel({
  refused = false,
  children,
}: {
  refused?: boolean
  children: ReactNode
}) {
  return (
    <div
      className={`pointer-events-none w-max max-w-64 whitespace-pre-line text-balance rounded-lg border border-border bg-background/95 px-3 py-1.5 text-center font-medium font-sans text-xs shadow-md ${refused ? 'text-destructive' : 'text-foreground'}`}
      role="status"
    >
      {children}
    </div>
  )
}

/** The same on the plan, within a group scaled to the screen: its foot `y` pixels from the origin. */
export function PlanSaidLabel({
  x = 0,
  y,
  align = 'center',
  ...said
}: Parameters<typeof SaidLabel>[0] & { x?: number; y: number; align?: 'center' | 'start' }) {
  return (
    <foreignObject
      height={80}
      style={{ overflow: 'visible' }}
      width={256}
      x={align === 'center' ? x - 128 : x}
      y={y - 80}
    >
      <div
        className={`flex h-20 items-end ${align === 'center' ? 'justify-center' : 'justify-start'}`}
      >
        <SaidLabel {...said} />
      </div>
    </foreignObject>
  )
}
