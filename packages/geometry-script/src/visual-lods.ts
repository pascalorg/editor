import type { ManifestLodsV1, TierCost, VisualTier } from '@pascal-app/core/schema'
import { MeshoptSimplifier } from 'meshoptimizer/simplifier'
import * as THREE from 'three'
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js'
import { reducedPrimitive } from './primitive-geometry'

type Primitive = {
  mode?: number
  targets?: unknown[]
  indices?: number
  attributes: { POSITION: number }
}
type GlbStats = {
  scene?: number
  scenes?: { nodes?: number[] }[]
  animations?: unknown[]
  skins?: unknown[]
  images?: { uri?: string }[]
  buffers?: { uri?: string }[]
  nodes: {
    children?: number[]
    skin?: number
    mesh?: number
    extensions?: { EXT_mesh_gpu_instancing?: { attributes: Record<string, number> } }
  }[]
  meshes: { primitives: Primitive[] }[]
  accessors: { count: number; bufferView?: number; type: string; componentType: number }[]
  bufferViews: { byteLength: number }[]
}
function readGlb(bytes: ArrayBuffer): GlbStats {
  const view = new DataView(bytes)
  if (
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== bytes.byteLength ||
    view.getUint32(16, true) !== 0x4e4f534a
  )
    throw new Error('Expected binary glTF 2.0')
  return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, view.getUint32(12, true))))
}

function costOf(bytes: ArrayBuffer, doc = readGlb(bytes)): TierCost {
  const counts = (doc.meshes ?? []).map((m) =>
    m.primitives.reduce(
      (sum, p) => sum + doc.accessors[p.indices ?? p.attributes.POSITION]!.count / 3,
      0,
    ),
  )
  let drawnTriangles = 0,
    drawGroups = 0
  const pending = [...(doc.scenes?.[doc.scene ?? 0]?.nodes ?? [])]
  const seen = new Set<number>()
  while (pending.length) {
    const id = pending.pop()!
    if (seen.has(id)) throw new Error('Repeated scene node')
    seen.add(id)
    const node = doc.nodes[id]!
    if (node.children) pending.push(...node.children)
    if (node.mesh === undefined) continue
    const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes
    const instances = attrs ? Object.values(attrs).map((id) => doc.accessors[id]!.count) : [1]
    if (!instances.length || instances.some((count) => count !== instances[0] || count <= 0))
      throw new Error('Invalid instance count')
    drawnTriangles += counts[node.mesh]! * instances[0]!
    drawGroups += doc.meshes[node.mesh]!.primitives.length
  }
  if (!Number.isSafeInteger(drawnTriangles) || drawnTriangles < 0)
    throw new Error('Invalid triangle count')
  const views = new Set(
    (doc.accessors ?? []).flatMap((a) => (a.bufferView === undefined ? [] : [a.bufferView])),
  )
  // Draco accessors have no uncompressed bufferView. Charge their decoded streams
  // to residency even though the storage limit applies to the compressed GLB.
  let geometryBytes = [...views].reduce((n, i) => n + doc.bufferViews[i]!.byteLength, 0)
  for (const accessor of doc.accessors ?? []) {
    if (accessor.bufferView !== undefined) continue
    const { type, componentType, count } = accessor
    const width = type === 'SCALAR' ? 1 : Number(type.at(-1))
    const bytes = componentType <= 5121 ? 1 : componentType <= 5123 ? 2 : 4
    geometryBytes += count * (type.startsWith('MAT') ? width * width : width) * bytes
  }
  return {
    storedTriangles: counts.reduce((a, b) => a + b, 0),
    drawnTriangles,
    drawGroups,
    storedBytes: bytes.byteLength,
    geometryBytes,
  }
}

// A simplification budget belongs to one connected surface. Coincident positions join
// UV and hard-normal seams without welding the authored attributes themselves.
function components(indices: Uint32Array, positionRemap: Uint32Array) {
  const parent = positionRemap.slice()
  function root(i: number): number {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!
      i = parent[i]!
    }
    return i
  }
  for (let i = 0; i < indices.length; i += 3) {
    const a = root(indices[i]!)
    parent[root(indices[i + 1]!)] = a
    parent[root(indices[i + 2]!)] = a
  }
  const groups = new Map<number, number[]>()
  for (let i = 0; i < indices.length; i += 3) {
    const id = root(indices[i]!)
    let group = groups.get(id)
    if (!group) {
      group = []
      groups.set(id, group)
    }
    group.push(indices[i]!, indices[i + 1]!, indices[i + 2]!)
  }
  return groups.values()
}

