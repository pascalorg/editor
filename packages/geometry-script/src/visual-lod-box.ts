import * as THREE from 'three'
import { identical, projectUvs } from './auto-uv'
import { drawRangeWindow } from './visual-lod-topology'

/**
 * Only collapse a connected component to a fitted axis-aligned box when its position-welded
 * shell is a closed genus-0 manifold (`chi === 2`) matching all six box faces with no slits.
 */
export function isSolidAxisBox(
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

const AXES = ['x', 'y', 'z'] as const

/** The cosine of 0.8 degrees: a direction within it of another is the same but for rounding. */
const ALIGNED = 0.9999

type Sample = { p: number; q: number; u: number; v: number }
type FlatSide = { axis: number; sign: number; triangles: { corners: number[]; area: number }[] }

/**
 * The flat sides a shape turns along the axes, and the area of all its triangles. Triangles tell a
 * side by where they lie: a normal can be bent on a flat side, or upright on a rounded edge.
 */
function flatSides(source: THREE.BufferGeometry, vertices: readonly number[]) {
  const position = source.getAttribute('position')
  const normal = source.getAttribute('normal')
  const [a, b, c, n] = [0, 1, 2, 3].map(() => new THREE.Vector3()) as [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3,
  ]
  const sides = new Map<string, FlatSide>()
  let total = 0
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    const corners = vertices.slice(i, i + 3)
    a.fromBufferAttribute(position, corners[0]!)
    b.fromBufferAttribute(position, corners[1]!).sub(a)
    c.fromBufferAttribute(position, corners[2]!).sub(a)
    const area = b.cross(c).length() / 2
    if (!area) continue
    total += area
    const axis = AXES.findIndex((k) => Math.abs(b[k]) > ALIGNED * 2 * area)
    if (axis < 0) continue
    // The shading says which way out is: a mirrored mesh winds its triangles the other way.
    const out = corners.reduce(
      (sum, k) => sum + n.fromBufferAttribute(normal, k).getComponent(axis),
      0,
    )
    const sign = out < 0 ? -1 : 1
    const key = `${axis}${sign}`
    const side = sides.get(key) ?? { axis, sign, triangles: [] }
    side.triangles.push({ corners, area })
    sides.set(key, side)
  }
  return { sides, total }
}

/**
 * `fittedBox` of a component that shows what the component did: its UVs, and normals that are those
 * of a box. Null when a box would shade or map it otherwise.
 */
export function fittedBoxWithUvs(
  box: THREE.Box3,
  component: readonly number[],
  source: THREE.BufferGeometry,
): THREE.BufferGeometry | null {
  const uv = source.getAttribute('uv')
  // Vertex colors and a second UV layout have no place on the box; the usual uv1 and uv2 are copies.
  for (const [name, stream] of Object.entries(source.attributes)) {
    if (name === 'position' || name === 'normal' || name === 'uv') continue
    if (!uv || !/^uv[12]$/.test(name) || !identical(stream, uv)) return null
  }
  const normal = source.getAttribute('normal')
  const n = new THREE.Vector3()
  for (const i of component) {
    const [x, y, z] = n.fromBufferAttribute(normal, i).normalize().toArray().map(Math.abs)
    if (Math.max(x!, y!, z!) < ALIGNED) return null
  }
  if (uv) return mappedBox(box, component, source)
  const fitted = fittedBox(box)
  fitted.deleteAttribute('uv')
  return fitted
}

/** Where a point lies on the side of `box` across `axis`: 0 to 1 along each of its edges. */
function placeOn({ min, max }: THREE.Box3, axis: number, at: THREE.Vector3) {
  const [a, b] = [AXES[(axis + 1) % 3]!, AXES[(axis + 2) % 3]!]
  return { p: (at[a] - min[a]) / (max[a] - min[a]), q: (at[b] - min[b]) / (max[b] - min[b]) }
}

/**
 * How each flat side of `source`, whose triangles `component` lists and `box` bounds, turns a place
 * on it into UVs. Null when a side has no linear mapping.
 */
