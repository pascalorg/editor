import { Box3, Mesh, type Object3D, Vector3 } from 'three'

export function measureTree(root: Object3D): { bounds: Box3; triangles: number; meshes: number } {
  root.updateMatrixWorld(true)
  const bounds = new Box3()
  const v = new Vector3()
  let triangles = 0
  let meshes = 0
  root.traverse((child) => {
    if (!(child instanceof Mesh) || !child.visible) return
    meshes++
    const pos = child.geometry.getAttribute('position')
    if (!pos) return
    const idx = child.geometry.getIndex()
    triangles += (idx ? idx.count : pos.count) / 3
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(child.matrixWorld)
      bounds.expandByPoint(v)
    }
  })
  return { bounds, triangles, meshes }
}
