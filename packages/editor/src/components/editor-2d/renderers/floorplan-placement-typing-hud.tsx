'use client'

import { useLayoutEffect, useRef, useState } from 'react'
import { typedEntryOffset } from '../../../lib/typed-entry-place'
import { usePlacementTyping } from '../../../store/use-placement-typing'
import { PlacementCoordinateInput } from '../../tools/shared/placement-coordinate-input'

/** Room for the widest entry; the pill stands in its middle. */
const HUD_WIDTH_PX = 360
const HUD_HEIGHT_PX = 32

/**
 * The typed-entry HUD placed in the plan at `x`/`y` (level-local metres).
 * HTML inside a `foreignObject` is laid out in CSS pixels equal to SVG user
 * units, and the plan's `<g>` is zoomed and rotated, so the box is scaled by
 * `unitsPerPixel` and counter-rotated to stay screen-sized and upright. Both
 * come from the caller: the wall draft renders outside `FloorplanRenderProvider`.
 * It stands beside its point as in 3D (`typedEntryOffset`), and clicks go
 * through it to the plan.
 */
export function FloorplanPlacementTypingHud(props: {
  sceneRotationDeg: number
  unitsPerPixel: number
  x: number
  y: number
}) {
  const isActive = usePlacementTyping((state) => state.isActive)
  return isActive ? <PlacedHud {...props} /> : null
}

function PlacedHud({
  sceneRotationDeg,
  unitsPerPixel,
  x,
  y,
}: {
  sceneRotationDeg: number
  unitsPerPixel: number
  x: number
  y: number
}) {
  const anchor = useRef<SVGGElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [[dx, dy], setOffset] = useState<[number, number]>([0, 0])
  const scale = Math.max(unitsPerPixel, 1e-6)

  // Every render: the plan can be panned, zoomed or turned under an entry that has not moved.
  useLayoutEffect(() => {
    const at = anchor.current?.getScreenCTM?.()
    const pane = anchor.current?.ownerSVGElement?.getBoundingClientRect()
    if (!(at && pane)) return
    const next = typedEntryOffset([at.e - pane.left, at.f - pane.top], pane, {
      width: box.current?.offsetWidth ?? 0,
      height: box.current?.offsetHeight ?? 0,
    })
    setOffset((before) => (before.every((v, i) => Math.abs(v - next[i]!) < 0.5) ? before : next))
  })

  return (
    <g ref={anchor} transform={`translate(${x} ${y}) rotate(${-sceneRotationDeg})`}>
      <foreignObject
        height={HUD_HEIGHT_PX * scale}
        overflow="visible"
        pointerEvents="none"
        style={{ overflow: 'visible' }}
        width={HUD_WIDTH_PX * scale}
        x={(dx - HUD_WIDTH_PX / 2) * scale}
        y={(dy - HUD_HEIGHT_PX / 2) * scale}
      >
        <div
          style={{
            alignItems: 'center',
            display: 'flex',
            height: HUD_HEIGHT_PX,
            justifyContent: 'center',
            overflow: 'visible',
            pointerEvents: 'none',
            transform: `scale(${scale})`,
            transformOrigin: 'top left',
            width: HUD_WIDTH_PX,
          }}
        >
          <div ref={box}>
            <PlacementCoordinateInput />
          </div>
        </div>
      </foreignObject>
    </g>
  )
}
