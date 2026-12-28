import { BufferGeometry, Float32BufferAttribute } from 'three'

/**
 * Axis-aligned box description shared by every placement-cursor wireframe.
 * `dimensions` is the box extent on each axis; `center` is its centre in the
 * cursor group's local space (so an off-centre mesh bbox stays off-centre).
 */
type PreviewBounds = {
  dimensions: [number, number, number]
  center: [number, number, number]
}

export function createLineGeometry(points: number[]): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(points, 3))
  return geometry
}

/** Flatten a box's 12 edges into a `LineSegments` position array. */
export function getBoxEdgePoints(bounds: PreviewBounds): number[] {
  const [width, height, depth] = bounds.dimensions
  const [centerX, centerY, centerZ] = bounds.center
  const minX = centerX - width / 2
  const maxX = centerX + width / 2
  const minY = centerY - height / 2
  const maxY = centerY + height / 2
  const minZ = centerZ - depth / 2
  const maxZ = centerZ + depth / 2

  return [
    minX,
    minY,
    minZ,
    maxX,
    minY,
    minZ,
    maxX,
    minY,
    minZ,
    maxX,
    minY,
    maxZ,
    maxX,
    minY,
    maxZ,
    minX,
    minY,
    maxZ,
    minX,
    minY,
    maxZ,
    minX,
    minY,
    minZ,

    minX,
    maxY,
    minZ,
    maxX,
    maxY,
    minZ,
    maxX,
    maxY,
    minZ,
    maxX,
    maxY,
    maxZ,
    maxX,
    maxY,
    maxZ,
    minX,
    maxY,
    maxZ,
    minX,
    maxY,
    maxZ,
    minX,
    maxY,
    minZ,

    minX,
    minY,
    minZ,
    minX,
    maxY,
    minZ,
    maxX,
    minY,
    minZ,
    maxX,
    maxY,
    minZ,
    maxX,
    minY,
    maxZ,
    maxX,
    maxY,
    maxZ,
    minX,
    minY,
    maxZ,
    minX,
    maxY,
    maxZ,
  ]
}
