import { hideFromScene, showInScene } from '@pascal-app/viewer'
import type { Mesh, Object3D } from 'three'

/**
 * Sources that a batch drew and has handed back, listed on their scene until a batch takes them
 * again. The static render reads the list: a bake made while a source was held has left it out,
 * and nothing else tells it that the source draws itself now. The viewer cannot import this
 * package, so the key is repeated in its `static-render-released-batches.ts`. The list lives and
 * dies with its scene.
 */
const RELEASED_BATCH_SOURCES = '__releasedBatchSources'

/** A list this long is searched for unmounted sources, then again each time it has doubled. */
const MIN_SWEEP = 256

/** Trees, rocks and merged models hold their sources for the same reason, and show them themselves. */
const packed = new WeakSet<Object3D>()
const prunedLeaves = new WeakSet<Object3D>()
const listOf = new WeakMap<Object3D, Set<Object3D>>()
const sweepAt = new WeakMap<Set<Object3D>, number>()

/** Whether a batch switched `object` off, and not its owner. */
export const isPrunedLeaf = (object: Object3D): boolean => prunedLeaves.has(object)

export function pruneLeaf(mesh: Mesh): void {
  prunedLeaves.add(mesh)
  mesh.visible = false
}

/** Holds `mesh` off the scene layer: a batch draws it. */
export function packSource(mesh: Mesh): void {
  listOf.get(mesh)?.delete(mesh)
  listOf.delete(mesh)
  packed.add(mesh)
  hideFromScene(mesh, 'batched')
}

/** Undoes `packSource` and `pruneLeaf`. Lists `mesh` only if `packSource` held it. */
export function unpackSource(mesh: Mesh): void {
  if (prunedLeaves.delete(mesh)) mesh.visible = true
  showInScene(mesh, 'batched')
  if (packed.delete(mesh)) list(mesh)
}

function rootOf(object: Object3D): Object3D {
  let root = object
  while (root.parent) root = root.parent
  return root
}

function list(mesh: Mesh): void {
  const scene = rootOf(mesh)
  // An unmounted source draws nothing. Its level is baked again if it ever comes back.
  if (!('isScene' in scene)) return
  let released = scene.userData[RELEASED_BATCH_SOURCES] as Set<Object3D> | undefined
  if (!released) scene.userData[RELEASED_BATCH_SOURCES] = released = new Set()
  released.add(mesh)
  listOf.set(mesh, released)
  if (released.size < (sweepAt.get(released) ?? MIN_SWEEP)) return
  for (const source of released) if (rootOf(source) !== scene) released.delete(source)
  sweepAt.set(released, Math.max(MIN_SWEEP, released.size * 2))
}
