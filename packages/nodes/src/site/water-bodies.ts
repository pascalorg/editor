import type { AnyNode } from '@pascal-app/core'
import type { Mesh, Object3D } from 'three'
import type { SiteNode } from './schema'

function isSea(object: Object3D, levelM: number | undefined): object is Mesh {
  if (object.name === 'site-water') return true
  // The coast's sheet has no name: it is the plane of water at the site's sea level.
  const { geometry, material } = object as Mesh
  return (
    geometry?.type === 'PlaneGeometry' &&
    object.position.y === levelM &&
    !Array.isArray(material) &&
    material?.userData?.noRooms === true
  )
}

/** Water sheets owned by a mounted site node (coastal water and site ponds). */
export function siteWaterBodies(node: AnyNode, object: Object3D) {
  const levelM = (node as SiteNode).water?.levelM
  const bodies: { mesh: Mesh; open: boolean }[] = []
  for (const child of object.children) {
    if (isSea(child, levelM)) bodies.push({ mesh: child, open: true })
  }
  return bodies
}