function sideMappings(
  box: THREE.Box3,
  component: readonly number[],
  source: THREE.BufferGeometry,
): Map<string, (p: number, q: number) => [number, number]> | null {
  const position = source.getAttribute('position')
  const uv = source.getAttribute('uv')
  const size = box.getSize(new THREE.Vector3())
  const at = new THREE.Vector3()
  const mappings = new Map<string, (p: number, q: number) => [number, number]>()
  for (const [key, { axis, triangles }] of flatSides(source, component).sides) {
    const flat = triangles.reduce((sum, { area }) => sum + area, 0)
    // The strip of a curve that happens to face an axis says nothing of a whole side.
    if (flat < (0.25 * size.x * size.y * size.z) / size[AXES[axis]!]) continue
    const sample = (i: number): Sample => {
      at.fromBufferAttribute(position, i)
      return { ...placeOn(box, axis, at), u: uv.getX(i), v: uv.getY(i) }
    }
    const largest = triangles.reduce((best, t) => (t.area > best.area ? t : best))
    const [o, a, b] = largest.corners.map(sample) as [Sample, Sample, Sample]
    const det = (a.p - o.p) * (b.q - o.q) - (b.p - o.p) * (a.q - o.q)
    const map = (p: number, q: number): [number, number] => {
      const s = ((p - o.p) * (b.q - o.q) - (b.p - o.p) * (q - o.q)) / det
      const t = ((a.p - o.p) * (q - o.q) - (p - o.p) * (a.q - o.q)) / det
      return [o.u + s * (a.u - o.u) + t * (b.u - o.u), o.v + s * (a.v - o.v) + t * (b.v - o.v)]
    }
    const samples = triangles.map(({ corners }) => corners.map(sample))
    let span = 1e-6
    for (const s of samples.flat()) span = Math.max(span, Math.abs(s.u - o.u), Math.abs(s.v - o.v))
    // By area: the first strips of a finely rounded edge are almost flat, but follow its curve.
    let linear = 0
    for (const [i, { area }] of triangles.entries()) {
      const follows = samples[i]!.every(({ p, q, u, v }) => {
        const [x, y] = map(p, q)
        return Math.abs(x - u) <= 0.02 * span && Math.abs(y - v) <= 0.02 * span
      })
      if (follows) linear += area
    }
    if (linear < 0.9 * flat) return null
    mappings.set(key, map)
  }
  return mappings
}

/** Whether two shapes with the same bounds show a texture alike on each of their flat sides. */
export function mapsSidesAlike(a: THREE.BufferGeometry, b: THREE.BufferGeometry): boolean {
  const box = new THREE.Box3().setFromBufferAttribute(
    a.getAttribute('position') as THREE.BufferAttribute,
  )
  const [from, to] = [a, b].map((g) =>
    sideMappings(
      box,
      Array.from(
        { length: g.index?.count ?? g.getAttribute('position').count },
        (_, i) => g.index?.getX(i) ?? i,
      ),
      g,
    ),
  )
  if (!from || !to) return false
  return [...from].every(([side, map]) =>
    [
      [0.3, 0.3],
      [0.7, 0.3],
      [0.3, 0.7],
    ].every(([p, q]) => {
      const [u, v] = map(p!, q!)
      const [x, y] = to.get(side)?.(p!, q!) ?? [Infinity, Infinity]
      return Math.hypot(u - x, v - y) < 0.01
    }),
  )
}

/**
 * The box `into` with each face mapped like the side of `source` it stands for, whose triangles
 * `component` lists and `box` bounds. A texture keeps its scale, direction and place. Null when a
 * side has no linear mapping to follow.
 */
function mappedBox(
  box: THREE.Box3,
  component: readonly number[],
  source: THREE.BufferGeometry,
  into = box,
): THREE.BufferGeometry | null {
  const mappings = sideMappings(box, component, source)
  if (!mappings) return null
  const fitted = fittedBox(into)
  const target = fitted.getAttribute('uv')
  const n = new THREE.Vector3()
  const at = new THREE.Vector3()
  for (let i = 0; i < target.count; i++) {
    n.fromBufferAttribute(fitted.getAttribute('normal'), i)
    at.fromBufferAttribute(fitted.getAttribute('position'), i)
    const axis = AXES.findIndex((k) => n[k])
    const map = mappings.get(`${axis}${n.getComponent(axis)}`)
    if (!map) return null
    const { p, q } = placeOn(box, axis, at)
    target.setXY(i, ...map(p, q))
  }
  return fitted
}

