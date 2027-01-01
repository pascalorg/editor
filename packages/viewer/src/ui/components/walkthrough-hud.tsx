'use client'

import { usePascalI18n } from '@pascal-app/core'
import { type ReactNode, useMemo } from 'react'
import type { WalkthroughInteract, WalkthroughSeenInteract } from '../../store/use-first-person-hud'
import useViewer from '../../store/use-viewer'
import { cn } from '../lib/cn'
import { displayRoomName } from '../lib/room-name-messages'
import { WalkthroughSky } from './walkthrough-sky'

/** A control shown in the HUD's key strip: its keys (as printed on the keycaps) and what they do. */
export type WalkthroughHint = {
  keys: readonly string[]
  action: string
  /** When set, the pill renders as an interactive button (useful when cursor is unlocked). */
  onClick?: () => void
}

export type WalkthroughHudProps = {
  floorLabel?: string | null
  zoneLabel?: string | null
  interact?: WalkthroughInteract
  /** Opt in by passing the controller's seenInteract and a localized prompt, e.g. "Come a little closer". */
  seenInteract?: WalkthroughSeenInteract
  comeCloserLabel?: string
  /** Movement controls listed before the cursor and exit pills. */
  hints?: readonly WalkthroughHint[]
  /** Extra single-key pills appended before P / Esc (e.g. "C comment"). */
  extraHints?: readonly WalkthroughHint[]
  /** Pointer lock temporarily released (OS screenshot) — the pill flips to
   *  "Click to resume" and lets clicks fall through to the canvas. */
  suspended?: boolean
  /** Hide the centered crosshair and interact prompt while an overlay owns the pointer. */
  hideCrosshair?: boolean
  /** Hide the bottom shortcut pills while another tool HUD owns the shortcuts. */
  hideBottomHints?: boolean
  onExit?: () => void
  children?: ReactNode
}

/** The centered walkthrough pointer: a dot that grows into a green ring over
 *  an interactable (door / window / elevator). Also mounted by the snapshot
 *  capture overlay so walk / drone framing keeps the same E-to-open pointer. */
export function WalkthroughCrosshair({ interact }: { interact: WalkthroughInteract }) {
  return (
    <div
      className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
      data-walkthrough-crosshair
    >
      <div
        className={cn(
          'rounded-full transition-all duration-150',
          interact
            ? 'h-4 w-4 border-2 border-emerald-400 bg-emerald-400/10'
            : 'h-1.5 w-1.5 bg-white/80 shadow-[0_0_2px_rgba(0,0,0,0.6)]',
        )}
      />
    </div>
  )
}

