import type { AnyNode } from '@pascal-app/core'
import type { Mesh, Object3D } from 'three'
import { installedContribution } from '../../../lib/viewer-contribution'
import type { BakedGroundOpening } from './ground-openings'

/**
 * Writes on the objects of an export what a walk of the file cannot see in its meshes: where a node
 * is dug into the ground, and which of its meshes are only drawn. `kept` holds the copies that go
 * into the file, by the object of the live scene that `entries` names.
 */
export function stampWalkExtras(
  kept: ReadonlyMap<Object3D, Object3D>,
  entries: readonly (readonly [id: string, original: Object3D])[],
  nodes: Readonly<Record<string, AnyNode>>,
  openings: ReadonlyMap<string, BakedGroundOpening[]>,
): void {
  const roots = new Set(entries.map(([, original]) => kept.get(original)))
  for (const [id, original] of entries) {
    const root = kept.get(original)
    const node = nodes[id]
    if (!root || !node) continue
    const dug = openings.get(id)
    if (dug) root.userData.groundOpenings = dug
    const onlyDrawn = installedContribution(node)?.excludedColliderMeshes
    if (!onlyDrawn) continue
    const visit = (object: Object3D) => {
      if ((object as Mesh).isMesh && onlyDrawn(object.name)) object.userData.walkedThrough = true
      for (const child of object.children) if (!roots.has(child)) visit(child)
    }
    visit(root)
  }
}
