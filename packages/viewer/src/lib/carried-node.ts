import type { Object3D } from 'three'

/**
 * A node that moves by itself, for as long as it does: the driven car. It has a live transform like
 * something that is dragged, because that is what makes the batches give up an object of its own.
 * But nobody edits it, and what a person's edit costs on every frame (its whole storey drawn
 * without the bake and the bundles, and every shadow again) would last for the whole drive.
 */
let carried: { id: string; object: Object3D } | null = null

export const carriedNode = () => carried

/** Its owner draws its shadows with `requestShadowUpdate`, and tells when it is put down again. */
export function carryNode(id: string, object: Object3D) {
  if (carried?.object === object) return
  putDownNode()
  carried = { id, object }
  // The bake draws a moving part as it is, wherever that is.
  object.userData.dynamicPart = true
}

export function putDownNode() {
  if (carried) delete carried.object.userData.dynamicPart
  carried = null
}