export function drawRangeWindow(source: THREE.BufferGeometry): {
  start: number
  end: number
  total: number
  restricted: boolean
} {
  const pos = source.getAttribute('position')
  const total = source.index ? source.index.count : (pos?.count ?? 0)
  const start = Math.max(0, Math.floor(source.drawRange.start))
  const rawEnd =
    source.drawRange.count === Infinity
      ? total
      : start + Math.max(0, Math.floor(source.drawRange.count))
  const end = Math.min(total, rawEnd)
  return { start, end, total, restricted: start > 0 || end < total }
}

function compactAttribute(
  attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  usedVerts: number[],
): THREE.BufferAttribute {
  if ('isInstancedBufferAttribute' in attr && attr.isInstancedBufferAttribute) {
    return (attr as THREE.BufferAttribute).clone()
  }
  const { itemSize, normalized } = attr
  const interleaved = 'isInterleavedBufferAttribute' in attr
  const stride = interleaved ? attr.data.stride : itemSize
  const offset = interleaved ? attr.offset : 0
  const src = attr.array as THREE.TypedArray & {
    constructor: new (len: number) => THREE.TypedArray
  }
  const out = new src.constructor(usedVerts.length * itemSize)
  for (let i = 0; i < usedVerts.length; i++) {
    const baseSrc = usedVerts[i]! * stride + offset
    const baseDst = i * itemSize
    for (let c = 0; c < itemSize; c++) {
      out[baseDst + c] = src[baseSrc + c]!
    }
  }
  const outAttr =
    'isFloat16BufferAttribute' in attr && attr.isFloat16BufferAttribute
      ? new THREE.Float16BufferAttribute(out as Uint16Array, itemSize, normalized)
      : new THREE.BufferAttribute(out, itemSize, normalized)
  outAttr.name = attr.name
  outAttr.usage = interleaved ? attr.data.usage : attr.usage
  if (!interleaved) outAttr.gpuType = attr.gpuType
  return outAttr
}

/**
 * Return a new standalone BufferGeometry containing only the active `[drawRange.start, +count)`
 * slice, preserving groups (clipped to the window), morphAttributes, and morphTargetsRelative.
 * Returns `null` when the geometry has no restricted drawRange; never mutates/disposes `source`.
 */
export function compactDrawRange(source: THREE.BufferGeometry): THREE.BufferGeometry | null {
  const pos = source.getAttribute('position')
  if (!pos) return null
  const { start, end, total, restricted } = drawRangeWindow(source)
  if (!restricted) return null

  const hasActiveTris = end - start >= 3
  const usedVerts: number[] = []
  let newIndices: number[] | null = null
  if (source.index) {
    newIndices = []
    if (hasActiveTris) {
      const remap = new Map<number, number>()
      const idxArray = source.index.array
      for (let k = start; k < end; k++) {
        const oldIdx = idxArray[k]!
        let nextIdx = remap.get(oldIdx)
        if (nextIdx === undefined) {
          nextIdx = usedVerts.length
          remap.set(oldIdx, nextIdx)
          usedVerts.push(oldIdx)
        }
        newIndices.push(nextIdx)
      }
    }
  } else if (hasActiveTris) {
    for (let k = start; k < end; k++) {
      usedVerts.push(k)
    }
  }

  const compacted = new THREE.BufferGeometry()
  compacted.name = source.name
  if (Object.keys(source.userData).length > 0) {
    compacted.userData = { ...source.userData }
  }
  for (const name of Object.keys(source.attributes)) {
    compacted.setAttribute(name, compactAttribute(source.getAttribute(name)!, usedVerts))
  }
  for (const name of Object.keys(source.morphAttributes) as Array<
    keyof typeof source.morphAttributes
  >) {
    const list = source.morphAttributes[name]
    if (list) {
      compacted.morphAttributes[name] = list.map((a) => compactAttribute(a, usedVerts))
    }
  }
  compacted.morphTargetsRelative = source.morphTargetsRelative
  if (newIndices !== null) {
    compacted.setIndex(
      usedVerts.length <= 65535
        ? new THREE.Uint16BufferAttribute(new Uint16Array(newIndices), 1)
        : new THREE.Uint32BufferAttribute(new Uint32Array(newIndices), 1),
    )
  }
  if (hasActiveTris) {
    for (const group of source.groups) {
      const gEndRaw = group.count === Infinity ? total : group.start + group.count
      const gStart = Math.max(start, group.start)
      const gEnd = Math.min(end, gEndRaw)
      if (gEnd > gStart) {
        compacted.addGroup(gStart - start, gEnd - gStart, group.materialIndex)
      }
    }
  }
  return compacted
}

