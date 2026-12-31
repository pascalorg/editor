import * as THREE from 'three'
import { MAX_SCALE_GROUPS, scaleGroups, splitInstances } from './instance-scales'
import { GEOMETRY_SCRIPT_LIMITS } from './limits'

export type AutoUvReport = {
  meshesChecked: number
  synthesizedUv0: number
  healedDegenerateUv0: number
  synthesizedUv1: number
  synthesizedUv2: number
}

/**
 * A non-zero span on each axis alone does not rule out a line or collapsed islands. In a mesh
 * `derived` from a mapped one, a triangle without UV area is a leftover of the simplification.
 */
export function hasDegenerateUvs(
  geometry: THREE.BufferGeometry,
  channel = 'uv',
  derived = false,
): boolean {
  const pos = geometry.getAttribute('position')
  const uv = geometry.getAttribute(channel)
  if (!pos || !uv || uv.itemSize !== 2 || uv.count !== pos.count) return true
  for (let i = 0; i < uv.count; i++) {
    if (!Number.isFinite(uv.getX(i)) || !Number.isFinite(uv.getY(i))) return true
  }
  const { index, drawRange } = geometry
  const end = Math.min(index?.count ?? pos.count, drawRange.start + drawRange.count)
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  let mapped = false
  for (let i = drawRange.start; i + 2 < end; i += 3) {
    const ia = index?.getX(i) ?? i
    const ib = index?.getX(i + 1) ?? i + 1
    const ic = index?.getX(i + 2) ?? i + 2
    const u = uv.getX(ia),
      v = uv.getY(ia)
    const area = (uv.getX(ib) - u) * (uv.getY(ic) - v) - (uv.getY(ib) - v) * (uv.getX(ic) - u)
    if (area) {
      mapped = true
      continue
    }
    if (derived) continue
    a.fromBufferAttribute(pos, ia)
    b.fromBufferAttribute(pos, ib).sub(a)
    c.fromBufferAttribute(pos, ic).sub(a)
    // A sliver has rounding for an area, and shows nothing of its UVs.
    const reach = Math.max(b.lengthSq(), c.lengthSq())
    if (b.cross(c).length() > 1e-6 * reach) return true
  }
  return !mapped
}

/** Reindex the original streams together, including colors, skin weights and morph targets. */
export function remapVertices(source: THREE.BufferGeometry, vertices: number[], indices: number[]) {
  const view = new THREE.BufferGeometry()
  view.attributes = source.attributes
  view.morphAttributes = source.morphAttributes
  view.morphTargetsRelative = source.morphTargetsRelative
  view.groups = source.groups
  const result = view.setIndex(vertices).toNonIndexed().setIndex(indices)
  result.name = source.name
  result.userData = source.userData
  result.setDrawRange(source.drawRange.start, source.drawRange.count)
  return result
}

function copyLayout(source: THREE.BufferGeometry) {
  const geometry = new THREE.BufferGeometry()
  geometry.attributes = { ...source.attributes }
  geometry.setIndex(source.index)
  geometry.groups = source.groups
  geometry.name = source.name
  geometry.userData = source.userData
  geometry.morphAttributes = source.morphAttributes
  geometry.morphTargetsRelative = source.morphTargetsRelative
  geometry.setDrawRange(source.drawRange.start, source.drawRange.count)
  return geometry
}

/** The same geometry with UVs in meters, seen along the axis each triangle faces most. */
export function projectUvs(source: THREE.BufferGeometry, scale = new THREE.Vector3(1, 1, 1)) {
  let geometry = copyLayout(source)
  // The authored tangent frame belongs to the UV0 mapping being replaced.
  geometry.deleteAttribute('tangent')
  if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals()
  const pos = geometry.getAttribute('position')
  const index = geometry.index
  const count = index?.count ?? pos.count
  const planes = new Uint8Array(pos.count)
  const splits = new Map<number, number>()
  const extra: number[] = []
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  let indices: number[] | undefined
  for (let i = 0; i + 2 < count; i += 3) {
    a.fromBufferAttribute(pos, index?.getX(i) ?? i)
    b.fromBufferAttribute(pos, index?.getX(i + 1) ?? i + 1)
      .sub(a)
      .multiply(scale)
    c.fromBufferAttribute(pos, index?.getX(i + 2) ?? i + 2)
      .sub(a)
      .multiply(scale)
    const n = b.cross(c)
    const x = Math.abs(n.x),
      y = Math.abs(n.y),
      z = Math.abs(n.z)
    const plane = x >= y && x >= z ? 1 : y >= z ? 2 : 3
    for (let k = i; k < i + 3; k++) {
      const id = index?.getX(k) ?? k
      if (!planes[id] || planes[id] === plane) {
        planes[id] = plane
      } else if (index) {
        // Only split a shared vertex where the projection actually changes.
        indices ??= Array.from(index.array)
        const key = id * 4 + plane
        if (!splits.has(key)) {
          splits.set(key, pos.count + extra.length)
          extra.push(id)
        }
        indices[k] = splits.get(key)!
      }
    }
  }
  if (indices) {
    const vertices = Array.from({ length: pos.count }, (_, i) => i).concat(extra)
    geometry = remapVertices(geometry, vertices, indices)
  }
  const uv = new THREE.BufferAttribute(new Float32Array((pos.count + extra.length) * 2), 2)
  function write(i: number, vertex: number, plane: number) {
    a.fromBufferAttribute(pos, vertex).multiply(scale)
    uv.setXY(i, plane === 1 ? a.z : a.x, plane === 2 ? a.z : a.y)
  }
  for (let i = 0; i < pos.count; i++) write(i, i, planes[i]!)
  for (const [key, i] of splits) write(i, extra[i - pos.count]!, key % 4)
  return geometry.setAttribute('uv', uv)
}

