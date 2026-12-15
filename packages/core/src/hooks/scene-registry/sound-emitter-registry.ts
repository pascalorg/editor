import { type Object3D, type Scene, Vector3 } from 'three'
import type { AmbientSound } from '../../schema'

export type SoundEmitter = {
  sound: AmbientSound
  /** Where the sound comes from: the object whose clip is playing. */
  object: Object3D
  /** How loud it plays right now, 0–1: a clip fading in or out. */
  level: () => number
}

/**
 * Sounds playing in the scene right now, for hosts that make them heard (the walkthrough). The
 * player that runs a clip registers it while the clip actually plays, and only when the clip's
 * effect asks for a sound (`AnimationEffect.sound`): a model that never loaded, or a clip left
 * still, is silent. Keyed by the player's own key (a node id and a clip name).
 */
export const soundEmitterRegistry = new Map<string, SoundEmitter>()

/** Registers `emitter` under `key`; the returned function removes it, if it is still the one. */
export function registerSoundEmitter(key: string, emitter: SoundEmitter): () => void {
  soundEmitterRegistry.set(key, emitter)
  return () => {
    if (soundEmitterRegistry.get(key) === emitter) soundEmitterRegistry.delete(key)
  }
}

function shown(object: Object3D): boolean {
  let current: Object3D | null = object
  while (current) {
    if (!current.visible) return false
    if (!current.parent) return (current as Scene).isScene === true
    current = current.parent
  }
  return false
}

const emitterPosition = new Vector3()

/**
 * The playing `sound` nearest `position` among shown objects: its distance and how loud it plays.
 * Null when none plays.
 */
export function nearestSoundEmitter(
  sound: AmbientSound,
  position: Vector3,
  emitters: Iterable<SoundEmitter> = soundEmitterRegistry.values(),
): { distance: number; level: number } | null {
  let nearest: { distance: number; level: number } | null = null
  for (const emitter of emitters) {
    if (emitter.sound !== sound || !shown(emitter.object)) continue
    const level = emitter.level()
    if (!(level > 0)) continue
    emitter.object.getWorldPosition(emitterPosition)
    const distance = emitterPosition.distanceTo(position)
    if (!nearest || distance < nearest.distance) nearest = { distance, level }
  }
  return nearest
}