function sliceToDrawRange(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const compacted = compactDrawRange(source)
  if (!compacted) {
    return source.index ? source.clone() : mergeVertices(source)
  }
  if (compacted.index || compacted.getAttribute('position').count === 0) {
    return compacted
  }
  const welded = mergeVertices(compacted)
  compacted.dispose()
  return welded
}

/**
 * Only collapse a connected component to a fitted axis-aligned box when its position-welded
 * shell is a closed genus-0 manifold (`chi === 2`) matching all six box faces with no slits.
 */
function isSolidAxisBox(
  component: number[],
  positions: Float32Array,
  positionRemap: Uint32Array,
  box: THREE.Box3,
): boolean {
  const size = box.getSize(new THREE.Vector3())
  if (size.x <= 1e-4 || size.y <= 1e-4 || size.z <= 1e-4) return false
  const seenTris = new Set<string>()
  const verts = new Set<number>()
  const edgeCounts = new Map<string, number>()
  const areaSum = [0, 0, 0]
  const va = new THREE.Vector3()
  const vb = new THREE.Vector3()
  const vc = new THREE.Vector3()
  for (let j = 0; j < component.length; j += 3) {
    const i0 = component[j]!,
      i1 = component[j + 1]!,
      i2 = component[j + 2]!
    const pa = positionRemap[i0]!,
      pb = positionRemap[i1]!,
      pc = positionRemap[i2]!
    if (pa === pb || pb === pc || pc === pa) continue
    let u0 = pa,
      u1 = pb,
      u2 = pc
    if (u0 > u1) [u0, u1] = [u1, u0]
    if (u1 > u2) [u1, u2] = [u2, u1]
    if (u0 > u1) [u0, u1] = [u1, u0]
    const triKey = `${u0},${u1},${u2}`
    if (seenTris.has(triKey)) continue
    seenTris.add(triKey)
    verts.add(u0)
    verts.add(u1)
    verts.add(u2)
    for (const edgeKey of [`${u0},${u1}`, `${u1},${u2}`, `${u0},${u2}`]) {
      edgeCounts.set(edgeKey, (edgeCounts.get(edgeKey) ?? 0) + 1)
    }
    va.fromArray(positions, i0 * 3)
    vb.fromArray(positions, i1 * 3).sub(va)
    vc.fromArray(positions, i2 * 3).sub(va)
    const cross = vb.cross(vc)
    areaSum[0]! += Math.abs(cross.x) * 0.5
    areaSum[1]! += Math.abs(cross.y) * 0.5
    areaSum[2]! += Math.abs(cross.z) * 0.5
  }
  if (seenTris.size < 12) return false
  for (const count of edgeCounts.values()) {
    if (count !== 2) return false
  }
  if (verts.size - edgeCounts.size + seenTris.size !== 2) return false
  const faceAreas = [size.y * size.z, size.x * size.z, size.x * size.y]
  if (areaSum.some((sum, axis) => sum < 1.95 * faceAreas[axis]! || sum > 2.05 * faceAreas[axis]!)) {
    return false
  }
  return coversBoxFaces(component, positions, box)
}

function fittedBox(box: THREE.Box3) {
  const size = box.getSize(new THREE.Vector3()),
    center = box.getCenter(new THREE.Vector3())
  return new THREE.BoxGeometry(size.x, size.y, size.z).translate(center.x, center.y, center.z)
}

