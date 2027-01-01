'use client'

import { type AnyNodeId, usePascalI18n, useScene } from '@pascal-app/core'
import type { MouseEvent, ReactNode } from 'react'
import { vehicleOf } from '../../components/viewer/first-person/driveable-car'
import { useDrivingHudStore } from '../../components/viewer/first-person/driving-physics'
import { canFullscreen, toggleWalkthroughFullscreen, useFullscreen } from '../../lib/fullscreen'
import useViewer from '../../store/use-viewer'
import { usePointerLocked } from '../hooks/use-pointer-locked'
import { cn } from '../lib/cn'
import { WalkthroughSky } from './walkthrough-sky'

const GLASS = 'border border-white/12 bg-black/70 shadow-elevation-3 backdrop-blur-2xl'
const KBD =
  'rounded border border-white/15 bg-white/10 px-1.5 py-0.5 font-mono text-[10px] text-white/70'

// A button that took the focus would be pressed again by the driver's next key.
const keepFocus = (event: MouseEvent) => {
  event.preventDefault()
  event.stopPropagation()
}

function Pill({
  keyLabel,
  on,
  disabled,
  onPress,
  children,
}: {
  keyLabel: string
  /** Leave out for what is done and not switched. */
  on?: boolean
  disabled?: boolean
  onPress: () => void
  children: ReactNode
}) {
  return (
    <button
      aria-pressed={on}
      className={cn(
        'pointer-events-auto flex h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-xs transition-colors',
        on ? 'bg-sky-300/18 text-sky-100' : 'text-white/75 hover:bg-white/10 hover:text-white',
        disabled && 'pointer-events-none opacity-40',
      )}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation()
        onPress()
      }}
      onMouseDown={keepFocus}
      type="button"
    >
      <kbd className={KBD}>{keyLabel}</kbd>
      {children}
    </button>
  )
}

const Divider = () => <span aria-hidden className="mx-1 h-5 w-px bg-white/12" />

function Speed() {
  const speed = useDrivingHudStore((state) => state.speedKmh)
  const gear = useDrivingHudStore((state) => state.gear)
  return (
    <div className="flex items-center gap-3 pr-1 pl-3">
      <div className="flex items-baseline gap-1">
        <span className="min-w-[3ch] text-right font-light text-2xl text-white tabular-nums leading-none">
          {speed}
        </span>
        <span className="text-[10px] text-white/50">km/h</span>
      </div>
      <div className="flex gap-1.5 font-medium text-[11px]" data-driving-gear={gear}>
        {(['P', 'R', 'D'] as const).map((each) => (
          <span className={each === gear ? 'text-sky-200' : 'text-white/25'} key={each}>
            {each}
          </span>
        ))}
      </div>
    </div>
  )
}

/** The driver's strip. The keys belong to the `DrivingController`: a press here only asks it. */
export function DrivingHud({ onExit }: { onExit?: () => void }) {
  const i18n = usePascalI18n()
  const touch = useViewer((state) => state.walkthroughInputMode === 'touch')
  const colored = useViewer((state) => state.textures)
  const cameraView = useDrivingHudStore((state) => state.cameraView)
  const arriving = useDrivingHudStore((state) => state.autoArriving)
  const canExit = useDrivingHudStore((state) => state.canExit)
  const headlights = useDrivingHudStore((state) => state.headlightsOn)
  const wipers = useDrivingHudStore((state) => state.wiperEnabled)
  const fullscreen = useFullscreen()
  const locked = usePointerLocked()
  const ask = useDrivingHudStore.getState()
  return (
    <div
      className={cn(
        'dark pointer-events-none absolute inset-0 text-foreground',
        touch ? 'z-50' : 'z-30',
      )}
      data-driving-hud
      data-walkthrough-hud
    >
      {colored && <WalkthroughSky belowAudio={false} suspended={!locked} touch={touch} />}
      <div
        className={cn(
          'absolute bottom-4 left-1/2 flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-0.5 rounded-[1.625rem] p-1.5',
          GLASS,
        )}
      >
        <Speed />
        <Divider />
        <Pill disabled={!canExit} keyLabel="E" onPress={ask.requestExitCar}>
          {i18n._({ id: 'viewer.drivingHud.exitCar', message: 'Exit car' })}
        </Pill>
        <Pill
          disabled={!canExit}
          keyLabel="C"
          on={cameraView === 'chase'}
          onPress={ask.requestToggleCamera}
        >
          {i18n._({ id: 'viewer.drivingHud.camera', message: 'Cam' })}
        </Pill>
        <Pill disabled={!canExit} keyLabel="G" on={arriving} onPress={ask.requestToggleAutoArrival}>
          {i18n._({ id: 'viewer.drivingHud.autoArrive', message: 'Auto-arrive' })}
        </Pill>
        <Divider />
        <Pill keyLabel="L" on={headlights} onPress={ask.requestToggleHeadlights}>
          {i18n._({ id: 'viewer.drivingHud.lights', message: 'Lights' })}
        </Pill>
        <Pill keyLabel="R" on={wipers} onPress={ask.requestToggleWipers}>
          {i18n._({ id: 'viewer.drivingHud.wipers', message: 'Wipers' })}
        </Pill>
        {!touch && (
          <span className="flex h-8 items-center gap-1.5 whitespace-nowrap px-2.5 text-white/60 text-xs">
            <kbd className={KBD}>P</kbd>
            {locked
              ? i18n._({ id: 'viewer.drivingHud.freeCursor', message: 'Free cursor' })
              : i18n._({ id: 'viewer.drivingHud.lookAround', message: 'or click to look around' })}
          </span>
        )}
        {canFullscreen() && (
          <Pill keyLabel="F" on={fullscreen} onPress={toggleWalkthroughFullscreen}>
            {i18n._({ id: 'viewer.drivingHud.fullscreen', message: 'Fullscreen' })}
          </Pill>
        )}
        {onExit && (
          <>
            <Divider />
            <Pill keyLabel="Esc" onPress={onExit}>
              {i18n._({ id: 'viewer.drivingHud.leave', message: 'Leave' })}
            </Pill>
          </>
        )}
      </div>
    </div>
  )
}

/** Offers the parked car to the walker who stands beside it. */
export function NearCarPrompt() {
  const i18n = usePascalI18n()
  const nearCar = useDrivingHudStore((state) => state.nearCar)
  const carId = useDrivingHudStore((state) => state.parkedCar?.nodeId)
  const car = useScene((state) => (carId ? state.nodes[carId as AnyNodeId] : undefined))
  const vehicle = vehicleOf(car)
  const onFoot = useViewer((state) => state.walkthroughMovement === 'walk')
  if (!nearCar || !onFoot || !vehicle) return null
  return (
    <div
      className="dark pointer-events-none absolute inset-0 z-30 text-foreground"
      data-near-car-prompt
    >
      <button
        className={cn(
          'pointer-events-auto absolute top-1/2 left-1/2 mt-16 flex -translate-x-1/2 cursor-pointer items-center gap-2 whitespace-nowrap rounded-full px-3.5 py-1.5 text-white text-xs transition-colors hover:bg-black/80',
          GLASS,
        )}
        onClick={(event) => {
          event.stopPropagation()
          useViewer.getState().enterWalkthrough('drive')
        }}
        onMouseDown={keepFocus}
        type="button"
      >
        <kbd className={KBD}>E</kbd>
        <span className="text-white/65">
          {i18n._({ id: 'viewer.drivingHud.enter', message: 'Enter' })}
        </span>
        <span className="font-medium">{vehicle.name}</span>
      </button>
    </div>
  )
}
