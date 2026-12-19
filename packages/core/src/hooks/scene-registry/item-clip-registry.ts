import type * as THREE from 'three'

export type ItemClipEntry = {
  /** The clip to re-emit (e.g. a fan's "On" spin). */
  clip: THREE.AnimationClip
  /** Plays looping in the baked viewer (ambient motion) vs once. */
  loop: boolean
  /** Suffix of the baked clip name, `<node id>: <name>`; the viewer drives `loop`. */
  name: string
}

/**
 * Catalog-item animation clips the bake needs to re-emit. A catalog GLB ships
 * its own clips (the live item renderer loads + plays them), but those clips
 * are not part of the editor scene graph, so the GLB export can't see them on
 * its own. The item renderer registers the resolved clip per node id while the
 * scene is live; `glb-export` reads this and retargets the clip onto the baked
 * item subtree. Door/window motion is synthesized separately and never goes
 * here. Keyed by node id (an authored object registers each of its clips);
 * cleared with the rest of the scene refs on unload.
 */
export const itemClipRegistry = new Map<string, ItemClipEntry[]>()

const activeItemAnimations = new Set<string>()
let playbackRevision = 0

const playbackListeners = new Set<(key: string) => void>()

export function subscribeItemPlayback(listener: (key: string) => void) {
  playbackListeners.add(listener)
  return () => {
    playbackListeners.delete(listener)
  }
}

export function isItemAnimationActive(key: string) {
  return activeItemAnimations.has(key)
}

/** Track actively advancing item/scripted clip drivers separately from registered idle clips. */
export function setItemAnimationActive(key: string, active: boolean): void {
  if (active === activeItemAnimations.has(key)) return
  if (active) activeItemAnimations.add(key)
  else activeItemAnimations.delete(key)
  playbackRevision += 1
  for (const listener of playbackListeners) listener(key)
}

export function activeItemAnimationCount(): number {
  return activeItemAnimations.size
}

export function itemAnimationRevision(): number {
  return playbackRevision
}

export function clearActiveItemAnimations(): void {
  for (const key of activeItemAnimations) setItemAnimationActive(key, false)
}
