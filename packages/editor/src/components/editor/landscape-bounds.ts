import { type AnyNode, sceneRegistry, terrainFieldOf } from '@pascal-app/core'
import { expandByMesh, worldBounds } from '@pascal-app/viewer'
import { Box3, type Mesh, type Object3D } from 'three'

const LANDSCAPE_TYPES = new Set(['tree', 'rock', 'lawn', 'hedge', 'fence', 'planting'])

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

/**
 * What a project shows before its house is drawn: the sculpted ground and what grows on it. Empty
 * for a flat, bare lot.
 */
export function landscapeBounds(nodes: readonly AnyNode[]): Box3 {
  const bounds = new Box3()
  const site = nodes.find((node) => node.type === 'site')
  const landscape = nodes.filter((node) => LANDSCAPE_TYPES.has(node.type))
  if (!(landscape.length > 0 || (site && terrainFieldOf(site)))) return bounds

  const ground = site && sceneRegistry.nodes.get(site.id)
  if (ground) expandBySiteGround(bounds, ground)
  for (const node of landscape) {
    const object = sceneRegistry.nodes.get(node.id)
    if (object) bounds.union(worldBounds(object, undefined, true))
  }
  return bounds
}
