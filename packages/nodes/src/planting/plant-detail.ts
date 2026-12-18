import type { BufferGeometry, Camera, Mesh, Object3D, Scene, Vector3 } from 'three'

/**
 * Share of each sprite's card area drawn at each size on screen, finest first: past each radius in
 * pixels a bed keeps every sprite's largest cards and drops the smallest of each, so flowers thin
 * out alongside leaves instead of vanishing first.
 */
const LEVELS = [
  { pixels: 200, area: 1 },
  { pixels: 100, area: 0.9 },
  { pixels: 50, area: 0.8 },
  { pixels: 0, area: 0.7 },
] as const

/** The atlas cell a triangle's middle samples: 4 x 4 cells, one sprite each. */
function cellOf(uv: ArrayLike<number>, a: number, b: number, c: number) {
  const u = ((uv[a * 2] ?? 0) + (uv[b * 2] ?? 0) + (uv[c * 2] ?? 0)) / 3
  const v = ((uv[a * 2 + 1] ?? 0) + (uv[b * 2 + 1] ?? 0) + (uv[c * 2 + 1] ?? 0)) / 3
  return Math.min(3, Math.floor(u * 4)) * 4 + Math.min(3, Math.floor(v * 4))
}

/**
 * The same triangles reordered so each level is a prefix, and how many indices each level draws.
 * A level keeps or drops whole parts (a card, a flower head, a snow clump: the triangles that share
 * vertices, as each writes its own), never some of one. Within each atlas cell the largest parts
 * come first; a part's place is the share of its cell's area drawn before it.
 */
export function largestFirst(
  position: ArrayLike<number>,
  uv: ArrayLike<number>,
  index: readonly number[],
): { index: number[]; counts: number[] } {
  const triangles = index.length / 3
  // Union-find over vertices: triangles that share one belong to the same part.
  const parent = new Int32Array(position.length / 3).map((_, v) => v)
  const find = (v: number) => {
    let root = v
    while (parent[root] !== root) root = parent[root]!
    while (parent[v] !== root) {
      const next = parent[v]!
      parent[v] = root
      v = next
    }
    return root
  }
  for (let t = 0; t < triangles; t++) {
    const a = find(index[t * 3]!)
    const b = find(index[t * 3 + 1]!)
    const c = find(index[t * 3 + 2]!)
    parent[b] = a
    parent[c] = a
  }
  const partOf = new Map<number, number>()
  const members: number[][] = []
  const areas: number[] = []
  const cells: number[] = []
  const totals = new Float64Array(16)
  for (let t = 0; t < triangles; t++) {
    const a = index[t * 3]!
    const b = index[t * 3 + 1]!
    const c = index[t * 3 + 2]!
    const root = find(a)
    let part = partOf.get(root)
    if (part === undefined) {
      part = members.length
      partOf.set(root, part)
      members.push([])
      areas.push(0)
      // A part draws one sprite, so its first triangle names its cell.
      cells.push(cellOf(uv, a, b, c))
    }
    members[part]!.push(t)
    const ux = position[b * 3]! - position[a * 3]!
    const uy = position[b * 3 + 1]! - position[a * 3 + 1]!
    const uz = position[b * 3 + 2]! - position[a * 3 + 2]!
    const vx = position[c * 3]! - position[a * 3]!
    const vy = position[c * 3 + 1]! - position[a * 3 + 1]!
    const vz = position[c * 3 + 2]! - position[a * 3 + 2]!
    const area = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
    areas[part]! += area
    totals[cells[part]!]! += area
  }
  const parts = members.length
  const bySize = Array.from({ length: parts }, (_, p) => p).sort((p, q) => areas[q]! - areas[p]!)
  const before = new Float64Array(parts)
  const drawn = new Float64Array(16)
  for (const p of bySize) {
    const cell = cells[p]!
    before[p] = drawn[cell]! / (totals[cell]! || 1)
    drawn[cell]! += areas[p]!
  }
  const order = bySize.sort((p, q) => before[p]! - before[q]!)
  const sorted: number[] = []
  const ends: number[] = []
  for (const p of order) {
    for (const t of members[p]!) sorted.push(index[t * 3]!, index[t * 3 + 1]!, index[t * 3 + 2]!)
    ends.push(sorted.length)
  }
  const counts = LEVELS.map(({ area }) => {
    if (area >= 1) return index.length
    let kept = 0
    while (kept < parts && before[order[kept]!]! < area) kept++
    return kept ? ends[kept - 1]! : 0
  })
  return { index: sorted, counts }
}

type Target = { height: number } | null
type Drawing = { getRenderTarget(): Target; domElement: { height: number } }

/**
 * Draws `mesh` at the level its bounding sphere's size on screen calls for, in every pass that
 * draws it: a shadow map picks by its own resolution. Between draws the whole geometry stands,
 * so picking and export see every triangle.
 */
export function drawBySize(
  mesh: Mesh,
  counts: readonly number[],
  onSize?: (pixels: number, camera: Camera, scene: Scene) => void,
) {
  const sorted = mesh.geometry
  const sphere = sorted.boundingSphere
  if (!sphere) return
  const full = (geometry: BufferGeometry) => geometry.setDrawRange(0, Number.POSITIVE_INFINITY)
  mesh.onBeforeRender = (renderer, scene, camera, geometry) => {
    // A stand-in geometry swapped in later has no levels.
    if (geometry !== sorted) return
    const drawing = renderer as unknown as Drawing
    const pixels = sizeOnScreen(mesh, sphere.center, camera, drawing, sphere.radius)
    const level = LEVELS.findIndex((at) => pixels >= at.pixels)
    geometry.setDrawRange(0, counts[level] ?? Number.POSITIVE_INFINITY)
    onSize?.(pixels, camera, scene as Scene)
  }
  mesh.onAfterRender = (_renderer, _scene, _camera, geometry) => full(geometry)
}

function sizeOnScreen(
  mesh: Object3D,
  center: Vector3,
  camera: Camera,
  renderer: Drawing,
  radius: number,
) {
  const height = renderer.getRenderTarget()?.height ?? renderer.domElement.height
  const scale = (Math.abs(camera.projectionMatrix.elements[5] ?? 1) * height) / 2
  if (camera.projectionMatrix.elements[15] !== 0) return radius * scale
  const w = mesh.matrixWorld.elements
  const eye = camera.matrixWorld.elements
  const x = w[0]! * center.x + w[4]! * center.y + w[8]! * center.z + w[12]! - eye[12]!
  const y = w[1]! * center.x + w[5]! * center.y + w[9]! * center.z + w[13]! - eye[13]!
  const z = w[2]! * center.x + w[6]! * center.y + w[10]! * center.z + w[14]! - eye[14]!
  return (radius * scale) / Math.max(0.1, Math.hypot(x, y, z))
}