/** Rasterize triangles onto an odd grid per axis to verify solid face coverage without gaps. */
function coversBoxFaces(component: number[], positions: Float32Array, box: THREE.Box3): boolean {
  const size = box.getSize(new THREE.Vector3())
  if (size.x <= 1e-4 || size.y <= 1e-4 || size.z <= 1e-4) return false
  const N = 17
  const boxMin = [box.min.x, box.min.y, box.min.z] as const
  const boxMax = [box.max.x, box.max.y, box.max.z] as const
  const boxSize = [size.x, size.y, size.z] as const
  for (let axis = 0; axis < 3; axis++) {
    const uAxis = (axis + 1) % 3
    const vAxis = (axis + 2) % 3
    const uMin = boxMin[uAxis]!,
      uSize = boxSize[uAxis]!
    const vMin = boxMin[vAxis]!,
      vSize = boxSize[vAxis]!
    const wMin = boxMin[axis]!,
      wMax = boxMax[axis]!
    const wTol = Math.max(1e-4, 0.25 * boxSize[axis]!)
    const covered = new Uint8Array(N * N)
    for (let j = 0; j < component.length; j += 3) {
      const i0 = component[j]! * 3,
        i1 = component[j + 1]! * 3,
        i2 = component[j + 2]! * 3
      const au = positions[i0 + uAxis]!,
        av = positions[i0 + vAxis]!,
        aw = positions[i0 + axis]!
      const bu = positions[i1 + uAxis]!,
        bv = positions[i1 + vAxis]!,
        bw = positions[i1 + axis]!
      const cu = positions[i2 + uAxis]!,
        cv = positions[i2 + vAxis]!,
        cw = positions[i2 + axis]!
      const area2 = (bu - au) * (cv - av) - (bv - av) * (cu - au)
      if (Math.abs(area2) <= 1e-12) continue
      const invArea2 = 1 / area2
      const minU = Math.max(0, Math.floor(((Math.min(au, bu, cu) - uMin) / uSize) * N - 1e-4))
      const maxU = Math.min(N - 1, Math.floor(((Math.max(au, bu, cu) - uMin) / uSize) * N + 1e-4))
      const minV = Math.max(0, Math.floor(((Math.min(av, bv, cv) - vMin) / vSize) * N - 1e-4))
      const maxV = Math.min(N - 1, Math.floor(((Math.max(av, bv, cv) - vMin) / vSize) * N + 1e-4))
      for (let iu = minU; iu <= maxU; iu++) {
        const u = uMin + ((iu + 0.5) / N) * uSize
        for (let iv = minV; iv <= maxV; iv++) {
          const v = vMin + ((iv + 0.5) / N) * vSize
          const l0 = ((bu - u) * (cv - v) - (bv - v) * (cu - u)) * invArea2
          const l1 = ((cu - u) * (av - v) - (cv - v) * (au - u)) * invArea2
          const l2 = 1 - l0 - l1
          if (l0 >= -1e-5 && l1 >= -1e-5 && l2 >= -1e-5) {
            const w = l0 * aw + l1 * bw + l2 * cw
            let mask = 0
            if (w <= wMin + wTol) mask |= 1
            if (w >= wMax - wTol) mask |= 2
            if (mask) covered[iu * N + iv]! |= mask
          }
        }
      }
    }
    for (let k = 0; k < covered.length; k++) if (covered[k] !== 3) return false
  }
  return true
}

// A GLB has lost its construction history. Weld only exact tuples within one
// primitive. Position-only equivalence is used solely to apportion the budget.
function decimatePrimitive(source: THREE.BufferGeometry, fraction: number) {
  const { start, end } = drawRangeWindow(source)
  const position = source.getAttribute('position')
  const streams = Object.entries(source.attributes)
  if (
    position?.itemSize !== 3 ||
    (end - start) % 3 ||
    streams.some(([, a]) => a.count !== position.count || a.itemSize > 4)
  )
    throw new Error('Unsupported primitive layout')
  const indices = new Uint32Array(end - start)
  const tuples = new Map<string, number>()
  const vertices: number[] = []
  const welded = new Map<number, number>()
  for (let i = start; i < end; i++) {
    const vertex = source.index?.getX(i) ?? i
    let id = welded.get(vertex)
    if (id === undefined) {
      let tuple = ''
      for (const [, stream] of streams) {
        const offset =
          'data' in stream ? vertex * stream.data.stride + stream.offset : vertex * stream.itemSize
        for (let c = 0; c < stream.itemSize; c++) {
          const value = stream.array[offset + c]
          if (!Number.isFinite(value)) throw new Error('Invalid vertex or index')
          tuple += `/${value}`
        }
      }
      id = tuples.get(tuple)
      if (id === undefined) {
        id = vertices.length
        tuples.set(tuple, id)
        vertices.push(vertex)
      }
      welded.set(vertex, id)
    }
    indices[i - start] = id
  }
  const positions = new Float32Array(vertices.length * 3)
  const metrics = streams.filter(([name]) => /^(normal|uv[0-9]*|color)$/.test(name))
  const weights = metrics.flatMap(([name, a]) =>
    Array<number>(a.itemSize).fill(name === 'normal' ? 0.09 : name === 'color' ? 0.05 : 0.012),
  )
  const attrs = new Float32Array(vertices.length * weights.length)
  let cursor = 0
  for (const [id, vertex] of vertices.entries()) {
    positions[id * 3] = position.getX(vertex)
    positions[id * 3 + 1] = position.getY(vertex)
    positions[id * 3 + 2] = position.getZ(vertex)
    for (const [, stream] of metrics)
      for (let i = 0; i < stream.itemSize; i++) attrs[cursor++] = stream.getComponent(vertex, i)
  }
  const remap = MeshoptSimplifier.generatePositionRemap(positions, 3)
  const reduced: number[] = []
  for (const component of components(indices, remap)) {
    const target = 3 * Math.max(12, Math.round((component.length * fraction) / 3))
    // Keep splits at hard normals and UV seams (no Permissive), and lock open boundaries.
    const kept =
      component.length <= target
        ? component
        : MeshoptSimplifier.simplifyWithAttributes(
            Uint32Array.from(component),
            positions,
            3,
            attrs,
            weights.length,
            weights,
            null,
            target,
            0.15,
            ['Sparse', 'LockBorder', 'PreserveFolds'],
          )[0]
    for (const index of kept.length ? kept : component) reduced.push(index)
  }
  const output = Uint32Array.from(reduced)
  const [compact, count] = MeshoptSimplifier.compactMesh(output)
  const used = new Array<number>(count)
  for (const [id, index] of compact.entries()) if (index < count) used[index] = vertices[id]!
  const result = new THREE.BufferGeometry()
  for (const [name, attr] of streams) result.setAttribute(name, compactAttribute(attr, used))
  result.setIndex(new THREE.BufferAttribute(count < 65536 ? Uint16Array.from(output) : output, 1))
  return result
}

