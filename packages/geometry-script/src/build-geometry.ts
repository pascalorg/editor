import * as THREE from 'three'
import * as BufferGeometryUtils from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { compactDrawRange } from './visual-lods'

/** The geometry steps a build and each tier its `buildLod` returns both go through. */

export const isCutter = (name: string) => /^(cutout|cut:(wall|ceiling|slab))$/.test(name)
export const isHelper = (object: THREE.Object3D) =>
  isCutter(object.name) || object.name === 'collider'

/**
 * Every InstancedMesh as a group of plain meshes, one per drawn instance, for the steps that read
 * each copy's own geometry and matrixWorld: the cut to a host's floor or face (which clips each copy
 * on its own), and the plan and surface readings, which run on an expanded copy of the build so the
 * exported build keeps its instancing. The group takes its place with its uuid, name, transform, userData and children, so part names and
 * clip targets hold; `instanceColor` becomes a vertex colour, on a vertex-coloured copy of the
 * material (times the geometry's own vertex colours when the material already drew them).
 */
export function expandInstances(root: THREE.Object3D) {
  const instanced: THREE.InstancedMesh[] = []
  root.traverse((object) => {
    if ((object as THREE.InstancedMesh).isInstancedMesh)
      instanced.push(object as THREE.InstancedMesh)
  })
  const matrix = new THREE.Matrix4()
  const color = new THREE.Color()
  for (const source of instanced) {
    const group = THREE.Object3D.prototype.copy.call(
      new THREE.Group(),
      source,
      false,
    ) as THREE.Group
    group.uuid = source.uuid
    for (const child of [...source.children]) group.add(child)
    const authored = Array.isArray(source.material) ? source.material : [source.material]
    const tint = source.instanceColor
    const own = authored.some((m) => m.vertexColors) ? source.geometry.getAttribute('color') : null
    const materials = tint
      ? authored.map((m) => Object.assign(m.clone(), { vertexColors: true }))
      : authored
    const material = materials.length === 1 ? materials[0]! : materials
    for (let i = 0; i < source.count; i++) {
      let geometry = source.geometry
      if (tint) {
        source.getColorAt(i, color)
        geometry = source.geometry.clone()
        const count = geometry.getAttribute('position').count
        const size = own?.itemSize ?? 3
        const values = new Float32Array(count * size)
        for (let v = 0; v < count; v++) {
          values[v * size] = color.r * (own ? own.getX(v) : 1)
          values[v * size + 1] = color.g * (own ? own.getY(v) : 1)
          values[v * size + 2] = color.b * (own ? own.getZ(v) : 1)
          if (own && size === 4) values[v * 4 + 3] = own.getW(v)
        }
        geometry.setAttribute('color', new THREE.BufferAttribute(values, size))
      }
      const mesh = new THREE.Mesh(geometry, material)
      // A helper stays one: each copy of an instanced cutout or collider is one too.
      if (isHelper(source)) mesh.name = source.name
      source.getMatrixAt(i, matrix)
      matrix.decompose(mesh.position, mesh.quaternion, mesh.scale)
      group.add(mesh)
    }
    source.parent?.add(group).remove(source)
  }
}

/** The meshes that draw: helpers (cutout, collider), and anything under one, do not. */
export function visibleMeshes(root: THREE.Object3D, skipHidden = false): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || isHelper(mesh)) return
    for (let p: THREE.Object3D | null = mesh; p; p = p.parent)
      if (isHelper(p) || (skipHidden && !p.visible)) return
    meshes.push(mesh)
  })
  return meshes
}

/** Compact restricted geometry drawRanges into owned buffers before bounds, cuts, and GLB export. */
export function applyDrawRanges(root: THREE.Object3D): void {
  for (const mesh of visibleMeshes(root)) {
    const compacted = compactDrawRange(mesh.geometry)
    if (compacted) {
      mesh.geometry = compacted
    }
  }
}

/** The build with every InstancedMesh expanded, for readings that need each copy; shares geometry. */
export function expandedCopy(root: THREE.Object3D): THREE.Object3D {
  let instanced = false
  root.traverse((object) => {
    instanced ||= (object as THREE.InstancedMesh).isInstancedMesh === true
  })
  if (!instanced) return root
  const copy = root.clone()
  expandInstances(copy)
  copy.updateWorldMatrix(true, true)
  return copy
}

function flipWinding(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = source.index ? source.toNonIndexed() : source.clone()
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    const { itemSize, array } = attribute as THREE.BufferAttribute
    for (let vertex = 0; vertex + 2 < attribute.count; vertex += 3) {
      for (let k = 0; k < itemSize; k++) {
        const b = (vertex + 1) * itemSize + k
        const c = (vertex + 2) * itemSize + k
        const swapped = array[b]!
        array[b] = array[c]!
        array[c] = swapped
      }
    }
    if (name === 'normal') for (let i = 0; i < array.length; i++) array[i] = -array[i]!
  }
  return geometry
}

export function disposeUnusedGeometries(root: THREE.Object3D, replaced: Set<THREE.BufferGeometry>) {
  if (!replaced.size) return
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.isMesh) replaced.delete(mesh.geometry)
  })
  for (const geometry of replaced) geometry.dispose()
}

/**
 * The viewer draws every material front side only (its WebGPU MRT workaround),
 * so a double-sided plane shows nothing from behind. The back face is baked into
 * the geometry instead: the triangles again, wound the other way with their
 * normals negated; a back-side material keeps only that copy. Runs before the
 * triangle count and the merge, so both see what is exported. Materials turn
 * front-side only once every mesh is baked: a material shared by several
 * meshes (a pair of curtains) must still read as double-sided on the last one.
 */
export function bakeBackFaces(root: THREE.Object3D) {
  const sided: THREE.Mesh<THREE.BufferGeometry, THREE.Material>[] = []
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (!mesh.isMesh || isHelper(mesh) || Array.isArray(mesh.material)) return
    if (mesh.material.side !== THREE.FrontSide)
      sided.push(mesh as THREE.Mesh<THREE.BufferGeometry, THREE.Material>)
  })
  const replaced = new Set<THREE.BufferGeometry>()
  for (const mesh of sided) {
    const prev = mesh.geometry
    const back = flipWinding(prev)
    if (mesh.material.side === THREE.BackSide) {
      mesh.geometry = back
      replaced.add(prev)
    } else {
      const front = prev.index ? prev.toNonIndexed() : prev
      try {
        const merged = BufferGeometryUtils.mergeGeometries([front, back])
        if (merged) {
          mesh.geometry = merged
          replaced.add(prev)
        }
      } finally {
        if (front !== prev) front.dispose()
        back.dispose()
      }
    }
  }
  disposeUnusedGeometries(root, replaced)
  for (const mesh of sided) mesh.material.side = THREE.FrontSide
}

/**
 * The bake and the merge leave every triangle with its own three vertices, three
 * times what a smooth surface needs: an 82k-triangle bed was a 6 MB GLB.
 * Vertices equal in every attribute are shared again, so hard edges (their
 * normals differ) stay split and the exported shape is the same.
 */
export function weldVertices(root: THREE.Object3D) {
  const replaced = new Set<THREE.BufferGeometry>()
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.isMesh && !isHelper(mesh) && !mesh.geometry.index) {
      const prev = mesh.geometry
      const welded = BufferGeometryUtils.mergeVertices(prev)
      if (welded !== prev) {
        mesh.geometry = welded
        replaced.add(prev)
      }
    }
  })
  disposeUnusedGeometries(root, replaced)
}