const helperName = /^(cutout|cut:(wall|ceiling|slab)|collider)$/

type GlbNode = { name?: string; mesh?: number; children?: number[] }

/** A mesh can be shared by helpers and visible nodes. Exclude only helper-only meshes. */
export function helperMeshIndices(nodes: GlbNode[]) {
  const hidden = new Set<number>()
  const pending = nodes.flatMap((node, id) => (helperName.test(node.name ?? '') ? [id] : []))
  while (pending.length) {
    const id = pending.pop()!
    if (hidden.has(id)) continue
    hidden.add(id)
    for (const child of nodes[id]?.children ?? []) pending.push(child)
  }
  const helpers = new Set<number>()
  const visible = new Set<number>()
  for (const [id, node] of nodes.entries()) {
    if (node.mesh === undefined) continue
    if (hidden.has(id)) helpers.add(node.mesh)
    else visible.add(node.mesh)
  }
  for (const mesh of visible) helpers.delete(mesh)
  return helpers
}

export function assetMeshes(
  root: THREE.Object3D,
  { skipped, includeHidden }: { skipped?: Set<THREE.BufferGeometry>; includeHidden?: boolean } = {},
) {
  const meshes: THREE.Mesh[] = []
  function visit(object: THREE.Object3D) {
    if ((!includeHidden && !object.visible) || helperName.test(object.name)) {
      if (skipped)
        object.traverse((child) => {
          if ((child as THREE.Mesh).isMesh) skipped.add((child as THREE.Mesh).geometry)
        })
      return
    }
    if ((object as THREE.Mesh).isMesh) meshes.push(object as THREE.Mesh)
    for (const child of object.children) visit(child)
  }
  visit(root)
  return meshes
}

// Merging, welding and simplification may copy formerly shared attributes.
export function identical(
  a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  b: typeof a,
) {
  if (a.count !== b.count || a.itemSize !== b.itemSize) return false
  for (let i = 0; i < a.count; i++) {
    if (a.getX(i) !== b.getX(i) || a.getY(i) !== b.getY(i)) return false
  }
  return true
}