function simplified(source: THREE.BufferGeometry) {
  const g = sliceToDrawRange(source)
  if (!g.hasAttribute('normal')) g.computeVertexNormals()
  const pos = g.getAttribute('position'),
    norm = g.getAttribute('normal'),
    uv = g.getAttribute('uv')
  if (!MeshoptSimplifier.supported || !g.index || !norm || g.index.count < 90) return g.clone()
  const positions = new Float32Array(pos.count * 3),
    attrs = new Float32Array(pos.count * 5)
  for (let i = 0; i < pos.count; i++) {
    positions.set([pos.getX(i), pos.getY(i), pos.getZ(i)], i * 3)
    attrs.set([norm.getX(i), norm.getY(i), norm.getZ(i), uv?.getX(i) ?? 0, uv?.getY(i) ?? 0], i * 5)
  }
  const indices = Uint32Array.from(g.index.array)
  const positionRemap = MeshoptSimplifier.generatePositionRemap(positions, 3)
  const result: number[] = []
  const fitted: THREE.BufferGeometry[] = []
  const point = new THREE.Vector3()
  for (const component of components(indices, positionRemap)) {
    const sourceIndices = Uint32Array.from(component)
    const target = 3 * Math.max(4, Math.floor(component.length / 12))
    let reduced: Uint32Array = sourceIndices
    for (const error of [0.005, 0.02]) {
      if (reduced.length <= target) break
      ;[reduced] = MeshoptSimplifier.simplifyWithAttributes(
        sourceIndices,
        positions,
        3,
        attrs,
        5,
        [0.1, 0.1, 0.1, 0.01, 0.01],
        null,
        target,
        error,
        ['Sparse'],
      )
    }
    if (reduced.length > target && component.length > 144) {
      const box = new THREE.Box3()
      for (const i of component) box.expandByPoint(point.fromArray(positions, i * 3))
      if (!isSolidAxisBox(component, positions, positionRemap, box)) {
        for (const i of reduced) result.push(i)
        continue
      }
      fitted.push(fittedBox(box).toNonIndexed())
    } else for (const i of reduced) result.push(i)
  }
  const next = g.clone()
  next.setIndex(result)
  if (!fitted.length) return mergeVertices(next.toNonIndexed())
  if (result.length) {
    const keep = next.toNonIndexed()
    for (const key of Object.keys(keep.attributes))
      if (!['position', 'normal', 'uv'].includes(key)) keep.deleteAttribute(key)
    if (!keep.hasAttribute('uv'))
      keep.setAttribute(
        'uv',
        new THREE.BufferAttribute(new Float32Array(2 * keep.getAttribute('position').count), 2),
      )
    fitted.push(keep)
  }
  return mergeVertices(mergeGeometries(fitted))
}

/**
 * `reuse` marks a far tier that must reuse LOD1 instead of encoding `root` (an empty group kept so
 * callers that only read `root`/`slots` stay valid).
 */
type Candidate = {
  root: THREE.Object3D
  slots: string[]
  reuse?: true
  reason?: 'sparse' | 'transparent'
}

const _a = new THREE.Vector3()
const _b = new THREE.Vector3()
const _c = new THREE.Vector3()
const _instance = new THREE.Matrix4()
const _world = new THREE.Matrix4()

function drawnTriangleCount(mesh: THREE.Mesh): number {
  const { start, end } = drawRangeWindow(mesh.geometry)
  const instanced = mesh as THREE.InstancedMesh
  return Math.floor((end - start) / 3) * (instanced.isInstancedMesh ? instanced.count : 1)
}

