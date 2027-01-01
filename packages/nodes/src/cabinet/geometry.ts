import { releasePlainGeometry } from '@pascal-app/viewer'
import { Group, Mesh } from 'three'
import { mergeStaticMeshes } from '../shared/node-batch/static-meshes'
import { renderPlainGeometry } from '../shared/render-plain-geometry'
import { buildPlainCabinetGeometry } from './plain-geometry'
export const buildCabinetGeometry = renderPlainGeometry(buildPlainCabinetGeometry)

const cabinetPartMetadata = new Set([
  'slotId',
  'nodeId',
  'partId',
  'materialSlot',
  'surfaceRole',
  'occluder',
])

/** Consolidate rigid parts within each parent so every pose and hit target stays addressable. */
export function buildCabinetRenderGeometry(...args: Parameters<typeof buildCabinetGeometry>) {
  const root = buildCabinetGeometry(...args)
  const parents: Group[] = []
  root.traverse((object) => {
    if (object instanceof Group) parents.push(object)
  })
  // Each hinge/slide keeps its own children. Control hit targets and flames have
  // extra metadata and must stay addressable for animation and interaction.
  for (const parent of parents) {
    const panels = parent.children.filter(
      (child): child is Mesh =>
        child instanceof Mesh &&
        typeof child.userData.slotId === 'string' &&
        Object.entries(child.userData).every(
          ([key, value]) => value === undefined || cabinetPartMetadata.has(key),
        ),
    )
    mergeStaticMeshes(parent, panels)
    for (const mesh of panels) if (!mesh.parent) releasePlainGeometry(mesh)
  }
  return root
}
