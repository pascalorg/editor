import { MeshoptSimplifier } from 'meshoptimizer/simplifier'
import * as THREE from 'three'
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js'
import { reducedPrimitive } from './primitive-geometry'
import { farBox, fittedBoxWithUvs, hasBentBoxNormals, isSolidAxisBox } from './visual-lod-box'
import { drawRangeWindow, proxyReuseReason } from './visual-lod-coverage'
import {
  enforceStitchedOpenings,
  type MidOpeningEntry,
  preservesMeshOpenings,
} from './visual-lod-openings'

export { drawRangeWindow }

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
        ['Sparse', 'LockBorder'],
      )
    }
    if (reduced.length > target && component.length > 144) {
      const box = new THREE.Box3()
      for (const i of component) box.expandByPoint(point.fromArray(positions, i * 3))
      const solid = isSolidAxisBox(component, positions, positionRemap, box)
        ? fittedBoxWithUvs(box, component, g)
        : null
      if (!solid) {
        for (const i of reduced) result.push(i)
        continue
      }
      fitted.push(solid.toNonIndexed())
    } else for (const i of reduced) result.push(i)
  }
  const next = g.clone()
  next.setIndex(result)
  if (!fitted.length) return mergeVertices(next.toNonIndexed())
  if (result.length) {
    const keep = next.toNonIndexed()
    // A fitted box has the authored UVs exactly when its source has them.
    for (const key of Object.keys(keep.attributes))
      if (!['position', 'normal', 'uv'].includes(key)) keep.deleteAttribute(key)
    fitted.push(keep)
  }
  return mergeVertices(mergeGeometries(fitted))
}

/**
 * `reuse` marks a far tier that must reuse LOD1 instead of encoding `root` (an empty group kept so
 * callers that only read `root`/`slots` stay valid).
 */
export type Candidate = {
  root: THREE.Object3D
  slots: string[]
  reuse?: true
  reason?: 'sparse' | 'transparent'
}

export async function makeVisualCandidates(
  meshes: THREE.Mesh[],
  bounds: THREE.Box3,
  fraction?: number,
): Promise<(Candidate | null)[]> {
  const mid = new THREE.Group()
  const midEntries: MidOpeningEntry[] = []
  const slots = new Set<string>()
  const pieces: { box: THREE.Box3; material: THREE.Material; mesh: THREE.Mesh }[] = []
  const boxOf = (geo: THREE.BufferGeometry) => {
    geo.computeBoundingBox()
    return geo.boundingBox!
  }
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
      let reduced = simplifiedCache.get(source)
      if (!reduced) {
        reduced = fraction
          ? decimatePrimitive(source, fraction)
          : (reducedPrimitive(source) ?? simplified(source))
        simplifiedCache.set(source, reduced)
      }
      const g = preservesMeshOpenings(mesh, new THREE.Mesh(reduced), source) ? reduced : source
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
      midEntries.push({ mesh, source, copy })
      slots.add(material.name.replace(/^slot_/, ''))
      if (instanced.isInstancedMesh && instanced.count > 1 && instanced.count <= 256) {
        const baseBox = boxOf(isRestrictedDrawRange ? g : source)
        const instMatrix = new THREE.Matrix4()
        for (let k = 0; k < instanced.count; k++) {
          instanced.getMatrixAt(k, instMatrix)
          const world = new THREE.Matrix4().multiplyMatrices(mesh.matrixWorld, instMatrix)
          const part = new THREE.Mesh(source)
          part.matrixWorld.copy(world)
          pieces.push({
            box: baseBox.clone().applyMatrix4(world),
            material: isolatedMaterial,
            mesh: part,
          })
        }
        continue
      }
      const box = instanced.isInstancedMesh
        ? boxOf(instanced as unknown as THREE.BufferGeometry)
        : boxOf(isRestrictedDrawRange ? g : source)
      const pieceMesh =
        source === mesh.geometry
          ? mesh
          : (() => {
              const part = instanced.isInstancedMesh ? instanced.clone(false) : new THREE.Mesh()
              part.geometry = source
              part.matrixWorld.copy(mesh.matrixWorld)
              return part
            })()
      pieces.push({
        box: box.clone().applyMatrix4(mesh.matrixWorld),
        material: isolatedMaterial,
        mesh: pieceMesh,
      })
    }
  }
  enforceStitchedOpenings(midEntries)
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
  const clusterMeshes = ordered.slice(0, 4).map((p) => [p.mesh])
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
    clusterMeshes[best]!.push(piece.mesh)
  }
  const reason =
    proxyReuseReason(meshes, size, boxes, clusterMeshes) ??
    (pieces.some((p) => hasBentBoxNormals(p.mesh, p.box)) ? 'sparse' : undefined)
  if (reason) {
    return [
      { root: mid, slots: [...slots] },
      { root: new THREE.Group(), slots: [], reuse: true, reason },
    ]
  }
  const primary = ordered[0]!.material as THREE.MeshStandardMaterial
  const material = new THREE.MeshStandardMaterial({ color: primary.color ?? 0xffffff })
  material.name = primary.name
  const proxy = mergeGeometries(boxes.map((box, i) => farBox(box, clusterMeshes[i]![0]!)))
  return [
    { root: mid, slots: [...slots] },
    { root: new THREE.Mesh(proxy, material), slots: [material.name.replace(/^slot_/, '')] },
  ]
}