/** The triangles a mesh draws, where it draws them: in the first place, if it draws several copies. */
function drawnInWorld(mesh: THREE.Mesh) {
  const instanced = mesh as THREE.InstancedMesh
  const matrix = new THREE.Matrix4()
  if (instanced.isInstancedMesh) instanced.getMatrixAt(0, matrix)
  matrix.premultiply(mesh.matrixWorld)
  const { geometry } = mesh
  const world = new THREE.BufferGeometry()
  for (const [name, size] of [
    ['position', 3],
    ['normal', 3],
    ['uv', 2],
  ] as const) {
    const from = geometry.getAttribute(name)
    if (!from) continue
    const to = new THREE.Float32BufferAttribute(from.count * size, size)
    for (let i = 0; i < from.count; i++)
      for (let c = 0; c < size; c++) to.setComponent(i, c, from.getComponent(i, c))
    world.setAttribute(name, to)
  }
  const { start, end } = drawRangeWindow(geometry)
  const vertices: number[] = []
  for (let i = start; i < end; i++) vertices.push(geometry.index?.getX(i) ?? i)
  return { geometry: world.applyMatrix4(matrix), vertices }
}

/**
 * The far proxy of a cluster, mapped like `main`, its largest piece, so a texture does not turn or
 * jump at the last tier. In meters where that piece is curved or otherwise not mapped like a box.
 */
export function farBox(box: THREE.Box3, main: THREE.Mesh) {
  const copies = (main as THREE.InstancedMesh).isInstancedMesh
    ? (main as THREE.InstancedMesh).count
    : 1
  // Several copies in one piece share one mapping, and no side of their box is the side of one.
  if (copies === 1 && main.geometry.hasAttribute('uv') && main.geometry.hasAttribute('normal')) {
    const drawn = drawnInWorld(main)
    const own = new THREE.Box3()
    const point = new THREE.Vector3()
    const position = drawn.geometry.getAttribute('position')
    for (const i of drawn.vertices) own.expandByPoint(point.fromBufferAttribute(position, i))
    const mapped = mappedBox(own, drawn.vertices, drawn.geometry, box)
    if (mapped) return mapped
  }
  return projectUvs(fittedBox(box))
}

/**
 * Whether a mesh is made of flat sides, like a box, but has normals bent away from them, like a
 * cushion. The shape alone would let a box stand for it, and its shading would be lost. Only
 * rectangular sides count: a turned top is flat too, and smoothing its rim bends its normals.
 */
export function hasBentBoxNormals(mesh: THREE.Mesh): boolean {
  if (!mesh.geometry.hasAttribute('normal')) return false
  const { geometry, vertices } = drawnInWorld(mesh)
  const normal = geometry.getAttribute('normal')
  const position = geometry.getAttribute('position')
  const n = new THREE.Vector3()
  const { sides, total } = flatSides(geometry, vertices)
  let flat = 0,
    bent = 0
  for (const { axis, triangles } of sides.values()) {
    const outline = new THREE.Box3()
    let side = 0
    for (const { corners, area } of triangles) {
      side += area
      for (const k of corners) outline.expandByPoint(n.fromBufferAttribute(position, k))
    }
    const { x, y, z } = outline.getSize(n)
    if (side < 0.85 * [y * z, z * x, x * y][axis]!) continue
    flat += side
    for (const { corners, area } of triangles) {
      const tilted = corners.some((k) => {
        n.fromBufferAttribute(normal, k).normalize()
        return Math.abs(n.getComponent(axis)) < ALIGNED
      })
      if (tilted) bent += area
    }
  }
  return flat >= 0.4 * total && bent > 0.1 * flat
}

export function fittedBox(box: THREE.Box3) {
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