export function runAutoUvPass(
  root: THREE.Object3D,
  includeHidden = false,
  derived = false,
): AutoUvReport {
  const report: AutoUvReport = {
    meshesChecked: 0,
    synthesizedUv0: 0,
    healedDegenerateUv0: 0,
    synthesizedUv1: 0,
    synthesizedUv2: 0,
  }
  root.updateWorldMatrix(true, true)
  const results = new Map<THREE.BufferGeometry, Map<string, THREE.BufferGeometry>>()
  const skipped = new Set<THREE.BufferGeometry>()
  const meshes = assetMeshes(root, { skipped, includeHidden })
  const triangles = ({ geometry: g }: THREE.Mesh) =>
    (g.index?.count ?? g.getAttribute('position')?.count ?? 0) / 3
  // Count every non-helper mesh the same way `readConventions` enforces the stored cap,
  // including hidden meshes and descendants of helper groups, so UV splits cannot exceed it.
  let spare = GEOMETRY_SCRIPT_LIMITS.triangles
  root.traverse((object) => {
    const mesh = object as THREE.Mesh
    if (mesh.isMesh && !helperName.test(mesh.name)) spare -= triangles(mesh)
  })
  const scales = new Map<THREE.Mesh, THREE.Vector3>()
  /** One draw has one UV stream: copies drawn at another scale move to a draw of their own. */
  const metricScale = (mesh: THREE.Mesh) => {
    const known = scales.get(mesh)
    if (known) return known
    const instanced = mesh as THREE.InstancedMesh
    if (!instanced.isInstancedMesh || !instanced.count)
      return new THREE.Vector3().setFromMatrixScale(mesh.matrixWorld)
    const stored = Math.max(1, triangles(mesh))
    const affordable = 1 + Math.max(0, Math.floor(spare / stored))
    const groups = scaleGroups(instanced, Math.min(MAX_SCALE_GROUPS, affordable))
    spare -= stored * (groups.length - 1)
    for (const [i, part] of splitInstances(instanced, groups).entries()) {
      scales.set(part, groups[i]!.scale)
      if (i) meshes.push(part)
    }
    return groups[0]!.scale
  }
  // Grows while it is read: a split appends the draws it adds.
  for (const mesh of meshes) {
    if (!scales.has(mesh)) report.meshesChecked++
    const source = mesh.geometry
    const cache = results.get(source) ?? new Map<string, THREE.BufferGeometry>()
    const valid = cache.size ? cache.has('authored') : !hasDegenerateUvs(source, 'uv', derived)
    const scale = valid ? null : metricScale(mesh)
    const key = scale ? scale.toArray().join(',') : 'authored'
    const cached = cache.get(key)
    if (cached) {
      mesh.geometry = cached
      continue
    }
    if (scale) {
      if (source.hasAttribute('uv')) report.healedDegenerateUv0++
      else report.synthesizedUv0++
      mesh.geometry = projectUvs(source, scale)
    } else if (skipped.has(source)) {
      mesh.geometry = copyLayout(source)
    }
    const geometry = mesh.geometry
    const uv = geometry.getAttribute('uv')
    for (const channel of ['uv1', 'uv2'] as const) {
      const attr = geometry.getAttribute(channel)
      if (attr === uv) continue
      if (attr && identical(attr, uv)) geometry.setAttribute(channel, uv)
      else if (hasDegenerateUvs(geometry, channel, derived)) {
        geometry.setAttribute(channel, uv)
        if (channel === 'uv1') report.synthesizedUv1++
        else report.synthesizedUv2++
      }
    }
    cache.set(key, geometry)
    results.set(source, cache)
  }
  return report
}

export type UvStretchDiagnostic = {
  severity: 'warning'
  code: 'uv_stretch'
  /** The mesh of the slot with the most stretched area. */
  meshName: string
  slot?: string
  /** Meshes of the slot past the threshold. */
  meshes: number
  /** Area-weighted mean and worst density ratio of the stretched triangles of `meshName`. */
  ratio: number
  maxAnisotropy: number
  stretchedAreaM2: number
  areaM2: number
  message: string
}

/** Past this ratio between the two texture axes a square motif reads as squashed. */
const STRETCH_RATIO = 2
/** An exact 2:1 mapping is accepted: float32 coordinates land on either side of it. */
const STRETCH_EPSILON = 1e-3
const STRETCH_MIN_SHARE = 0.15
const STRETCH_MIN_AREA_M2 = 0.25
/** Smaller triangles are slivers: their ratio is rounding noise (m²). */
const SLIVER_M2 = 1e-7
/** Copies of an InstancedMesh read, evenly spread: each may have its own scale. */
const STRETCH_INSTANCES = 16

/** What one repeat of the slot's own texture covers, in texels; a paint applied later is taken as square. */
function textureAspect(material: THREE.Material | undefined) {
  const m = material as THREE.MeshStandardMaterial | undefined
  const texture = m?.map ?? m?.emissiveMap ?? m?.normalMap ?? m?.roughnessMap
  if (!texture) return { channel: 'uv', repeat: 1, texels: 1 }
  const { width, height } = (texture.image ?? {}) as { width?: number; height?: number }
  const repeat = Math.abs(texture.repeat.x / texture.repeat.y)
  return {
    channel: texture.channel ? `uv${texture.channel}` : 'uv',
    repeat: Number.isFinite(repeat) && repeat > 0 ? repeat : 1,
    texels: width && height ? width / height : 1,
  }
}

