'use client'

import {
  nearestSoundEmitter,
  useHasPointAskHandler,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import {
  isTypingTarget,
  LiveWalkthroughController,
  useFirstPersonHud,
  useViewer,
  walkerStatus,
} from '@pascal-app/viewer'
import { DroneHud, useDriveShortcut, WalkthroughHud } from '@pascal-app/viewer/ui'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { Vector3 } from 'three'
import { startArrivalDrive } from '../../lib/arrival-drive'
import { isHouseLightsKey, toggleHouseLights } from '../../lib/house-lights'
import { enterPointMode } from '../../lib/point-ask/session'
import {
  advanceStride,
  playFootstep,
  type Stride,
  setFanHum,
  setWalkAudioPageHidden,
  stopWalkAudio,
  unlockWalkAudio,
} from '../../lib/walk-audio'
import useEditor from '../../store/use-editor'
import { usePointAsk } from '../../store/use-point-ask'

const selectPointAskEngaged = (state: ReturnType<typeof usePointAsk.getState>) =>
  state.active ||
  Boolean(state.bubble) ||
  Boolean(state.cardFor && state.pins[state.cardFor]?.behavior === 'persistent')

export function FirstPersonControls() {
  const capture = useEditor((state) => state.isCaptureMode)
  const isPreviewMode = useEditor((state) => state.isPreviewMode)
  const paused = useEditor((state) => state.captureShutterHold)
  const pointAskEngaged = usePointAsk(selectPointAskEngaged)
  // Read at walkthrough start and end, as the capture rig may own the FOV by then.
  const captureOwnsFov = useCallback(() => useEditor.getState().isCaptureMode, [])
  const onExit = useCallback(() => {
    const editor = useEditor.getState()
    if (editor.isCaptureMode) editor.setCaptureMode(false)
    else editor.setFirstPersonMode(false)
  }, [])

  // L switches every light in the project, house and garden, as the walk goes into the night.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const blocked = {
        typing: isTypingTarget(event.target),
        suspended:
          useViewer.getState().walkthroughSuspended ||
          selectPointAskEngaged(usePointAsk.getState()),
        capturing: useEditor.getState().captureShutterHold,
      }
      if (!isHouseLightsKey(event, blocked)) return
      event.preventDefault()
      toggleHouseLights()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useDriveShortcut(() => isPreviewMode && !capture && startArrivalDrive())
  // Getting into the car, or out of it, is decided in the viewer.
  useEffect(
    () =>
      useViewer.subscribe(({ walkthroughMode, walkthroughMovement }, before) => {
        if (!walkthroughMode || walkthroughMovement === before.walkthroughMovement) return
        useEditor.getState().setFirstPersonMovementMode(walkthroughMovement)
      }),
    [],
  )

  return (
    <>
      <LiveWalkthroughController
        embodied={!capture}
        externalFov={captureOwnsFov}
        externalOverlayActive={pointAskEngaged}
        onExit={onExit}
        paused={paused}
        pointerInteraction={!capture}
        suspendOnUnlock={capture || pointAskEngaged}
      />
      <WalkAmbience />
    </>
  )
}

const walkerPosition = new Vector3()

/**
 * Footsteps every stride walked on the ground, and the hum of the nearest humming object. Reads only
 * the walker's status and the sounds playing in the scene, and goes quiet while the walk is paused.
 */
function WalkAmbience() {
  const camera = useThree((state) => state.camera)
  const strideRef = useRef<Stride | null>(null)
  const humCheckRef = useRef(0)

  useEffect(() => {
    // Audio starts inside a gesture (iOS), and goes quiet in a background tab.
    const unlock = () => unlockWalkAudio()
    const followVisibility = () => setWalkAudioPageHidden(document.hidden)
    window.addEventListener('pointerdown', unlock, true)
    window.addEventListener('keydown', unlock, true)
    window.addEventListener('touchend', unlock, true)
    document.addEventListener('visibilitychange', followVisibility)
    followVisibility()
    return () => {
      window.removeEventListener('pointerdown', unlock, true)
      window.removeEventListener('keydown', unlock, true)
      window.removeEventListener('touchend', unlock, true)
      document.removeEventListener('visibilitychange', followVisibility)
      stopWalkAudio()
    }
  }, [])

  useFrame((_, delta) => {
    if (!walkerStatus.listening || walkerStatus.paused) {
      strideRef.current = null
      humCheckRef.current = 0
      setFanHum(null)
      return
    }
    const position = camera.getWorldPosition(walkerPosition)
    // Footsteps only on foot: the drone flies, but still hears the room.
    if (!walkerStatus.active) strideRef.current = null
    else if (!strideRef.current) strideRef.current = { x: position.x, z: position.z, walked: 0 }
    else if (advanceStride(strideRef.current, position, walkerStatus, delta)) {
      playFootstep(walkerStatus.running)
    }

    humCheckRef.current -= delta
    if (humCheckRef.current > 0) return
    humCheckRef.current = 0.25
    setFanHum(nearestSoundEmitter('hum', position, undefined, walkerStatus.levelId))
  })

  return null
}

export const FirstPersonOverlay = ({ onExit }: { onExit: () => void }) => {
  const i18n = usePascalI18n()
  const hasPlacedSpawn = useScene((state) =>
    Object.values(state.nodes).some((node) => node.type === 'spawn'),
  )
  const floorLabel = useFirstPersonHud((state) => state.floorLabel)
  const zoneLabel = useFirstPersonHud((state) => state.zoneLabel)
  const interact = useFirstPersonHud((state) => state.interact)
  const suspended = useViewer((state) => state.walkthroughSuspended)
  const isDroneMode = useEditor((state) => state.firstPersonMovementMode === 'drone')
  const isCaptureMode = useEditor((state) => state.isCaptureMode)
  const workspaceMode = useEditor((state) => state.workspaceMode)
  const hasPointAsk = useHasPointAskHandler()
  const pointAskEngaged = usePointAsk(selectPointAskEngaged)
  const canComment = hasPointAsk && !isCaptureMode && workspaceMode === 'edit'

  const extraHints = useMemo(
    () => [
      {
        keys: ['L'],
        action: i18n._({ id: 'editor.walkthroughHud.allLights', message: 'all lights' }),
        onClick: () => {
          toggleHouseLights()
        },
      },
      ...(canComment
        ? [
            {
              keys: ['C'],
              action: i18n._({ id: 'editor.walkthroughHud.comment', message: 'comment' }),
              onClick: () => {
                enterPointMode(true)
              },
            },
          ]
        : []),
    ],
    [canComment, i18n],
  )

  const handleExit = useCallback(() => {
    if (document.pointerLockElement) {
      document.exitPointerLock()
    }
    onExit()
  }, [onExit])

  if (isDroneMode) {
    return (
      <DroneHud
        extraHints={extraHints}
        hideBottomHints={pointAskEngaged}
        hideCrosshair={pointAskEngaged}
        onExit={handleExit}
        suspended={suspended}
      />
    )
  }

  return (
    <WalkthroughHud
      extraHints={extraHints}
      floorLabel={floorLabel}
      hideBottomHints={pointAskEngaged}
      hideCrosshair={pointAskEngaged}
      interact={interact}
      onExit={handleExit}
      suspended={suspended}
      zoneLabel={zoneLabel}
    >
      {!hasPlacedSpawn && (
        <div className="corner-smooth rounded-full border border-border/40 bg-background/80 px-3 py-1 text-center text-muted-foreground text-xs shadow-elevation-3 backdrop-blur-xl">
          Place a spawn point from the Build tab to control where walkthrough starts.
        </div>
      )}
    </WalkthroughHud>
  )
}
