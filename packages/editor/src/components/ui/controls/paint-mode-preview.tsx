'use client'

import { type MessageDescriptor, usePascalI18n } from '@pascal-app/core'
import { Popover, PopoverAnchor, PopoverContent } from '@pascal-app/viewer/ui'
import { type ReactNode, useEffect, useRef, useState } from 'react'

/**
 * Looping previews of the two ways to paint, drawn as SVG (SMIL) animations so
 * they play like GIFs with no asset to ship: the same small scene, painted in
 * place (regular), or with one wall taken out, turned square to the camera and
 * painted (isolated). A recorded GIF can replace either one later.
 */

export type PaintingKind = 'regular' | 'isolated'

const PAINT = '#d9734e'
const DURATION = '5s'
const LOOP = { dur: DURATION, repeatCount: 'indefinite' } as const

// The scene: three walls on a floor, the middle one at an angle.
const WALL_LEFT = '18,38 52,30 52,78 18,82'
const WALL_TARGET = '66,34 118,46 118,80 66,77'
const WALL_RIGHT = '128,46 148,42 148,80 128,80'
// The target wall square to the camera.
const WALL_FRONT = '40,26 120,26 120,80 40,80'

function Cursor({ path, keyTimes }: { path: string; keyTimes: string }) {
  return (
    <g>
      <animateTransform
        attributeName="transform"
        calcMode="spline"
        keySplines={keyTimes
          .split(';')
          .slice(1)
          .map(() => '0.4 0 0.2 1')
          .join(';')}
        keyTimes={keyTimes}
        type="translate"
        values={path}
        {...LOOP}
      />
      <path
        d="M0 0 L0 11.5 L3.2 8.6 L5.6 13.6 L7.7 12.6 L5.4 7.8 L9.6 7.6 Z"
        fill="#fff"
        stroke="#111"
        strokeLinejoin="round"
        strokeWidth="1"
      />
    </g>
  )
}

/** A ring that pulses where the cursor clicks, `at` a point (0–1) of the loop. */
function ClickPulse({ cx, cy, at }: { cx: number; cy: number; at: number }) {
  const keyTimes = `0;${at};${at + 0.08};1`
  return (
    <circle cx={cx} cy={cy} fill="none" r="0" stroke={PAINT} strokeWidth="1.5">
      <animate attributeName="r" keyTimes={keyTimes} values="0;0;9;9" {...LOOP} />
      <animate attributeName="opacity" keyTimes={keyTimes} values="0;1;0;0" {...LOOP} />
    </circle>
  )
}

function Scene({ children }: { children: ReactNode }) {
  return (
    <svg aria-hidden="true" className="block h-auto w-full" fill="none" viewBox="0 0 160 100">
      <path d="M0 82 H160" stroke="currentColor" strokeOpacity="0.18" />
      {children}
    </svg>
  )
}

const wallStyle = {
  fill: 'currentColor',
  fillOpacity: 0.14,
  stroke: 'currentColor',
  strokeOpacity: 0.45,
  strokeLinejoin: 'round' as const,
}

export function RegularPaintingPreview() {
  return (
    <Scene>
      <polygon points={WALL_LEFT} {...wallStyle} />
      <polygon points={WALL_RIGHT} {...wallStyle} />
      <polygon points={WALL_TARGET} {...wallStyle} />
      {/* The paint lands on the wall as it stands, at its angle. */}
      <polygon fill={PAINT} opacity="0" points={WALL_TARGET}>
        <animate attributeName="opacity" keyTimes="0;0.36;0.46;0.9;1" values="0;0;0.9;0.9;0" {...LOOP} />
      </polygon>
      <ClickPulse at={0.34} cx={92} cy={60} />
      <Cursor keyTimes="0;0.32;0.9;1" path="24 92;92 60;92 60;24 92" />
    </Scene>
  )
}

