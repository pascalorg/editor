'use client'

import {
  type AnimationEffect,
  type AnyNodeId,
  findLevelAncestorId,
  type Interactive,
  registerSoundEmitter,
  setItemAnimationActive,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import {
  type AnimationAction,
  type AnimationClip,
  AnimationMixer,
  LoopOnce,
  LoopRepeat,
  Object3D,
} from 'three'

/** Actions keyed by the clip names the script wrote (`open`, `loop`, `Princess twirl`). */
export type ScriptedClipActions = Record<string, AnimationAction | null | undefined>

let nextClipMixerId = 0

/** Own the action cache so replacing clips cannot retain bindings to an old artifact. */
export function useClipActions(
  clips: AnimationClip[],
  root: RefObject<Object3D | null>,
  nodeId?: string,
) {
  const { mixer, actions, cached, lifecycle, animKey } = useMemo(() => {
    const mixer = new AnimationMixer(new Object3D())
    const cached = new Map<string, AnimationAction>()
    const lifecycle = { active: true }
    const animKey = nodeId ?? `scripted-clip:${++nextClipMixerId}`
    const actions: Record<string, AnimationAction | null> = {}
    for (const clip of clips) {
      Object.defineProperty(actions, clip.name, {
        enumerable: true,
        configurable: true,
        get: () => {
          if (!lifecycle.active || !root.current) return null
          let action = cached.get(clip.name)
          if (!action) {
            action = mixer.clipAction(clip, root.current)
            cached.set(clip.name, action)
          }
          return action
        },
      })
    }
    return { mixer, actions, cached, lifecycle, animKey }
  }, [clips, root, nodeId])
  useFrame((state, delta) => {
    let runningBefore = false
    for (const action of cached.values()) {
      if (action.isRunning() && action.timeScale !== 0) {
        runningBefore = true
        break
      }
    }
    if (runningBefore) {
      setItemAnimationActive(animKey, true)
      mixer.update(delta)
    }
    let runningAfter = false
    let invalidateOnce = false
    if (runningBefore) {
      for (const action of cached.values()) {
        if (action.isRunning() && action.timeScale !== 0) {
          runningAfter = true
          if (action.loop === LoopOnce) invalidateOnce = true
        }
      }
    }
    setItemAnimationActive(animKey, runningAfter)
    // A one-shot clip (a door opening) plays to its end; a looping one is ambient motion.
    if (invalidateOnce) state.invalidate()
  })
  useLayoutEffect(() => {
    lifecycle.active = true
    return () => {
      // React's development prop diff can read old getters after cleanup.
      lifecycle.active = false
      setItemAnimationActive(animKey, false)
      mixer.stopAllAction()
      const roots = new Set([...cached.values()].map((action) => action.getRoot()))
      cached.clear()
      for (const object of roots) mixer.uncacheRoot(object)
    }
  }, [mixer, cached, lifecycle, animKey])
  return actions
}

/** Whether an effect's toggle is on; an effect without one always runs. */
const useEffectControl = (nodeId: AnyNodeId, control: number | undefined) =>
  useInteractive((s) =>
    control === undefined ? true : Boolean(s.items[nodeId]?.controlValues[control]),
  )

/**
 * An authored object's clips, each driven by its own toggle: an open-close
 * effect plays `open` once and holds, closing plays `close` or `open` reversed;
 * an ambient effect plays its clip while its toggle is on (always, for `loop`).
 * Shared by the live item renderer and the baked viewer.
 */
export function ScriptedClips({
  nodeId,
  interactive,
  actions,
  onPlay,
}: {
  nodeId: AnyNodeId
  interactive: Interactive
  actions: ScriptedClipActions
  onPlay?: () => void
}) {
  const effects = interactive.effects.filter(
    (effect): effect is AnimationEffect => effect.kind === 'animation',
  )
  return (
    <>
      {effects.map((effect) =>
        effect.mode === 'open-close' ? (
          <OpenCloseClip
            onPlay={onPlay}
            actions={actions}
            effect={effect}
            key={effect.clips.on}
            nodeId={nodeId}
          />
        ) : (
          <PlayClip
            onPlay={onPlay}
            actions={actions}
            effect={effect}
            key={effect.clips.on ?? effect.clips.loop}
            nodeId={nodeId}
          />
        ),
      )}
    </>
  )
}

const PlayClip = ({
  nodeId,
  effect,
  actions,
  onPlay,
}: {
  nodeId: AnyNodeId
  effect: AnimationEffect
  actions: ScriptedClipActions
  onPlay?: () => void
}) => {
  const on = useEffectControl(nodeId, effect.control)
  const name = effect.clips.on ?? effect.clips.loop
  useEffect(() => {
    const action = name ? actions[name] : undefined
    return () => {
      action?.stop()
    }
  }, [actions, name])
  useEffect(() => {
    const action = name ? actions[name] : undefined
    if (!action) return
    if (on) {
      action.setLoop(LoopRepeat, Number.POSITIVE_INFINITY)
      action.clampWhenFinished = false
      action.paused = false
      onPlay?.()
      action.play()
    } else {
      // Hold the pose where it was, like pausing a music box.
      action.paused = true
    }
  }, [actions, name, on, onPlay])
  // Heard while the clip plays, when the effect asks for a sound.
  const sound = effect.sound
  useEffect(() => {
    const action = name ? actions[name] : undefined
    if (!on || !sound || !action) return
    return registerSoundEmitter(`${nodeId}:${name}`, {
      sound,
      // `useClipActions` binds every action to the model root.
      object: action.getRoot() as Object3D,
      level: () => (action.isRunning() ? 1 : 0),
      // Its storey, read when heard: a sound does not carry through floors.
      levelId: () => findLevelAncestorId(nodeId, useScene.getState().nodes),
    })
  }, [actions, name, on, sound, nodeId])
  return null
}

const OpenCloseClip = ({
  nodeId,
  effect,
  actions,
  onPlay,
}: {
  nodeId: AnyNodeId
  effect: AnimationEffect
  actions: ScriptedClipActions
  onPlay?: () => void
}) => {
  const isOpen = useEffectControl(nodeId, effect.control)
  const mounted = useRef(false)
  useEffect(() => {
    const open = effect.clips.on ? actions[effect.clips.on] : undefined
    const close = effect.clips.off ? actions[effect.clips.off] : undefined
    return () => {
      open?.stop()
      close?.stop()
      mounted.current = false
    }
  }, [actions, effect.clips.on, effect.clips.off])
  useEffect(() => {
    const open = effect.clips.on ? actions[effect.clips.on] : undefined
    const close = effect.clips.off ? actions[effect.clips.off] : undefined
    if (!open) return
    const first = !mounted.current
    mounted.current = true
    for (const action of [open, close]) {
      if (!action) continue
      action.setLoop(LoopOnce, 1)
      action.clampWhenFinished = true
    }
    if (isOpen) {
      onPlay?.()
      close?.stop()
      open.paused = false
      open.timeScale = 1
      if (!open.isRunning()) open.reset()
      open.play()
      // Already open when the scene loads: hold the open pose, no swing.
      if (first) open.time = open.getClip().duration
      return
    }
    if (first) return
    onPlay?.()
    if (close) {
      open.stop()
      close.reset().play()
      return
    }
    open.paused = false
    open.timeScale = -1
    open.play()
  }, [actions, effect.clips.on, effect.clips.off, isOpen, onPlay])
  return null
}
