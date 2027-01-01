import { type AnyNode, isGlazedRoofSegment, type RoofSegmentNode } from '@pascal-app/core'
import * as THREE from 'three'
import { ADDITION, Brush } from 'three-bvh-csg'
import { prepareBrushForCSG } from '../../lib/csg-utils'
import {
  buildCustomShedGeometry,
  buildDirectConicalSectorGeometry,
  buildIndependentRoofSegmentGeometry,
  createGeometryFromFaces,
  disposeRoofSegmentBrushSet,
  getRoofSegmentBrushes,
  roofCsgDummyMats,
  roofCsgEvaluator,
} from './roof-recipe'

/** The slot a finished covering's top takes. */
const COVERING_SLOT = 3

/**
 * The filled volume under a segment's covering, uncut, that an accessory's hung body is trimmed by.
 * Barrel bays, imported planes, bent and pieced sheds and cones are not roof modules: their finished
 * covering is closed downwards instead, facet by facet. The caller owns the brush's geometry, not
 * its shared materials.
 */
export function getRoofSegmentHostSolid(
  node: RoofSegmentNode,
  nodes?: Record<string, AnyNode>,
): Brush | null {
  const native =
    (isGlazedRoofSegment(node) ? null : buildIndependentRoofSegmentGeometry(node)) ??
    buildCustomShedGeometry(node, nodes) ??
    buildDirectConicalSectorGeometry(node, nodes)
  if (native) {
    try {
      const position = native.getAttribute('position')
      const index = native.getIndex()
      const topFaces: THREE.Vector3[][] = []
      const edges = new Map<string, [THREE.Vector3, THREE.Vector3]>()
      const key = (point: THREE.Vector3) =>
        [point.x, point.y, point.z].map((value) => Math.round(value * 1e5)).join(',')
      const normal = new THREE.Vector3()
      const delta = new THREE.Vector3()
      for (const group of native.groups) {
        if (group.materialIndex !== COVERING_SLOT) continue
        for (let offset = group.start; offset < group.start + group.count; offset += 3) {
          const face = [0, 1, 2].map((corner) =>
            new THREE.Vector3().fromBufferAttribute(
              position,
              index ? index.getX(offset + corner) : offset + corner,
            ),
          )
          normal.subVectors(face[1]!, face[0]!).cross(delta.subVectors(face[2]!, face[0]!))
          if (normal.y <= 1e-12) continue
          topFaces.push(face)
          for (let corner = 0; corner < 3; corner++) {
            const a = face[corner]!
            const b = face[(corner + 1) % 3]!
            const edgeKey = [key(a), key(b)].sort().join(':')
            if (edges.has(edgeKey)) edges.delete(edgeKey)
            else edges.set(edgeKey, [a, b])
          }
        }
      }
      if (!topFaces.length) return null
      const baseY = Math.min(-100, ...topFaces.flat().map((point) => point.y - 100))
      const bottom = (point: THREE.Vector3) => new THREE.Vector3(point.x, baseY, point.z)
      const faces = [
        ...topFaces,
        ...topFaces.map((face) => [...face].reverse().map(bottom)),
        ...Array.from(edges.values(), ([a, b]) => [a, bottom(a), bottom(b), b]),
      ]
      const solid = new Brush(createGeometryFromFaces(faces, 0), roofCsgDummyMats)
      try {
        prepareBrushForCSG(solid)
        return solid
      } catch (error) {
        solid.geometry.dispose()
        throw error
      }
    } finally {
      native.dispose()
    }
  }

  const brushes = getRoofSegmentBrushes(node)
  if (!brushes) return null
  let wallPlusDeck: Brush | undefined
  let solid: Brush | undefined
  try {
    wallPlusDeck = roofCsgEvaluator.evaluate(brushes.wallBrush, brushes.deckSlab, ADDITION) as Brush
    prepareBrushForCSG(wallPlusDeck)
    solid = roofCsgEvaluator.evaluate(wallPlusDeck, brushes.shinSlab, ADDITION) as Brush
    prepareBrushForCSG(solid)
    return solid
  } catch (error) {
    solid?.geometry.dispose()
    throw error
  } finally {
    wallPlusDeck?.geometry.dispose()
    disposeRoofSegmentBrushSet(brushes)
  }
}
