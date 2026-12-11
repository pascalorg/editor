'use client'

import {
  type AnyNodeId,
  sceneRegistry,
  useHasPointAskHandler,
  useInteractive,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { LiveWalkthroughController, useFirstPersonHud, useViewer } from '@pascal-app/viewer'
import { DroneHud, WalkthroughHud } from '@pascal-app/viewer/ui'
import { useFrame, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { Vector3 } from 'three'
import { playFootstep, setFanHum, stopWalkAudio } from '../../lib/walk-audio'
import { enterPointMode } from '../../lib/point-ask/session'
import useEditor from '../../store/use-editor'
import { usePointAsk } from '../../store/use-point-ask'

const selectPointAskEngaged = (state: ReturnType<typeof usePointAsk.getState>) =>
  state.active ||
  Boolean(state.bubble) ||
  Boolean(state.cardFor && state.pins[state.cardFor]?.behavior === 'persistent')

export function FirstPersonControls() {
  const capture = useEditor((state) => state.isCaptureMode)
  const paused = useEditor((state) => state.captureShutterHold)
  const pointAskEngaged = usePointAsk(selectPointAskEngaged)
  // Read at walkthrough start and end, as the capture rig may own the FOV by then.
  const captureOwnsFov = useCallback(() => useEditor.getState().isCaptureMode, [])
  const onExit = useCallback(() => {
    const editor = useEditor.getState()
    if (editor.isCaptureMode) editor.setCaptureMode(false)
    else editor.setFirstPersonMode(false)
  }, [])

  return (
    <>
      <LiveWalkthroughController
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

const fanPosition = new Vector3()

/** Footsteps every stride walked, and the hum of the nearest running fan. */
function WalkAmbience() {
  const camera = useThree((state) => state.camera)
  const isDroneMode = useEditor((state) => state.firstPersonMovementMode === 'drone')
  const strideRef = useRef<{ x: number; z: number; walked: number } | null>(null)
  const humCheckRef = useRef(0)
  const runningRef = useRef(false)

  useEffect(() => {
    const onShift = (event: KeyboardEvent) => {
      if (event.key === 'Shift') runningRef.current = event.type === 'keydown'
    }
    window.addEventListener('keydown', onShift)
    window.addEventListener('keyup', onShift)
    return () => {
      window.removeEventListener('keydown', onShift)
      window.removeEventListener('keyup', onShift)
      stopWalkAudio()
    }
  }, [])

  useFrame((_, delta) => {
    if (isDroneMode || useViewer.getState().walkthroughSuspended) {
      strideRef.current = null
      setFanHum(null)
      return
    }
    const { x, z } = camera.position
    const last = strideRef.current
    if (last) {
      const step = Math.hypot(x - last.x, z - last.z)
      // A jump of metres in a frame is a teleport (a spawn, a level change), not a walk.
      if (step < 1) last.walked += step
      const running = runningRef.current
      if (last.walked >= (running ? 0.95 : 0.75)) {
        last.walked = 0
        playFootstep(running)
      }
      last.x = x
      last.z = z
    } else {
      strideRef.current = { x, z, walked: 0 }
    }

    humCheckRef.current -= delta
    if (humCheckRef.current > 0) return
    humCheckRef.current = 0.25
    const { nodes } = useScene.getState()
    const { items } = useInteractive.getState()
    let nearest: number | null = null
    for (const id of sceneRegistry.byType.item ?? []) {
      const node = nodes[id as AnyNodeId]
      const interactive = node?.type === 'item' ? node.asset.interactive : undefined
      if (!interactive?.effects.some((effect) => effect.kind === 'animation')) continue
      const toggle = interactive.controls.findIndex((control) => control.kind === 'toggle')
      if (toggle < 0 || !items[id as AnyNodeId]?.controlValues[toggle]) continue
      const object = sceneRegistry.nodes.get(id)
      if (!object) continue
      object.getWorldPosition(fanPosition)
      const distance = fanPosition.distanceTo(camera.position)
      if (nearest === null || distance < nearest) nearest = distance
    }
    setFanHum(nearest)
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
    () =>
      canComment
        ? [
            {
              keys: ['C'],
              action: i18n._({ id: 'editor.walkthroughHud.comment', message: 'comment' }),
              onClick: () => {
                enterPointMode(true)
              },
            },
          ]
        : undefined,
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
