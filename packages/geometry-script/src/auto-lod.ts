import { MeshoptSimplifier } from 'meshoptimizer/simplifier'
import * as THREE from 'three'
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js'
import { assetMeshes, remapVertices } from './auto-uv'
import { encodeVisualLods } from './visual-lod-encode'
import { preservesMeshOpenings, preservesStitchedOpenings } from './visual-lod-openings'

export type LodPolicy = 'auto' | 'preserve_thin'

export const AUTO_LOD_TRIANGLE_THRESHOLD = 2_500
export const HEAVY_REPEAT_WITHOUT_LOD_THRESHOLD = 4

export function resolveLodPolicy(value: unknown = 'auto'): LodPolicy {
  if (value === 'auto' || value === 'preserve_thin') return value
  throw new Error("lodPolicy must be 'auto' or 'preserve_thin'")
}

type Candidate = NonNullable<Parameters<typeof encodeVisualLods>[1][number]>
type Visual = Awaited<ReturnType<typeof encodeVisualLods>>

// Relax the attribute metric progressively, keeping the six extremal vertices fixed.
// The last pass is position-only for meshes where many UV seams stall simplification.
const steps = [
  { ratio: 0.34, error: 0.022, weight: 0.035 },
  { ratio: 0.23, error: 0.04, weight: 0.015 },
  { ratio: 0.14, error: 0.065, weight: 0.006 },
  { ratio: 0.07, error: 0.09, weight: 0.002 },
  { ratio: 0.03, error: 0.12, weight: 0 },
]

function simplifier(mesh: THREE.Mesh, far: boolean) {
  let g = mesh.geometry
  // CSG splits a clipped box along every cap and wall. Simplify the connected
  // shell together, then restore flat normals and metric UVs on the new faces.
  if (far) {
    const shell = new THREE.BufferGeometry().setIndex(g.index)
    shell.setAttribute('position', g.getAttribute('position'))
    g = mergeVertices(shell, 1e-5)
  }
  const p = g.getAttribute('position'),
    n = g.getAttribute('normal'),
    uv = g.getAttribute('uv')
  const positions = new Float32Array(p.count * 3)
  const attrs = new Float32Array(p.count * 5)
  const extremes = new Uint32Array(6)
  for (let i = 0; i < p.count; i++) {
    for (let k = 0; k < 3; k++) {
      // Procedural loops often end a few ulps from their starting point. Match
      // split seams in the simplifier without moving the exported positions.
      const v = Math.round(p.getComponent(i, k) * 1e6) / 1e6
      positions[3 * i + k] = v
      attrs[5 * i + k] = n?.getComponent(i, k) ?? 0
      if (v < positions[extremes[k]! * 3 + k]!) extremes[k] = i
      if (v > positions[extremes[3 + k]! * 3 + k]!) extremes[3 + k] = i
    }
    attrs[5 * i + 3] = uv?.getX(i) ?? 0
    attrs[5 * i + 4] = uv?.getY(i) ?? 0
  }
  const lock = new Uint8Array(p.count)
  for (const i of extremes) lock[i] = 1
  const indices = g.index
    ? Uint32Array.from(g.index.array)
    : Uint32Array.from({ length: p.count }, (_, i) => i)
  const groups = Array.isArray(mesh.material)
    ? g.groups
    : [{ start: 0, count: indices.length, materialIndex: 0 }]
  return ({ ratio, error, weight }: (typeof steps)[number]) => {
    const reduced: number[] = []
    const ranges: THREE.GeometryGroup[] = []
    for (const group of groups) {
      const src = indices.subarray(group.start, group.start + group.count)
      if (!src.length) continue
      if (src.length % 3) return
      const triangles = src.length / 3
      const target =
        3 * (far ? Math.min(48, triangles) : Math.max(1, Math.floor(triangles * ratio)))
      const [out] = MeshoptSimplifier.simplifyWithAttributes(
        src,
        positions,
        3,
        attrs,
        5,
        [weight, weight, weight, weight / 4, weight / 4],
        lock,
        target,
        error,
        ['Permissive', 'Sparse', 'RegularizeLight', 'PreserveFolds'],
      )
      // Never drop a material group, even if a small component completely collapses.
      const kept = out.length ? out : src
      ranges.push({ start: reduced.length, count: kept.length, materialIndex: group.materialIndex })
      for (const i of kept) reduced.push(i)
    }
    const compact = Uint32Array.from(reduced)
    const [remap, count] = MeshoptSimplifier.compactMesh(compact)
    const vertices = new Array<number>(count)
    for (const [i, id] of remap.entries()) if (id < count) vertices[id] = i
    const result = remapVertices(g, vertices, Array.from(compact))
    if (far) {
      const flat = result.toNonIndexed()
      flat.computeVertexNormals()
      return flat
    }
    result.groups = ranges
    return result
  }
}

