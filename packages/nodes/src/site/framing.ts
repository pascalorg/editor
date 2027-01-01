import { type AnyNode, type SiteNode, terrainFieldOf } from '@pascal-app/core'
import { expandByMesh, type ViewerContribution } from '@pascal-app/viewer'
import type { Box3, Mesh, Object3D } from 'three'

/**
 * Grows `bounds` by the ground a site draws. The horizon and the water run on for hundreds of
 * metres past the lot, and the site marks them as no part of the model.
 */
export function expandBySiteGround(bounds: Box3, object: Object3D) {
  if (!object.visible || object.userData.pascalExport === 'strip') return
  object.updateWorldMatrix(false, false)
  if ((object as Mesh).geometry) expandByMesh(object as Mesh, bounds)
  for (const child of object.children) expandBySiteGround(bounds, child)
}

export const siteFraming: ViewerContribution['framing'] = {
  // A flat, bare lot has nothing to show of itself.
  stands: (node: AnyNode) => terrainFieldOf(node as SiteNode) !== null,
  expand: expandBySiteGround,
}