/** World-space drawn surface area, stopping once it reaches `limit`. */
function drawnSurfaceArea(meshes: THREE.Mesh[], limit: number): number {
  let area = 0
  for (const mesh of meshes) {
    const geometry = mesh.geometry
    const position = geometry.getAttribute('position')
    if (!position) continue
    const index = geometry.index
    const { start, end } = drawRangeWindow(geometry)
    const instanced = mesh as THREE.InstancedMesh
    const instances = instanced.isInstancedMesh ? instanced.count : 1
    for (let k = 0; k < instances; k++) {
      if (instanced.isInstancedMesh) {
        instanced.getMatrixAt(k, _instance)
        _world.multiplyMatrices(mesh.matrixWorld, _instance)
      } else _world.copy(mesh.matrixWorld)
      for (let i = start; i + 2 < end; i += 3) {
        const i0 = index ? index.getX(i) : i
        const i1 = index ? index.getX(i + 1) : i + 1
        const i2 = index ? index.getX(i + 2) : i + 2
        _a.fromBufferAttribute(position, i0).applyMatrix4(_world)
        _b.fromBufferAttribute(position, i1).applyMatrix4(_world)
        _c.fromBufferAttribute(position, i2).applyMatrix4(_world)
        area += 0.5 * _b.sub(_a).cross(_c.sub(_a)).length()
      }
      if (area >= limit) return area
    }
  }
  return area
}

export async function makeVisualCandidates(
  meshes: THREE.Mesh[],
  bounds: THREE.Box3,
  fraction?: number,
): Promise<(Candidate | null)[]> {
  const mid = new THREE.Group()
  const slots = new Set<string>()
  const pieces: { box: THREE.Box3; material: THREE.Material }[] = []
  await MeshoptSimplifier.ready
  const simplifiedCache = new Map<THREE.BufferGeometry, THREE.BufferGeometry>()
  const materialCopies = new Map<THREE.Material, THREE.Material>()
  const copyMaterial = (mat: THREE.Material) => {
    let copied = materialCopies.get(mat)
    if (!copied) {
      copied = mat.clone()
      materialCopies.set(mat, copied)
    }
    return copied
  }
  for (const mesh of meshes) {
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    const {
      start: drawStart,
      end: drawEnd,
      restricted: isRestrictedDrawRange,
    } = drawRangeWindow(mesh.geometry)
    if (drawEnd - drawStart < 3) continue
    const groups = Array.isArray(mesh.material)
      ? mesh.geometry.groups
      : [{ start: 0, count: Infinity, materialIndex: 0 }]
    for (const group of groups) {
      const material = materials[group.materialIndex ?? 0]
      if (!material || !group.count) continue
      let source = mesh.geometry
      if (Array.isArray(mesh.material)) {
        const groupEnd =
          group.count === Infinity
            ? drawEnd
            : Math.min(drawEnd, Math.max(0, group.start) + Math.max(0, group.count))
        const lo = Math.max(drawStart, Math.max(0, group.start))
        if (groupEnd - lo < 3) continue
        const section = source.clone()
        section.clearGroups()
        section.setDrawRange(lo, groupEnd - lo)
        source = compactDrawRange(section) ?? section
        if (!fraction) source = mergeVertices(source.index ? source.toNonIndexed() : source)
      }
      let g = simplifiedCache.get(source)
      if (!g) {
        g = fraction
          ? decimatePrimitive(source, fraction)
          : (reducedPrimitive(source) ?? simplified(source))
        simplifiedCache.set(source, g)
      }
      const instanced = mesh as THREE.InstancedMesh
      const copy = instanced.isInstancedMesh ? instanced.clone(false) : new THREE.Mesh()
      const isolatedMaterial = copyMaterial(material)
      if (fraction) copy.name = mesh.name
      copy.geometry = g
      copy.material = isolatedMaterial
      copy.matrixAutoUpdate = false
      copy.matrix.copy(mesh.matrixWorld)
      copy.matrixWorldNeedsUpdate = true
      mid.add(copy)
      slots.add(material.name.replace(/^slot_/, ''))
      let box: THREE.Box3
      if (instanced.isInstancedMesh) {
        instanced.computeBoundingBox()
        box = instanced.boundingBox!
      } else if (isRestrictedDrawRange) {
        g.computeBoundingBox()
        box = g.boundingBox!
      } else {
        source.computeBoundingBox()
        box = source.boundingBox!
      }
      pieces.push({ box: box.clone().applyMatrix4(mesh.matrixWorld), material: isolatedMaterial })
    }
  }
  const size = bounds.getSize(new THREE.Vector3())
  if (!pieces.length) return []
  if (Math.max(size.x, size.y, size.z) < 0.25) return [{ root: mid, slots: [...slots] }, null]
  // Merge nearby boxes by least added empty volume, keeping separate furniture openings.
  const volume = (box: THREE.Box3) => {
    const v = box.getSize(new THREE.Vector3())
    return v.x * v.y * v.z
  }
  const ordered = pieces.sort((a, b) => volume(b.box) - volume(a.box))
  const boxes = ordered.slice(0, 4).map((p) => p.box.clone())
  for (const piece of ordered.slice(4)) {
    let best = 0,
      delta = Infinity
    boxes.forEach((box, i) => {
      const change = volume(box.clone().union(piece.box)) - volume(box)
      if (change < delta) {
        best = i
        delta = change
      }
    })
    boxes[best]!.union(piece.box)
  }
  // Large open, sparse, or transparent structures (lattice trusses, curved glass shells, airfoils)
  // would turn their box union into an opaque solid block; such far tiers reuse LOD1 instead.
  const hasTransparent = meshes.some((mesh) => {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    return mats.some((m) =>
      Boolean(
        m &&
          (m.transparent ||
            m.opacity < 1 ||
            m.alphaTest > 0 ||
            (m as THREE.MeshPhysicalMaterial).transmission > 0),
      ),
    )
  })
  if (hasTransparent || Math.max(size.x, size.y, size.z) >= 4) {
    const totalTris = meshes.reduce((n, mesh) => n + drawnTriangleCount(mesh), 0)
    const proxyArea = boxes.reduce((n, box) => {
      const s = box.getSize(new THREE.Vector3())
      return n + 2 * (s.x * s.y + s.y * s.z + s.z * s.x)
    }, 0)
    if (
      hasTransparent ||
      totalTris <= 600 ||
      drawnSurfaceArea(meshes, proxyArea / 2.5) * 2.5 < proxyArea
    ) {
      return [
        { root: mid, slots: [...slots] },
        {
          root: new THREE.Group(),
          slots: [],
          reuse: true,
          reason: hasTransparent ? 'transparent' : 'sparse',
        },
      ]
    }
  }
  const primary = ordered[0]!.material as THREE.MeshStandardMaterial
  const material = new THREE.MeshStandardMaterial({ color: primary.color ?? 0xffffff })
  material.name = primary.name
  const proxy = mergeGeometries(boxes.map(fittedBox))
  return [
    { root: mid, slots: [...slots] },
    { root: new THREE.Mesh(proxy, material), slots: [material.name.replace(/^slot_/, '')] },
  ]
}