function* progressiveCandidates(meshes: THREE.Mesh[], bounds: THREE.Box3, far: boolean) {
  const tolerance = bounds.getSize(new THREE.Vector3()).length() * 0.04
  const simplify = meshes.map((mesh) => simplifier(mesh, far))
  const slots = new Set<string>()
  for (const mesh of meshes) {
    for (const mat of [mesh.material].flat()) slots.add(mat.name.replace(/^slot_/, ''))
  }
  for (const step of steps) {
    const root = new THREE.Group()
    const copies: THREE.Mesh[] = []
    let preserved = true
    for (const [i, mesh] of meshes.entries()) {
      const geometry = simplify[i]!(step)
      if (!geometry) return
      const copy = mesh.clone(false)
      copy.geometry = geometry
      copy.matrixAutoUpdate = false
      copy.matrix.copy(mesh.matrixWorld)
      if ((copy as THREE.InstancedMesh).isInstancedMesh)
        (copy as THREE.InstancedMesh).computeBoundingBox()
      if (!far && !preservesMeshOpenings(mesh, copy)) {
        preserved = false
        break
      }
      copies.push(copy)
      root.add(copy)
    }
    if (preserved && !far && !preservesStitchedOpenings(meshes, copies)) preserved = false
    if (!preserved) continue
    const box = new THREE.Box3().setFromObject(root)
    if (
      box.min.distanceTo(bounds.min) <= tolerance &&
      box.max.distanceTo(bounds.max) <= tolerance
    ) {
      yield { root, slots: [...slots] }
    }
  }
}

/** Answers true when `deadline` (a `performance.now()` time) passed with attempts left to make. */
export async function fillMissingLods(
  result: Visual,
  glb: ArrayBuffer,
  meshes: THREE.Mesh[],
  bounds: THREE.Box3,
  proxy: Candidate | null | undefined,
  encode: Parameters<typeof encodeVisualLods>[2],
  hash: Parameters<typeof encodeVisualLods>[3],
  deadline = Number.POSITIVE_INFINITY,
): Promise<boolean> {
  const { lods, sidecars } = result
  if (lods.lod0.drawnTriangles <= AUTO_LOD_TRIANGLE_THRESHOLD || !MeshoptSimplifier.supported)
    return false
  await MeshoptSimplifier.ready
  for (const level of ['lod1', 'lod2'] as const) {
    if (lods[level].kind !== 'reuse') continue
    const far = level === 'lod2'
    // Simplify only an existing opaque proxy. Keep sparse/transparent reuse and tiny-asset culls.
    if (far && (!proxy || proxy.reuse)) continue
    const source = far && proxy ? assetMeshes(proxy.root) : meshes
    if (!source.length) continue
    if (performance.now() > deadline) return true
    for (const candidate of progressiveCandidates(source, bounds, far)) {
      // The V1 encoder is the sole authority on actual GLB costs. Null terminates its
      // fallback chain so a rejected attempt never recursively launches another decimator.
      const attempt = await encodeVisualLods(
        glb,
        far ? [null, candidate] : [candidate, null],
        encode,
        hash,
        [null, null],
      )
      const tier = attempt.lods[level]
      if (tier.kind === 'mesh') {
        lods[level] = tier
        sidecars[tier.artifact] = attempt.sidecars[tier.artifact]!
        break
      }
      if (performance.now() > deadline) return true
    }
  }
  return false
}
