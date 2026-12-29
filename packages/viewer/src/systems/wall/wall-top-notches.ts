import type { Point2D, WallNode } from '@pascal-app/core'
import * as THREE from 'three'
import { type WallTopProfile, wallRunFootprint } from './wall-runs'

/**
 * What to cut from a wall that rises to the storey plane, in its own frame: over each stretch that
 * stays low, everything from the underside of the slab there up past the top.
 */
export function wallTopNotches(
  wall: WallNode,
  profile: WallTopProfile | null | undefined,
  thickness: number,
  slabElevation: number,
  worldToLocal: (point: Point2D) => { x: number; z: number },
): THREE.BufferGeometry[] {
  if (!profile) return []
  const reach = Math.max(thickness * 2, 0.2)
  return profile.covered.map(({ start, end, underside }) => {
    const outline = wallRunFootprint(wall, start, end, { left: reach, right: -reach }, reach)
      .map(worldToLocal)
      .map((point) => new THREE.Vector2(point.x, -point.z))
    const notch = new THREE.ExtrudeGeometry(new THREE.Shape(outline), {
      depth: profile.plane - underside + 0.01,
      bevelEnabled: false,
    })
    notch.rotateX(-Math.PI / 2)
    notch.translate(0, underside - slabElevation, 0)
    return notch
  })
}