type Rejection = {
  level: 'base' | 'mid' | 'far'
  reason:
    | 'ineligible'
    | 'empty'
    | 'unsupported'
    | 'export'
    | 'triangle'
    | 'group'
    | 'byte'
    | 'transparent'
    | 'sparse'
    | 'bounds'
  cost?: TierCost
  target?: number
}
type Encode = (root: THREE.Object3D) => Promise<ArrayBuffer>
type Hash = (bytes: ArrayBuffer) => Promise<string>
type StaticScene = { meshes: THREE.Mesh[]; bounds: THREE.Box3 }

async function decodeStatic(
  base: ArrayBuffer,
  doc: GlbStats,
): Promise<StaticScene | Rejection['reason']> {
  if (
    doc.animations?.length ||
    doc.skins?.length ||
    doc.nodes?.some((n) => n.skin !== undefined) ||
    doc.meshes?.some((mesh) => mesh.primitives.some((p) => p.targets?.length))
  )
    return 'ineligible'
  if (
    !MeshoptSimplifier.supported ||
    doc.meshes?.some((mesh) => mesh.primitives.some((p) => (p.mode ?? 4) !== 4)) ||
    [...(doc.images ?? []), ...(doc.buffers ?? [])].some(
      (entry) => entry.uri && !entry.uri.startsWith('data:'),
    )
  )
    return 'unsupported'
  if (!doc.meshes?.length || !doc.nodes?.length) return 'empty'
  const { MeshoptDecoder } = await import('meshoptimizer/decoder')
  const reader = new (await import('three/addons/loaders/GLTFLoader.js')).GLTFLoader()
  if (!reader.meshoptDecoder) reader.setMeshoptDecoder(MeshoptDecoder)
  const { scene, animations } = await reader.parseAsync(base, '')
  const meshes: THREE.Mesh[] = []
  let gated = animations.length > 0
  scene.updateMatrixWorld(true)
  scene.traverseVisible((object) => {
    const mesh = object as THREE.Mesh
    if (
      (object as THREE.Light).isLight ||
      (mesh as THREE.SkinnedMesh).isSkinnedMesh ||
      /^(cutout|cut:wall|cut:slab|cut:ceiling|collider)$/.test(object.userData.name ?? object.name)
    )
      gated = true
    if (mesh.isMesh) meshes.push(mesh)
  })
  if (gated) return 'ineligible'
  const bounds = new THREE.Box3().setFromObject(scene)
  if (!meshes.length || bounds.isEmpty()) return 'empty'
  if (![...bounds.min.toArray(), ...bounds.max.toArray()].every(Number.isFinite))
    return 'unsupported'
  return { meshes, bounds }
}