export function WalkthroughHud({
  floorLabel,
  zoneLabel,
  interact = null,
  seenInteract = null,
  comeCloserLabel,
  hints,
  extraHints,
  suspended = false,
  hideCrosshair = false,
  hideBottomHints = false,
  onExit,
  children,
}: WalkthroughHudProps) {
  const touch = useViewer((state) => state.walkthroughInputMode === 'touch')
  const colored = useViewer((state) => state.textures)
  const kbdClass = 'rounded border border-border/60 bg-white/10 px-1.5 py-0.5 font-mono text-[10px]'
  const pillClass =
    'flex items-center gap-1.5 rounded-full border border-border/40 bg-background/70 px-3 py-1 text-muted-foreground text-xs backdrop-blur-xl'
  const exitContent = (
    <>
      <kbd className={kbdClass}>Esc</kbd>
      to exit
    </>
  )

  const exitPill = onExit ? (
    <button
      className={cn(
        pillClass,
        'pointer-events-auto cursor-pointer transition-colors hover:border-border/70 hover:bg-background/85 hover:text-foreground',
      )}
      onClick={(event) => {
        event.stopPropagation()
        onExit()
      }}
      type="button"
    >
      {exitContent}
    </button>
  ) : (
    <div className={pillClass}>{exitContent}</div>
  )
  const renderExtraHints = () =>
    extraHints?.map(({ keys, action, onClick }) => {
      const content = (
        <>
          {keys.map((key, keyIndex) => (
            <span className="flex items-center gap-1" key={key}>
              {keyIndex > 0 && <span className="text-muted-foreground/60">/</span>}
              <kbd className={kbdClass}>{key}</kbd>
            </span>
          ))}
          {action}
        </>
      )
      if (onClick) {
        return (
          <button
            className={cn(
              pillClass,
              'pointer-events-auto cursor-pointer transition-colors hover:border-border/70 hover:bg-background/85 hover:text-foreground',
            )}
            key={action}
            onClick={(event) => {
              event.stopPropagation()
              onClick()
            }}
            type="button"
          >
            {content}
          </button>
        )
      }
      return (
        <div className={pillClass} key={action}>
          {content}
        </div>
      )
    })

  return (
    <div
      className="dark pointer-events-none absolute inset-0 z-30 text-foreground"
      data-walkthrough-hud
    >
      <div className="absolute top-6 left-1/2 flex -translate-x-1/2 flex-col items-center gap-1.5">
        {floorLabel && (
          <div className="font-medium text-[10px] text-muted-foreground uppercase tracking-wider">
            {floorLabel}
          </div>
        )}
        {zoneLabel && (
          <div className="corner-smooth rounded-full border border-border/40 bg-background/80 px-3 py-1 font-medium text-sm shadow-elevation-3 backdrop-blur-xl">
            <WalkthroughZoneName name={zoneLabel} />
          </div>
        )}
        {children}
      </div>

      {!hideCrosshair && <WalkthroughCrosshair interact={interact} />}

      {colored && !hideBottomHints && <WalkthroughSky suspended={suspended} touch={touch} />}
      {!touch && !hideBottomHints && (
        <div className="absolute bottom-6 left-1/2 flex -translate-x-1/2 items-center gap-2">
          {suspended ? (
            <>
              <div className={pillClass}>
                <span className="font-medium text-foreground">Click</span>
                <span>or</span>
                <kbd className={kbdClass}>P</kbd>
                <span>to resume</span>
              </div>
              {renderExtraHints()}
              {exitPill}
            </>
          ) : (
            <>
              {hints && hints.length > 0 ? (
                <div className={pillClass}>
                  {hints.map(({ keys, action }, index) => (
                    <span className="flex items-center gap-1.5" key={action}>
                      {index > 0 && <span className="text-muted-foreground/60">·</span>}
                      {keys.map((key, keyIndex) => (
                        <span className="flex items-center gap-1" key={key}>
                          {keyIndex > 0 && <span className="text-muted-foreground/60">/</span>}
                          <kbd className={kbdClass}>{key}</kbd>
                        </span>
                      ))}
                      {action}
                    </span>
                  ))}
                </div>
              ) : null}
              {renderExtraHints()}
              <div className={pillClass}>
                <kbd className={kbdClass}>P</kbd>
                free cursor
              </div>
              {exitPill}
            </>
          )}
        </div>
      )}

      {!hideCrosshair && !interact && seenInteract && comeCloserLabel && (
        <div className="absolute top-1/2 left-1/2 mt-7 -translate-x-1/2 whitespace-nowrap text-xs">
          {seenInteract.label} · {comeCloserLabel}
        </div>
      )}

      {!hideCrosshair && interact && !touch && (
        <div className="absolute top-1/2 left-1/2 mt-7 -translate-x-1/2 whitespace-nowrap">
          <div className="corner-smooth flex items-center gap-1.5 rounded-full border border-border/40 bg-background/80 px-3 py-1 text-xs shadow-elevation-3 backdrop-blur-xl">
            <kbd className="rounded border border-border/60 bg-white/10 px-1.5 py-0.5 font-mono text-[10px]">
              E
            </kbd>
            <span className="text-muted-foreground">or click to</span>
            <span className="font-medium">
              {interact.verb} {interact.label}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

/** The drone's key strip: the movement controls of the viewer's `DroneController`. */
function useDroneHints(): readonly WalkthroughHint[] {
  const i18n = usePascalI18n()
  return useMemo(
    () => [
      {
        keys: ['WASD'],
        action: i18n._({ id: 'editor.walkthroughHud.drone.move', message: 'move' }),
      },
      {
        keys: ['Space', 'E'],
        action: i18n._({ id: 'editor.walkthroughHud.drone.up', message: 'up' }),
      },
      {
        keys: ['Q'],
        action: i18n._({ id: 'editor.walkthroughHud.drone.down', message: 'down' }),
      },
      {
        keys: ['Shift'],
        action: i18n._({ id: 'editor.walkthroughHud.drone.boost', message: 'boost' }),
      },
      {
        keys: ['Alt'],
        action: i18n._({ id: 'editor.walkthroughHud.drone.slow', message: 'slow' }),
      },
    ],
    [i18n],
  )
}

/** The walkthrough HUD for the drone: the plain pointer dot and the flight keys, no room or door prompts. */
export function DroneHud({
  extraHints,
  hideBottomHints,
  hideCrosshair,
  suspended,
  onExit,
  children,
}: Pick<
  WalkthroughHudProps,
  'extraHints' | 'hideBottomHints' | 'hideCrosshair' | 'suspended' | 'onExit' | 'children'
>) {
  return (
    <WalkthroughHud
      extraHints={extraHints}
      hideBottomHints={hideBottomHints}
      hideCrosshair={hideCrosshair}
      hints={useDroneHints()}
      onExit={onExit}
      suspended={suspended}
    >
      {children}
    </WalkthroughHud>
  )
}

/** The room the walker is in, in the UI language (the scene keeps its stored name). */
function WalkthroughZoneName({ name }: { name: string }) {
  const i18n = usePascalI18n()
  return displayRoomName(name, i18n)
}