function meshStretch(
  mesh: THREE.Mesh,
  material: THREE.Material | undefined,
  ranges: [number, number][],
) {
  const { geometry } = mesh
  const { channel, repeat, texels } = textureAspect(material)
  const pos = geometry.getAttribute('position')
  const uv = geometry.getAttribute(channel)
  const total = { area: 0, stretched: 0, weighted: 0, worst: 0 }
  if (!pos || uv?.itemSize !== 2 || uv.count !== pos.count) return total
  const instanced = mesh as THREE.InstancedMesh
  const copies = instanced.isInstancedMesh ? instanced.count : 1
  const samples = Math.min(copies, STRETCH_INSTANCES)
  const transform = new THREE.Matrix4()
  const linear = new THREE.Matrix3()
  const [a, e1, e2, u, v] = Array.from({ length: 5 }, () => new THREE.Vector3()) as [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
  ]
  const { index } = geometry
  for (let s = 0; s < samples; s++) {
    if (instanced.isInstancedMesh) {
      instanced.getMatrixAt(Math.floor((s * copies) / samples), transform)
      transform.premultiply(mesh.matrixWorld)
    } else transform.copy(mesh.matrixWorld)
    linear.setFromMatrix4(transform)
    for (const [start, end] of ranges) {
      for (let i = start; i + 2 < end; i += 3) {
        const ia = index?.getX(i) ?? i
        const ib = index?.getX(i + 1) ?? i + 1
        const ic = index?.getX(i + 2) ?? i + 2
        a.fromBufferAttribute(pos, ia)
        e1.fromBufferAttribute(pos, ib).sub(a).applyMatrix3(linear)
        e2.fromBufferAttribute(pos, ic).sub(a).applyMatrix3(linear)
        const area = u.crossVectors(e1, e2).length() / 2
        if (!(area > SLIVER_M2)) continue
        const du1 = uv.getX(ib) - uv.getX(ia)
        const du2 = uv.getX(ic) - uv.getX(ia)
        const dv1 = uv.getY(ib) - uv.getY(ia)
        const dv2 = uv.getY(ic) - uv.getY(ia)
        if (!(Math.abs(du1 * dv2 - du2 * dv1) > 1e-12)) continue
        // The lengths of the surface gradients of u and v, both times twice the area.
        const uPerM = u.copy(e2).multiplyScalar(du1).addScaledVector(e1, -du2).length()
        const vPerM = v.copy(e2).multiplyScalar(dv1).addScaledVector(e1, -dv2).length()
        const mapped = (uPerM / vPerM) * repeat
        const texel = mapped * texels
        // A picture mapped at its own proportions is right, and so is a gradient strip on a square.
        const ratio = Math.min(Math.max(mapped, 1 / mapped), Math.max(texel, 1 / texel))
        const covered = (area * copies) / samples
        total.area += covered
        if (!(ratio > STRETCH_RATIO + STRETCH_EPSILON)) continue
        total.stretched += covered
        total.weighted += covered * ratio
        total.worst = Math.max(total.worst, ratio)
      }
    }
  }
  return total
}

/**
 * The slots whose texture coordinates squash a texture: over a large enough share of a mesh, one
 * texture axis is more than twice as dense, per metre of the built surface, as the other. One
 * finding per slot, on the mesh where it covers the most.
 */
export function uvStretchDiagnostics(root: THREE.Object3D): UvStretchDiagnostic[] {
  const found = new Map<string, UvStretchDiagnostic>()
  for (const mesh of assetMeshes(root, { includeHidden: true })) {
    const { geometry, material } = mesh
    const count = geometry.index?.count ?? geometry.getAttribute('position')?.count ?? 0
    const first = geometry.drawRange.start
    const last = Math.min(count, first + geometry.drawRange.count)
    const materials = Array.isArray(material) ? material : [material]
    for (const [slotIndex, slotMaterial] of materials.entries()) {
      const ranges: [number, number][] = Array.isArray(material)
        ? geometry.groups
            .filter((group) => (group.materialIndex ?? 0) === slotIndex)
            .map((group) => [
              Math.max(first, group.start),
              Math.min(last, group.start + group.count),
            ])
        : [[first, last]]
      const { area, stretched, weighted, worst } = meshStretch(mesh, slotMaterial, ranges)
      if (stretched < STRETCH_MIN_AREA_M2 || stretched < STRETCH_MIN_SHARE * area) continue
      const slot = slotMaterial?.name.replace(/^slot_/, '') || undefined
      const previous = found.get(slot ?? '')
      if (previous && previous.stretchedAreaM2 >= stretched) {
        previous.meshes++
        continue
      }
      const ratio = weighted / stretched
      const round = (value: number) => Math.round(value * 100) / 100
      const where = `${mesh.name ? `Mesh "${mesh.name}"` : 'An unnamed mesh'}${slot ? ` (slot "${slot}")` : ''}`
      found.set(slot ?? '', {
        severity: 'warning',
        code: 'uv_stretch',
        meshName: mesh.name,
        ...(slot && { slot }),
        meshes: (previous?.meshes ?? 0) + 1,
        ratio: round(ratio),
        maxAnisotropy: round(worst),
        stretchedAreaM2: round(stretched),
        areaM2: round(area),
        message: `${where} stretches a texture ${round(ratio)}:1 over ${round(stretched)} of its ${round(area)} m². Author world-scale metric UVs matching the face aspect ratio (u and v in metres along the face, divided by one tile size), or delete the uv attribute and Pascal writes metric UVs.`,
      })
    }
  }
  return [...found.values()]
}