type MeshTier = Extract<VisualTier, { kind: 'mesh' }>
type StaticOptions = {
  /** Encode with the same storage codec as the immutable base. */
  encode: Encode
  hash: Hash
}

export async function encodeVisualLods(
  base: ArrayBuffer,
  candidates: (Candidate | null)[],
  encode: Encode,
  hash: Hash,
  automatic = candidates,
) {
  return encodeTiers(base, costOf(base), candidates, automatic, { encode, hash })
}

async function encodeTiers(
  base: ArrayBuffer,
  lod0: TierCost,
  candidates: (Candidate | null)[],
  automatic: (Candidate | null)[],
  options: StaticOptions,
) {
  const sidecars: Record<string, ArrayBuffer> = {}
  const rejections: Rejection[] = []
  let scene: StaticScene | undefined
  const attempt = async (option: Candidate, level: 'mid' | 'far', target?: number) => {
    let data: ArrayBuffer
    let cost: TierCost
    try {
      data = await options.encode(option.root)
      cost = costOf(data)
    } catch {
      rejections.push({ level, reason: 'export', target })
      return
    }
    const mid = level === 'mid'
    const proxy = level === 'far'
    const triangles = mid ? 0.35 * lod0.drawnTriangles : Math.min(48, lod0.drawnTriangles)
    const bytes = mid ? Math.min(524288, 0.5 * lod0.storedBytes) : Math.min(16384, lod0.storedBytes)
    const reasons: Rejection['reason'][] = []
    if (!cost.drawnTriangles) reasons.push('empty')
    if (cost.drawGroups > lod0.drawGroups || (proxy && cost.drawGroups !== 1)) reasons.push('group')
    if (cost.drawnTriangles > triangles) reasons.push('triangle')
    if (cost.storedBytes > bytes) reasons.push('byte')
    if (reasons.length) {
      for (const reason of reasons) rejections.push({ level, reason, target, cost })
      return
    }
    const artifact = (await options.hash(data)) || `pending-lod-${mid ? 1 : 2}`
    const tier: MeshTier = { kind: 'mesh', artifact, slotIds: option.slots, cost }
    sidecars[artifact] = data
    return tier
  }
  const select = async (index: 0 | 1, fallback?: Candidate | null): Promise<VisualTier> => {
    const level = index ? 'far' : 'mid'
    const reuse: VisualTier = { kind: 'reuse', level: index }
    if (!index && lod0.drawnTriangles <= 48) {
      rejections.push({ level, reason: 'ineligible' })
      return reuse
    }
    for (const option of new Set([candidates[index], automatic[index], fallback])) {
      if (option === undefined) continue
      if (option === null) return { kind: 'cull' }
      if (option.reuse) {
        if (option.reason) rejections.push({ level, reason: option.reason })
        return reuse
      }
      const tier = await attempt(option, level)
      if (tier) return tier
    }
    return reuse
  }
  let proxy: Candidate | null | undefined
  const decimate = async () => {
    const level = 'mid'
    try {
      // Only decode a compiled script after both its authored and construction-aware mids fail.
      if (!scene) {
        const decoded = await decodeStatic(base, readGlb(base))
        if (typeof decoded === 'string') {
          rejections.push({ level, reason: decoded })
          return
        }
        scene = decoded
      }
      for (const target of [0.27, 0.3]) {
        const [candidate, far] = await makeVisualCandidates(scene.meshes, scene.bounds, target)
        proxy = far
        if (!candidate) {
          rejections.push({ level, reason: 'empty', target })
          return
        }
        const box = new THREE.Box3().setFromObject(candidate.root)
        const tolerance = Math.max(0.001, scene.bounds.getSize(new THREE.Vector3()).length() * 0.04)
        if (
          box.min.distanceTo(scene.bounds.min) > tolerance ||
          box.max.distanceTo(scene.bounds.max) > tolerance
        ) {
          rejections.push({ level, reason: 'bounds', target })
          continue
        }
        const tier = await attempt(candidate, level, target)
        if (tier) return tier
      }
    } catch {
      rejections.push({ level, reason: 'unsupported' })
    }
  }
  let lod1 = await select(0)
  if (lod1.kind === 'reuse' && lod0.drawnTriangles > 48) lod1 = (await decimate()) ?? lod1
  const lod2 = await select(1, candidates.length ? undefined : proxy)
  const lods: ManifestLodsV1 = { version: 1, generatorVersion: 1, lod0, lod1, lod2 }
  return { sidecars, lods, rejections }
}
