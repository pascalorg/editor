import type { AmbientSound } from '../../schema'

/**
 * The part of a three.js `Object3D` the registry reads: core runs headless and imports nothing
 * from three (DECISIONS.md E-001), and any `Object3D` fits this shape.
 */
export type SoundEmitterObject = {
  readonly visible: boolean
  readonly parent: SoundEmitterObject | null
  readonly isScene?: boolean
  readonly matrixWorld: { readonly elements: ArrayLike<number> }
  updateWorldMatrix(updateParents: boolean, updateChildren: boolean): void
}

export type SoundEmitter = {
  sound: AmbientSound
  /** Where the sound comes from: the object whose clip is playing. */
  object: SoundEmitterObject
  /** How loud it plays right now, 0–1: a clip fading in or out. */
  level: () => number
  /**
   * The level (storey) it stands on, if any: a sound does not carry through floors, so a listener
   * on another level does not hear it.
   */
  levelId?: () => string | null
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

function shown(object: SoundEmitterObject): boolean {
  let current: SoundEmitterObject | null = object
  while (current) {
    if (!current.visible) return false
    if (!current.parent) return current.isScene === true
    current = current.parent
  }
  return false
}

/** A point in world space (a `Vector3` fits): core keeps three.js to types only. */
export type WorldPoint = { readonly x: number; readonly y: number; readonly z: number }

/**
 * The playing `sound` nearest `position` among shown objects: its distance and how loud it plays.
 * Null when none plays. With `listenerLevelId` (the level the listener stands on), a sound on
 * another level is not heard; one with no level (outdoors) always can be.
 */
export function nearestSoundEmitter(
  sound: AmbientSound,
  position: WorldPoint,
  emitters: Iterable<SoundEmitter> = soundEmitterRegistry.values(),
  listenerLevelId: string | null = null,
): { distance: number; level: number } | null {
  let nearest: { distance: number; level: number } | null = null
  for (const emitter of emitters) {
    if (emitter.sound !== sound || !shown(emitter.object)) continue
    if (listenerLevelId !== null) {
      const levelId = emitter.levelId?.() ?? null
      if (levelId !== null && levelId !== listenerLevelId) continue
    }
    const level = emitter.level()
    if (!(level > 0)) continue
    // The object's world position, as `getWorldPosition` reads it, without a runtime three import.
    emitter.object.updateWorldMatrix(true, false)
    const e = emitter.object.matrixWorld.elements
    const distance = Math.hypot(
      (e[12] ?? 0) - position.x,
      (e[13] ?? 0) - position.y,
      (e[14] ?? 0) - position.z,
    )
    if (!nearest || distance < nearest.distance) nearest = { distance, level }
  }
  return nearest
}