export function IsolatedPaintingPreview() {
  const i18n = usePascalI18n()
  const hide = { keyTimes: '0;0.1;0.2;0.9;1', values: '1;1;0;0;1' }
  const turn = {
    keyTimes: '0;0.22;0.4;0.9;1',
    values: `${WALL_TARGET};${WALL_TARGET};${WALL_FRONT};${WALL_FRONT};${WALL_TARGET}`,
    calcMode: 'spline',
    keySplines: '0 0 1 1;0.4 0 0.2 1;0 0 1 1;0.4 0 0.2 1',
  }
  return (
    <Scene>
      {/* Everything else steps away… */}
      <polygon points={WALL_LEFT} {...wallStyle}>
        <animate attributeName="opacity" {...hide} {...LOOP} />
      </polygon>
      <polygon points={WALL_RIGHT} {...wallStyle}>
        <animate attributeName="opacity" {...hide} {...LOOP} />
      </polygon>
      {/* …and the wall turns to face the camera. */}
      <polygon points={WALL_TARGET} {...wallStyle}>
        <animate attributeName="points" {...turn} {...LOOP} />
      </polygon>
      <polygon fill={PAINT} opacity="0" points={WALL_TARGET}>
        <animate attributeName="points" {...turn} {...LOOP} />
        <animate attributeName="opacity" keyTimes="0;0.6;0.7;0.9;1" values="0;0;0.9;0.9;0" {...LOOP} />
      </polygon>
      {/* The view it was turned to. */}
      <g opacity="0">
        <animate attributeName="opacity" keyTimes="0;0.38;0.44;0.88;0.92;1" values="0;0;1;1;0;0" {...LOOP} />
        <rect fill="currentColor" fillOpacity="0.12" height="11" rx="5.5" width="28" x="66" y="9" />
        <text
          fill="currentColor"
          fillOpacity="0.8"
          fontFamily="inherit"
          fontSize="7"
          fontWeight="500"
          textAnchor="middle"
          x="80"
          y="16.6"
        >
          {i18n._({ id: 'editor.paint.view.front', message: 'Front' })}
        </text>
      </g>
      <ClickPulse at={0.58} cx={80} cy={54} />
      <Cursor keyTimes="0;0.42;0.56;0.9;1" path="130 92;130 92;80 54;80 54;130 92" />
    </Scene>
  )
}

export const PAINTING_KINDS: Record<
  PaintingKind,
  { title: MessageDescriptor; caption: MessageDescriptor; Preview: () => ReactNode }
> = {
  regular: {
    title: /* i18n */ { id: 'editor.paint.regularPainting', message: 'Regular painting' },
    caption: /* i18n */ {
      id: 'editor.paint.regularPaintingCaption',
      message: 'Paint surfaces where they stand, from the view you have.',
    },
    Preview: RegularPaintingPreview,
  },
  isolated: {
    title: /* i18n */ { id: 'editor.paint.isolatedPainting', message: 'Isolated painting' },
    caption: /* i18n */ {
      id: 'editor.paint.isolatedPaintingCaption',
      message: 'Click an object: it shows on its own, square to the camera.',
    },
    Preview: IsolatedPaintingPreview,
  },
}

function PreviewTile({ kind }: { kind: PaintingKind }) {
  const i18n = usePascalI18n()
  const { title, caption, Preview } = PAINTING_KINDS[kind]
  return (
    <div className="min-w-0 flex-1 space-y-2">
      <div className="overflow-hidden rounded-[10px] bg-raised px-2 pt-2 text-foreground">
        <Preview />
      </div>
      <div className="space-y-0.5 px-0.5">
        <div className="font-medium text-[12px] text-foreground">{i18n._(title)}</div>
        <div className="text-[11px] text-muted-foreground leading-snug">{i18n._(caption)}</div>
      </div>
    </div>
  )
}

type HoverHandlers = { onPointerEnter: () => void; onPointerLeave: () => void }

/**
 * A row whose parts open a preview card beside it while the pointer rests on
 * them (or on the card). The card anchors to the whole row, so it opens past
 * the panel's edge rather than over it. `hover(['regular'])` shows that mode;
 * both kinds show them side by side.
 */
export function PaintModePreviewRow({
  className,
  children,
}: {
  className?: string
  children: (hover: (kinds: PaintingKind[]) => HoverHandlers) => ReactNode
}) {
  const [kinds, setKinds] = useState<PaintingKind[] | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const schedule = (next: PaintingKind[] | null, delay: number) => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setKinds(next), delay)
  }
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )
  // Moving between parts of an open row switches the card at once.
  const hover = (next: PaintingKind[]): HoverHandlers => ({
    onPointerEnter: () => schedule(next, kinds ? 0 : 350),
    onPointerLeave: () => schedule(null, 150),
  })
  const shown = useRef<PaintingKind[]>(['regular'])
  if (kinds) shown.current = kinds

  return (
    <Popover onOpenChange={(open) => !open && setKinds(null)} open={kinds !== null}>
      <PopoverAnchor asChild>
        <div className={className}>{children(hover)}</div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className={`rounded-[14px] p-2.5 ${shown.current.length > 1 ? 'w-[380px]' : 'w-[200px]'}`}
        // A hover card, never focused: Escape is not its to take.
        data-escape-passthrough=""
        onCloseAutoFocus={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={() => schedule(shown.current, 0)}
        onPointerLeave={() => schedule(null, 150)}
        side="right"
        sideOffset={22}
      >
        <div className="flex gap-2.5">
          {shown.current.map((kind) => (
            <PreviewTile key={kind} kind={kind} />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
