import { type MultiPolygon, type Ring, union } from '@pascal-app/core'
import { type Mesh, type Object3D, Vector3 } from 'three'

// GLBs can retain the cut plate mesh without exporting the floor-opening node.
// Recover through-holes from its projected triangles. A slab's top, underside
// and reveals may be separate primitives. Project the whole plate together.
const bakedFootprints = new WeakMap<Object3D, { key: string; footprint: MultiPolygon }>()

export function bakedFootprint(root: Object3D): MultiPolygon {
  const meshes: Mesh[] = []
  root.traverse((object) => {
    const mesh = object as Mesh
    if (mesh.isMesh && mesh.geometry?.attributes.position) meshes.push(mesh)
  })
  const key = meshes
    .map(({ geometry, matrixWorld }) => {
      const position = geometry.attributes.position!
      return [
        geometry.uuid,
        'data' in position ? position.data.version : position.version,
        geometry.index?.version,
        geometry.drawRange.start,
        geometry.drawRange.count,
        ...matrixWorld.elements,
      ].join(',')
    })
    .join('|')
  const cached = bakedFootprints.get(root)
  if (cached?.key === key) return cached.footprint
  const triangles: Ring[] = []
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3()
  for (const { geometry, matrixWorld } of meshes) {
    const position = geometry.attributes.position!,
      index = geometry.index
    const vertex = (i: number, out: Vector3) =>
      out.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrixWorld)
    const start = geometry.drawRange.start
    const end = Math.min(index?.count ?? position.count, start + geometry.drawRange.count)
    for (let i = start; i + 2 < end; i += 3) {
      vertex(i, a)
      vertex(i + 1, b)
      vertex(i + 2, c)
      // Vertical triangles cover no area in plan.
      if (Math.abs((b.z - a.z) * (c.x - a.x) - (b.x - a.x) * (c.z - a.z)) > 1e-8)
        triangles.push([
          [a.x, a.z],
          [b.x, b.z],
          [c.x, c.z],
        ])
    }
  }
  const footprint = union(triangles)
  bakedFootprints.set(root, { key, footprint })
  return footprint
}
