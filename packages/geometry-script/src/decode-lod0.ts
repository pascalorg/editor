import { MeshoptSimplifier } from 'meshoptimizer/simplifier'
import * as THREE from 'three'
import { assetMeshes, remapVertices } from './auto-uv'

/** A frozen LOD0 as the tier builders read a fresh build: one mesh per connected solid. */
export async function decodeLod0(glb: ArrayBuffer) {
  const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
    import('three/addons/loaders/GLTFLoader.js'),
    import('meshoptimizer/decoder'),
  ])
  const { scene, animations } = await new GLTFLoader()
    .setMeshoptDecoder(MeshoptDecoder)
    .parseAsync(glb, '')
  scene.animations = animations
  // The loader strips `:` from names; the conventions (`cut:wall`, `part:<id>`) are read by them.
  scene.traverse((object) => {
    if (typeof object.userData.name === 'string') object.name = object.userData.name
  })
  await MeshoptSimplifier.ready
  for (const mesh of assetMeshes(scene)) splitSolids(mesh)
  scene.updateMatrixWorld(true)
  return scene
}

/**
 * The exporter's batching joined every solid of a material in one mesh; the far boxes are fitted and
 * the openings are checked solid by solid. Coincident positions join a solid's hard edges and seams.
 */
function splitSolids(mesh: THREE.Mesh) {
  const { geometry, parent } = mesh
  const single = !(mesh as THREE.InstancedMesh).isInstancedMesh && !Array.isArray(mesh.material)
  if (!parent || !single || !geometry.index || mesh.children.length) return
  const position = geometry.getAttribute('position')
  const points = new Float32Array(position.count * 3)
  for (let i = 0; i < position.count; i++)
    points.set([position.getX(i), position.getY(i), position.getZ(i)], i * 3)
  const join = MeshoptSimplifier.generatePositionRemap(points, 3)
  const root = (i: number) => {
    while (join[i] !== i) {
      join[i] = join[join[i]!]!
      i = join[i]!
    }
    return i
  }
  const corners = geometry.index.array
  for (let i = 0; i < corners.length; i += 3) {
    const a = root(corners[i]!)
    join[root(corners[i + 1]!)] = a
    join[root(corners[i + 2]!)] = a
  }
  const solids = new Map<number, { local: Map<number, number>; indices: number[] }>()
  for (const corner of corners) {
    const id = root(corner)
    let solid = solids.get(id)
    if (!solid) {
      solid = { local: new Map(), indices: [] }
      solids.set(id, solid)
    }
    let vertex = solid.local.get(corner)
    if (vertex === undefined) {
      vertex = solid.local.size
      solid.local.set(corner, vertex)
    }
    solid.indices.push(vertex)
  }
  if (solids.size < 2) return
  parent.remove(mesh)
  const center = new THREE.Vector3()
  const offset = new THREE.Matrix4()
  // A few steps of float32 at the mesh's far end: what the baked coordinates could not hold.
  const reach = points.reduce((far, value) => Math.max(far, Math.abs(value)), 0)
  const grid = 2 ** (Math.ceil(Math.log2(reach)) - 21)
  for (const { local, indices } of solids.values()) {
    const piece = mesh.clone(false)
    piece.geometry = remapVertices(geometry, [...local.keys()], indices)
    // Around its own origin and off its rounding noise, as authored. That noise splits one scan line
    // of the opening checks into several (442k operations for a statue instead of 280k), and the
    // work they may do is bounded for the whole build: the last solids would go unreduced.
    piece.geometry.computeBoundingBox()
    piece.geometry.boundingBox!.getCenter(center)
    piece.geometry.translate(-center.x, -center.y, -center.z)
    const p = piece.geometry.getAttribute('position').array
    for (let i = 0; i < p.length; i++) p[i] = Math.round(p[i]! / grid) * grid
    piece.updateMatrix()
    piece.matrix.multiply(offset.makeTranslation(center))
    piece.matrix.decompose(piece.position, piece.quaternion, piece.scale)
    parent.add(piece)
  }
}
