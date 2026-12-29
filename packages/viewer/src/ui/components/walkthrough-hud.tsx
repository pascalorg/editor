'use client'

import {
  type AnyNodeId,
  formatLength,
  useInteractive,
  useLocale,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { PersonStanding, Volume2, VolumeX } from 'lucide-react'
import { type MouseEvent, type ReactNode, useMemo, useState } from 'react'
import { walkEyeHeight } from '../../components/viewer/first-person/walk-scale'
import { useAudioSettings } from '../../sfx/audio-settings'
import {
  useFirstPersonHud,
  type WalkthroughInteract,
  type WalkthroughSeenInteract,
} from '../../store/use-first-person-hud'
import useViewer from '../../store/use-viewer'
import { usePointerLocked } from '../hooks/use-pointer-locked'
import { cn } from '../lib/cn'
import { localizedLevelName } from '../lib/level-name'
import { displayRoomName } from '../lib/room-name-messages'
import { DrivingHud, NearCarPrompt } from './driving-hud'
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

function TransitIndicator({
  elevatorId,
  from,
  to,
}: {
  elevatorId: AnyNodeId
  from?: string | null
  to: string
}) {
  const i18n = usePascalI18n()
  const locale = useLocale()
  // Floor focus changes behind the closed doors. Keep the departure label until exit.
  const [departure] = useState(() => {
    if (from) return from
    // Inside a shaft the eye can be over a slab opening with no HUD floor.
    const id = useInteractive.getState().elevators[elevatorId]?.currentLevelId
    const level = id ? useScene.getState().nodes[id] : undefined
    return level?.type === 'level' ? localizedLevelName(level, i18n, locale) : null
  })
  return (
    <div
      className="flex max-w-[90vw] items-center gap-2 rounded-full border border-white/15 bg-black/70 px-4 py-1.5 font-medium text-white text-xs shadow-elevation-3 backdrop-blur-xl"
      role="status"
    >
      {departure && (
        <>
          <span className="truncate text-white/75">{departure}</span>
          <span aria-hidden="true">→</span>
        </>
      )}
      <span className="truncate">{to}</span>
    </div>
  )
}

// A button that took the focus would be pressed again by the next jump.
const keepFocus = (event: MouseEvent) => {
  event.preventDefault()
  event.stopPropagation()
}

/** How high the walker's eyes are asked to be, to 5 cm or to the inch. */
function useEyeHeight() {
  const metres = walkEyeHeight(useViewer((state) => state.walkthroughScale))
  if (useViewer((state) => state.unit) === 'metric') return formatLength(roundTo5cm(metres), 'm')
  const inches = Math.round(metres / 0.0254)
  return `${Math.floor(inches / 12)}′${inches % 12}″`
}
const roundTo5cm = (metres: number) => Math.round(metres * 20) / 20

export function WalkthroughHud(props: WalkthroughHudProps) {
  const driving = useViewer((state) => state.walkthroughMovement === 'drive')
  if (driving) return <DrivingHud onExit={props.onExit} />
  return (
    <>
      <FirstPersonHud {...props} />
      <NearCarPrompt />
    </>
  )
}

function FirstPersonHud({
  drone = false,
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
}: WalkthroughHudProps & { drone?: boolean }) {
  const i18n = usePascalI18n()
  const muted = useAudioSettings((state) => state.muted)
  const touch = useViewer((state) => state.walkthroughInputMode === 'touch')
  const colored = useViewer((state) => state.textures)
  const waiting = useViewer((state) => state.walkthroughScaleWaiting)
  const eyeHeight = useEyeHeight()
  const locked = usePointerLocked()
  const elevatorPicker = useFirstPersonHud((state) => state.elevatorPicker)
  const trip = useFirstPersonHud((state) => state.pendingElevatorTeleport)
  const target = useInteractive((state) =>
    trip ? state.elevators[trip.elevatorId]?.transitTargetLabel : null,
  )
  const closeElevatorPicker = useFirstPersonHud((state) => state.closeElevatorPicker)
  const requestElevatorTeleport = useFirstPersonHud((state) => state.requestElevatorTeleport)
  const sortedElevatorFloors = useMemo(
    () => (elevatorPicker ? [...elevatorPicker.floors].sort((a, b) => b.baseY - a.baseY) : []),
    [elevatorPicker],
  )
  const effectiveHideCrosshair = hideCrosshair || Boolean(elevatorPicker || trip)
  const kbdClass = 'rounded border border-border/60 bg-white/10 px-1.5 py-0.5 font-mono text-[10px]'
  const pillClass =
    'flex items-center gap-1.5 rounded-full border border-border/40 bg-background/70 px-3 py-1 text-muted-foreground text-xs backdrop-blur-xl'
  const audioLabel = muted
    ? i18n._({ id: 'viewer.walkthroughHud.unmute', message: 'Unmute walkthrough audio' })
    : i18n._({ id: 'viewer.walkthroughHud.mute', message: 'Mute walkthrough audio' })
  const audioPill = !drone && (
    <button
      aria-label={audioLabel}
      className={cn(
        pillClass,
        'pointer-events-auto cursor-pointer transition-colors hover:border-border/70 hover:bg-background/85 hover:text-foreground',
        touch &&
          'absolute top-[max(1.5rem,env(safe-area-inset-top))] left-[max(1.5rem,env(safe-area-inset-left))] size-11 justify-center p-0',
      )}
      data-walkthrough-audio-toggle
      onClick={(event) => {
        event.stopPropagation()
        const { muted, setMuted } = useAudioSettings.getState()
        setMuted(!muted)
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      title={audioLabel}
      type="button"
    >
      {!touch && <kbd className={kbdClass}>M</kbd>}
      {muted ? (
        <VolumeX aria-hidden size={touch ? 19 : 15} />
      ) : (
        <Volume2 aria-hidden size={touch ? 19 : 15} />
      )}
    </button>
  )
  const heightPill = !drone && (
    <button
      aria-label={i18n._({
        id: 'viewer.walkthroughHud.eyeHeight',
        message: 'Walker eye height {height}',
        values: { height: eyeHeight },
      })}
      className={cn(
        pillClass,
        'pointer-events-auto cursor-pointer whitespace-nowrap transition-colors hover:border-border/70 hover:bg-background/85 hover:text-foreground',
        touch &&
          'absolute top-[max(1.5rem,env(safe-area-inset-top))] left-[calc(max(1.5rem,env(safe-area-inset-left))+3.25rem)] h-11',
      )}
      data-walkthrough-height
      onClick={(event) => {
        event.stopPropagation()
        useViewer.getState().cycleWalkthroughScale()
      }}
      onMouseDown={keepFocus}
      onPointerDown={(event) => event.stopPropagation()}
      title={
        waiting
          ? i18n._({
              id: 'viewer.walkthroughHud.eyeHeightWaiting',
              message: 'Not enough headroom here: you will grow where there is',
            })
          : i18n._({
              id: 'viewer.walkthroughHud.changeEyeHeight',
              message: 'Change eye height (H): person, small, tall',
            })
      }
      type="button"
    >
      {!touch && <kbd className={kbdClass}>H</kbd>}
      <PersonStanding aria-hidden size={touch ? 19 : 15} />
      <span className={cn('tabular-nums', waiting && 'opacity-50')}>{eyeHeight}</span>
    </button>
  )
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
      className={cn(
        'dark pointer-events-none absolute inset-0 text-foreground',
        touch ? 'z-50' : 'z-30',
      )}
      data-walkthrough-hud
    >
      <div className="absolute top-6 left-1/2 flex -translate-x-1/2 flex-col items-center gap-1.5">
        {trip && target && (
          <TransitIndicator
            elevatorId={trip.elevatorId}
            key={trip.levelId}
            from={floorLabel}
            to={target}
          />
        )}
        {!trip && floorLabel && (
          <div className="font-medium text-[10px] text-muted-foreground uppercase tracking-wider">
            {floorLabel}
          </div>
        )}
        {!trip && zoneLabel && (
          <div className="corner-smooth rounded-full border border-border/40 bg-background/80 px-3 py-1 font-medium text-sm shadow-elevation-3 backdrop-blur-xl">
            <WalkthroughZoneName name={zoneLabel} />
          </div>
        )}
        {children}
      </div>

      {!effectiveHideCrosshair && <WalkthroughCrosshair interact={interact} />}

      {colored && !hideBottomHints && !elevatorPicker && !trip && (
        <WalkthroughSky belowAudio={!drone} suspended={suspended} touch={touch} />
      )}
      {touch && !hideBottomHints && !elevatorPicker && !trip && audioPill}
      {touch && !hideBottomHints && !elevatorPicker && !trip && heightPill}
      {!touch && !hideBottomHints && !elevatorPicker && !trip && (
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
                {locked && <kbd className={kbdClass}>P</kbd>}
                {locked
                  ? 'free cursor'
                  : i18n._({
                      id: 'viewer.walkthroughHud.lockMouse',
                      message: 'Click to lock mouse',
                    })}
              </div>
            </>
          )}
          {heightPill}
          {audioPill}
          {exitPill}
        </div>
      )}

      {!effectiveHideCrosshair && !interact && seenInteract && comeCloserLabel && (
        <div className="absolute top-1/2 left-1/2 mt-7 -translate-x-1/2 whitespace-nowrap text-xs">
          {seenInteract.label} · {comeCloserLabel}
        </div>
      )}

      {!effectiveHideCrosshair && interact && !touch && (
        <div className="absolute top-1/2 left-1/2 mt-7 -translate-x-1/2 whitespace-nowrap">
          <div className="corner-smooth flex items-center gap-1.5 rounded-full border border-border/40 bg-background/80 px-3 py-1 text-xs shadow-elevation-3 backdrop-blur-xl">
            {interact.prompt ? (
              <>
                <span className="font-medium">{interact.prompt}</span>
                <kbd className={kbdClass}>E</kbd>
              </>
            ) : (
              <>
                <kbd className={kbdClass}>E</kbd>
                <span className="text-muted-foreground">or click to</span>
                <span className="font-medium">
                  {interact.verb} {interact.label}
                </span>
              </>
            )}
          </div>
        </div>
      )}

      {elevatorPicker && (
        <div
          aria-label={elevatorPicker.elevatorName}
          aria-modal="true"
          className="pointer-events-auto fixed inset-0 z-40 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
          onClick={(event) => {
            event.stopPropagation()
            closeElevatorPicker()
          }}
          onMouseDown={(event) => event.stopPropagation()}
          role="dialog"
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-border/50 bg-background/95 p-4 text-foreground shadow-2xl backdrop-blur-xl"
            data-elevator-picker
            onClick={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">
                  {i18n._({ id: 'viewer.walkthroughHud.selectFloor', message: 'Select Floor' })}
                </div>
                <div className="truncate font-semibold text-base">
                  {elevatorPicker.elevatorName}
                </div>
              </div>
              <button
                className="flex items-center gap-1.5 rounded-full border border-border/50 bg-white/5 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-border hover:bg-white/10 hover:text-foreground"
                data-elevator-picker-close
                onClick={(event) => {
                  event.stopPropagation()
                  closeElevatorPicker()
                }}
                type="button"
              >
                <kbd className={kbdClass}>Esc</kbd>
                <span>{i18n._({ id: 'viewer.walkthroughHud.close', message: 'Close' })}</span>
              </button>
            </div>
            <div className="flex max-h-[60vh] flex-col gap-1.5 overflow-y-auto pr-1">
              {sortedElevatorFloors.map((floor) => (
                <button
                  className={cn(
                    'flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left text-sm transition-colors',
                    floor.disabled
                      ? 'cursor-not-allowed border-border/20 bg-white/[0.02] text-muted-foreground/50'
                      : floor.isCurrent
                        ? 'cursor-pointer border-emerald-400/50 bg-emerald-400/15 text-foreground hover:bg-emerald-400/20'
                        : 'cursor-pointer border-border/40 bg-white/[0.04] text-foreground hover:border-border/70 hover:bg-white/10',
                  )}
                  data-elevator-floor-id={floor.id}
                  disabled={floor.disabled}
                  key={floor.id}
                  onClick={(event) => {
                    event.stopPropagation()
                    requestElevatorTeleport(elevatorPicker.elevatorId, floor.id)
                  }}
                  type="button"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span className="inline-flex h-7 min-w-8 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-black/30 px-1.5 font-mono font-semibold text-xs">
                      {floor.label}
                    </span>
                    <span className="truncate font-medium">{floor.name}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                    {floor.disabled && (
                      <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px]">
                        {i18n._({ id: 'viewer.walkthroughHud.disabled', message: 'Disabled' })}
                      </span>
                    )}
                    {!floor.disabled && floor.serviceOnly && (
                      <span className="rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                        {i18n._({ id: 'viewer.walkthroughHud.service', message: 'Service' })}
                      </span>
                    )}
                    {floor.isCurrent && (
                      <span className="rounded bg-emerald-400/20 px-1.5 py-0.5 text-[10px] text-emerald-300">
                        {i18n._({ id: 'viewer.walkthroughHud.current', message: 'Current' })}
                      </span>
                    )}
                    <span className="font-mono text-[11px]">{Math.round(floor.baseY)} m</span>
                  </span>
                </button>
              ))}
            </div>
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
    <FirstPersonHud
      drone
      extraHints={extraHints}
      hideBottomHints={hideBottomHints}
      hideCrosshair={hideCrosshair}
      hints={useDroneHints()}
      onExit={onExit}
      suspended={suspended}
    >
      {children}
    </FirstPersonHud>
  )
}

/** The room the walker is in, in the UI language (the scene keeps its stored name). */
function WalkthroughZoneName({ name }: { name: string }) {
  const i18n = usePascalI18n()
  return displayRoomName(name, i18n)
}
