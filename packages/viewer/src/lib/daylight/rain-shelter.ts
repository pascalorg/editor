import {
  type Box3,
  type BufferAttribute,
  type BufferGeometry,
  DataTexture,
  FloatType,
  type Material,
  type Matrix4,
  type Mesh,
  NearestFilter,
  type Object3D,
  RedFormat,
  Vector2,
  Vector3,
} from 'three'
import { renderGroup, texture, uniform, vec2, wgslFn } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { CompilerStandIn } from '../../engine/compiler/stand-in'

/**
 * What keeps the rain off what is under it, as the height of the highest roof over each half metre
 * of 256 m of the scene: all of its roofs where they fit, and else those around the camera. The distance field knows an item by its box: a vaulted canopy, whose box
 * holds the air below it, reads as a hill that rain falls through. Here it is its own triangles.
 */

/** Cells to a metre, and along each side of the map. */
export const CELLS_PER_METRE = 2
const SIZE = 512
/** Height where there is no roof. */
export const NO_ROOF = -1e4
/** Metres that the eye moves before the map follows it. */
const STRIDE = 4
/** What is this close under the top of a roof is on it, on a slope or on its trim. */
const SKIN = 0.5
/** Metres of a roof's rise that the wind blows rain in under it by. The rest of an atrium is dry. */
const BLOWN = 6
/** How far a gale lifts the rain, or rather lets it fall, for each metre that it drives it. */
const GALE = 0.4
/** A part is a roof from this wide on, and when it covers this share of its cells. A car is less. */
const WIDE = 2.1
const WHOLE = 0.35
/**
 * What covers less of them is still one where it holds a disc of this radius: a wing along a yard,
 * an aisle around a choir. No car, beam, slat or rail does. Looked at on cells `FINER` than the map's.
 */
const DISC = 1.15
const FINER = 2
/** Half of each row of that disc, in the finer cells, from the one through its middle out. */
const DISC_ROWS = (() => {
  const radius = DISC * CELLS_PER_METRE * FINER
  return Array.from({ length: Math.ceil(radius) }, (_, row) =>
    Math.floor(Math.sqrt(radius ** 2 - row ** 2)),
  )
})()
/** The largest side of a roof, in cells. */
const LONGEST = 1024

/** Heights of one roof, on the cells of the world. */
export type RoofPatch = {
  x: number
  z: number
  width: number
  depth: number
  heights: Float32Array
}

const heights = new Float32Array(SIZE * SIZE).fill(NO_ROOF)
const map = new DataTexture(heights, SIZE, SIZE, RedFormat, FloatType)
// Three declares a sampler for whatever it could filter.
map.minFilter = map.magFilter = NearestFilter
map.needsUpdate = true
const corner = uniform(new Vector2()).setGroup(renderGroup)
export const rainShelterMap = { map, corner }

type Positions = Pick<BufferAttribute, 'count' | 'getX' | 'getY' | 'getZ'>
const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()]

/** Visits the cells whose middle is under a triangle, `scale` to a metre, from `x`, `z` on. */
function rasterize(
  positions: Positions,
  index: ArrayLike<number> | null,
  matrix: Matrix4,
  { x, z }: Pick<RoofPatch, 'x' | 'z'>,
  scale: number,
  visit: (column: number, row: number, height: number) => void,
) {
  const read = (i: number, out: Vector3) => {
    const at = index ? index[i]! : i
    out.set(positions.getX(at), positions.getY(at), positions.getZ(at)).applyMatrix4(matrix)
    // In cells, from the middle of the first.
    out.x = out.x * scale - x - 0.5
    out.z = out.z * scale - z - 0.5
  }
  for (let i = 0; i + 2 < (index?.length ?? positions.count); i += 3) {
    read(i, a)
    read(i + 1, b)
    read(i + 2, c)
    const area = (b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z)
    if (Math.abs(area) < 1e-6) continue
    const [x0, x1] = [Math.ceil(Math.min(a.x, b.x, c.x)), Math.floor(Math.max(a.x, b.x, c.x))]
    const [z0, z1] = [Math.ceil(Math.min(a.z, b.z, c.z)), Math.floor(Math.max(a.z, b.z, c.z))]
    for (let row = z0; row <= z1; row++)
      for (let column = x0; column <= x1; column++) {
        const u = ((column - a.x) * (c.z - a.z) - (c.x - a.x) * (row - a.z)) / area
        const v = ((b.x - a.x) * (row - a.z) - (column - a.x) * (b.z - a.z)) / area
        // A cell right on the edge that two triangles share is under both, not between them.
        if (u < -1e-9 || v < -1e-9 || u + v > 1 + 1e-9) continue
        visit(column, row, a.y + u * (b.y - a.y) + v * (c.y - a.y))
      }
  }
}

/** The heights of triangles that are known to be a roof. Null where they are over no cell. */
export function trianglesPatch(
  positions: Positions,
  index: ArrayLike<number> | null,
  matrix: Matrix4,
): (RoofPatch & { covered: number }) | null {
  const low = new Vector3(Infinity, Infinity, Infinity)
  const high = low.clone().negate()
  for (let i = 0; i < positions.count; i++) {
    b.set(positions.getX(i), positions.getY(i), positions.getZ(i)).applyMatrix4(matrix)
    low.min(b)
    high.max(b)
  }
  const x = Math.floor(low.x * CELLS_PER_METRE)
  const z = Math.floor(low.z * CELLS_PER_METRE)
  const width = Math.floor(high.x * CELLS_PER_METRE) - x + 1
  const depth = Math.floor(high.z * CELLS_PER_METRE) - z + 1
  if (!(Math.max(width, depth) <= LONGEST && Math.min(width, depth) > 0)) return null
  const heights = new Float32Array(width * depth).fill(NO_ROOF)
  let covered = 0
  rasterize(positions, index, matrix, { x, z }, CELLS_PER_METRE, (column, row, height) => {
    const cell = row * width + column
    if (heights[cell] === NO_ROOF) covered++
    if (height > heights[cell]!) heights[cell] = height
  })
  return covered ? { x, z, width, depth, heights, covered } : null
}

/** What of a sparse part is as wide as a roof, or null where nothing is. */
function widePatch(
  patch: RoofPatch,
  ...[positions, index, matrix]: Parameters<typeof trianglesPatch>
): RoofPatch | null {
  const [width, depth] = [patch.width * FINER, patch.depth * FINER]
  const under = new Uint8Array(width * depth)
  const from = { x: patch.x * FINER, z: patch.z * FINER }
  rasterize(positions, index, matrix, from, CELLS_PER_METRE * FINER, (column, row) => {
    under[row * width + column] = 1
  })
  /** How many cells in a row are covered, up to this one. */
  const run = new Uint16Array(width * depth)
  for (let cell = 0; cell < run.length; cell++)
    if (under[cell]) run[cell] = cell % width ? run[cell - 1]! + 1 : 1
  const heights = new Float32Array(patch.heights.length).fill(NO_ROOF)
  const reach = DISC_ROWS.length - 1
  let any = false
  for (let row = reach; row < depth - reach; row++)
    for (let column = reach; column < width - reach; column++) {
      const middle = row * width + column
      if (run[middle + reach]! <= 2 * reach) continue
      const holds = DISC_ROWS.every(
        (half, out) =>
          run[middle + out * width + half]! > 2 * half &&
          run[middle - out * width + half]! > 2 * half,
      )
      if (!holds) continue
      any = true
      for (let out = -reach; out <= reach; out++) {
        const half = DISC_ROWS[Math.abs(out)]!
        const line = Math.floor((row + out) / FINER) * patch.width
        const last = line + Math.floor((column + half) / FINER)
        for (let cell = line + Math.floor((column - half) / FINER); cell <= last; cell++)
          heights[cell] = patch.heights[cell]!
      }
    }
  return any ? { ...patch, heights } : null
}

/** The heights of a part, or null where it is no roof: a post, a ring, a trellis, a vehicle. */
export function roofPatch(
  positions: Positions,
  index: ArrayLike<number> | null,
  matrix: Matrix4,
): RoofPatch | null {
  const near = new Vector3(Infinity, Infinity, Infinity)
  const far = near.clone().negate()
  for (let i = 0; i < positions.count; i++) {
    b.set(positions.getX(i), positions.getY(i), positions.getZ(i))
    near.min(b)
    far.max(b)
  }
  const span = far.sub(near).multiply(a.setFromMatrixScale(matrix)).toArray()
  if (!(span.sort((x, y) => y - x)[1]! > WIDE)) return null
  const patch = trianglesPatch(positions, index, matrix)
  if (!patch || Math.min(patch.width, patch.depth) < WIDE * CELLS_PER_METRE) return null
  if (patch.covered > patch.width * patch.depth * WHOLE) return patch
  return widePatch(patch, positions, index, matrix)
}

/** Leaves let the rain through, and so does the mesh of a fence. */
const isCutout = (material: Material | Material[]) =>
  [material].flat().some((one) => one?.alphaTest > 0 || one?.alphaHash)

type RoofPart = {
  /** Changes with the shape of the part. */
  shape: object
  matrix: Matrix4
  positions: () => Positions
  index: () => ArrayLike<number> | null
}
/** The parts of an item, and those of a compiled one without a mesh for each. */
function* partsOf(object: Object3D): Generator<RoofPart> {
  if (object instanceof CompilerStandIn) {
    const { compiler, nodeId } = object
    for (const key of compiler.identity.nodes.get(nodeId) ?? []) {
      const primitive = compiler.identity.slots.get(key)?.primitive
      if (!primitive || primitive.part.visible === false || isCutout(primitive.material)) continue
      const { positions, indices, instanceMatrices } = primitive.part
      if (instanceMatrices) continue
      const matrix = primitive.matrix.clone()
      const storey = compiler.storeys.get(primitive.storeyId)
      if (storey) matrix.premultiply(storey.matrixWorld)
      yield {
        shape: positions,
        matrix,
        positions: () => ({
          count: positions.length / 3,
          getX: (i) => positions[i * 3]!,
          getY: (i) => positions[i * 3 + 1]!,
          getZ: (i) => positions[i * 3 + 2]!,
        }),
        index: () => indices ?? null,
      }
    }
    return
  }
  if (!object.visible) return
  const { isMesh, geometry, material, matrixWorld } = object as Mesh
  if (isMesh && !('isInstancedMesh' in object || 'isBatchedMesh' in object) && !isCutout(material))
    yield {
      shape: geometry,
      matrix: matrixWorld,
      positions: () => (geometry as BufferGeometry).attributes.position as BufferAttribute,
      index: () => geometry.index?.array ?? null,
    }
  for (const child of object.children) yield* partsOf(child)
}

/** The roofs of an item, looked for again only where one of its parts has changed or moved. */
export class ItemRoofs {
  private known: { shape: object; matrix: Matrix4; patch: RoofPatch | null }[] = []

  get patches(): RoofPatch[] {
    return this.known.flatMap(({ patch }) => patch ?? [])
  }

  /** True when the rain meets something else than before. */
  update(item: Object3D | undefined): boolean {
    let [count, changed] = [0, false]
    for (const { shape, matrix, positions, index } of item ? partsOf(item) : []) {
      const was = this.known[count]
      if (was?.shape !== shape || !was.matrix.equals(matrix)) {
        const patch = roofPatch(positions(), index(), matrix)
        changed ||= !!(patch || was?.patch)
        this.known[count] = { shape, matrix: matrix.clone(), patch }
      }
      count++
    }
    changed ||= this.known.slice(count).some(({ patch }) => patch)
    this.known.length = count
    return changed
  }
}

/** The middle of the map, in cells. */
let middle: [number, number] | null = null
/** Metres from the middle of the map that are on it, wherever the middle is rounded to. */
const HALF = (SIZE / 2 - 2) / CELLS_PER_METRE - STRIDE / 2
/** Metres around the eye that are on it whatever is farther off: more than the rain that is drawn. */
const AROUND = 16
/** What a map with its middle `HALF` off the eye must hold more of the roofs than one around it. */
const PULL = 0.002
/** The most strides that roofs are looked for along. What is farther apart is no one scene. */
const FARTHEST = 1 << 14

/** The least and the most that the roofs reach along x or z, and how much of them is up to a stride. */
type Axis = { from: number; to: number; upTo: Float64Array | null }
const axes: [Axis, Axis] = [
  { from: 0, to: 0, upTo: null },
  { from: 0, to: 0, upTo: null },
]

/**
 * The middle of the map along one axis: that of the roofs where it holds all of them, so that a
 * nave is dry to its far end from the square in front of it. Else the one that has the eye on it
 * and holds the most of them, and is around the eye where that makes no difference.
 */
function middleOf(eye: number, { from, to, upTo }: Axis) {
  if (!(from < to)) return eye
  if (to - from <= 2 * HALF) return (from + to) / 2
  if (!upTo) return eye
  const near = Math.min(to, Math.max(from, eye))
  const first = Math.floor(from / STRIDE)
  const held = (stride: number) => upTo[Math.min(upTo.length - 1, Math.max(0, stride - first))]!
  const [half, off] = [Math.floor(HALF / STRIDE), Math.floor((HALF - AROUND) / STRIDE)]
  const middle = Math.round(near / STRIDE)
  let [best, most] = [middle, -1]
  for (let at = middle - off; at <= middle + off; at++) {
    const share = (held(at + half) - held(at - half)) / upTo.at(-1)!
    const worth = share - (PULL * Math.abs(at - middle)) / half
    if (worth > most) [best, most] = [at, worth]
  }
  return best * STRIDE
}

function* spansOf(boxes: readonly Box3[], patches: Iterable<RoofPatch>) {
  for (const { min, max } of boxes) yield [min.x, max.x, min.z, max.z] as const
  for (const { x, z, width, depth } of patches)
    yield ([x, x + width, z, z + depth] as const).map((at) => at / CELLS_PER_METRE)
}

function measure(boxes: readonly Box3[], patches: () => Iterable<RoofPatch>) {
  for (const [i, axis] of axes.entries()) {
    axis.from = Infinity
    axis.to = -Infinity
    axis.upTo = null
    for (const span of spansOf(boxes, patches())) {
      axis.from = Math.min(axis.from, span[2 * i]!)
      axis.to = Math.max(axis.to, span[2 * i + 1]!)
    }
    if (!(axis.to - axis.from > 2 * HALF && axis.to - axis.from < FARTHEST * STRIDE)) continue
    const first = Math.floor(axis.from / STRIDE)
    const upTo = new Float64Array(Math.ceil(axis.to / STRIDE) - first + 1)
    for (const span of spansOf(boxes, patches())) {
      const [low, high] = [span[2 * i]! / STRIDE, span[2 * i + 1]! / STRIDE]
      const wide = span[3 - 2 * i]! - span[2 - 2 * i]!
      for (let at = Math.floor(low); at < high; at++)
        upTo[at - first + 1]! += (Math.min(high, at + 1) - Math.max(low, at)) * wide
    }
    for (let at = 1; at < upTo.length; at++) upTo[at]! += upTo[at - 1]!
    axis.upTo = upTo
  }
}

/** Draws the roofs around `eye`, unless they are `same` as before and the map has hardly moved. */
export function drawRainShelter(
  eye: Vector3,
  same: boolean,
  boxes: readonly Box3[],
  patches: () => Iterable<RoofPatch>,
) {
  if (!same) measure(boxes, patches)
  const at = [middleOf(eye.x, axes[0]), middleOf(eye.z, axes[1])].map(
    (v) => Math.round(v / STRIDE) * STRIDE * CELLS_PER_METRE,
  )
  if (same && middle?.[0] === at[0] && middle?.[1] === at[1]) return
  middle = [at[0]!, at[1]!]
  const [x, z] = [middle[0] - SIZE / 2, middle[1] - SIZE / 2]
  corner.value.set(x, z).divideScalar(CELLS_PER_METRE)
  heights.fill(NO_ROOF)
  /** The cells of the map from `from` to `to`, but for its edge: past that, all is open. */
  const within = (from: number, to: number, start: number) =>
    [Math.max(1, from - start), Math.min(SIZE - 2, to - start)] as const
  const raise = (cell: number, height: number) => {
    if (height > heights[cell]!) heights[cell] = height
  }
  for (const { min, max } of boxes) {
    const [x0, x1] = within(
      Math.ceil(min.x * CELLS_PER_METRE - 0.5),
      Math.floor(max.x * CELLS_PER_METRE - 0.5),
      x,
    )
    const [z0, z1] = within(
      Math.ceil(min.z * CELLS_PER_METRE - 0.5),
      Math.floor(max.z * CELLS_PER_METRE - 0.5),
      z,
    )
    for (let row = z0; row <= z1; row++)
      for (let column = x0; column <= x1; column++) raise(row * SIZE + column, max.y)
  }
  for (const patch of patches()) {
    const [x0, x1] = within(patch.x, patch.x + patch.width - 1, x)
    const [z0, z1] = within(patch.z, patch.z + patch.depth - 1, z)
    for (let row = z0; row <= z1; row++) {
      const from = (row + z - patch.z) * patch.width + x - patch.x
      for (let column = x0; column <= x1; column++)
        raise(row * SIZE + column, patch.heights[from + column]!)
    }
  }
  map.needsUpdate = true
}

/** Whether a roof is over a point of the world. */
export function isUnderRainRoof({ x, y, z }: Vector3): boolean {
  const column = Math.floor((x - corner.value.x) * CELLS_PER_METRE)
  const row = Math.floor((z - corner.value.y) * CELLS_PER_METRE)
  if (Math.min(column, row) < 0 || Math.max(column, row) >= SIZE) return false
  return heights[row * SIZE + column]! > y + SKIN
}

/** 1 under the open sky, 0 under a roof, and in between across the half metre at its edge. */
export const RAIN_SHELTER_WGSL = `
fn rainShelter(p:vec3f, corner:vec2f, roofs:texture_2d<f32>) -> f32 {
  let at = (p.xz - corner) * ${CELLS_PER_METRE}.0 - 0.5;
  let t = fract(at);
  var open = 0.0;
  for(var i = 0; i < 4; i++) {
    let o = vec2i(i % 2, i / 2);
    let w = mix(1.0 - t, t, vec2f(o));
    let cell = clamp(vec2i(floor(at)) + o, vec2i(0), vec2i(${SIZE - 1}));
    if(textureLoad(roofs, cell, 0).r < p.y + ${SKIN}){open += w.x * w.y;}
  }
  return open;
}`
/**
 * 0 for a drop at `p` that a roof has kept from falling there. `drift` is how far upwind it was a
 * metre above.
 */
export const RAIN_ALOFT_WGSL = `
fn rainAloft(p:vec3f, drift:vec2f, corner:vec2f, roofs:texture_2d<f32>) -> f32 {
  let at = (p.xz - corner) * ${CELLS_PER_METRE}.0;
  let way = drift * ${CELLS_PER_METRE}.0;
  let last = vec2i(${SIZE - 1});
  let above = textureLoad(roofs, clamp(vec2i(at), vec2i(0), last), 0).r - p.y;
  let upwind = textureLoad(roofs, clamp(vec2i(at + way * ${BLOWN}.0), vec2i(0), last), 0).r - p.y;
  let rise = clamp(max(above, upwind), 0.0, ${BLOWN}.0);
  let met = textureLoad(roofs, clamp(vec2i(at + way * rise), vec2i(0), last), 0).r - p.y;
  return select(1.0, 0.0, met > max(${SKIN}, rise - 1.0));
}`
/**
 * How much rain a gale drives onto a pane at `p` that looks along `out`: all of it from under the
 * open sky, unless that begins farther out than rain gets in, and none past a roof on the way. The
 * way climbs, and thins out towards the roof that it passes under: a pane has no line across it. It
 * ends at 16 m: a sail 200 m up keeps no storm off the glass at its foot, but the doors at the back
 * of an atrium as high, whose walls the map does not know, are dry.
 */
export const RAIN_DRIVEN_WGSL = `
fn rainDriven(p:vec3f, out:vec2f, corner:vec2f, roofs:texture_2d<f32>) -> f32 {
  var open = 1.0;
  for(var i = 0; i < 10; i++) {
    let far = f32(i) * max(1.0, f32(i) / 5.0);
    let cell = vec2i((p.xz + out * (far + 0.35) - corner) * ${CELLS_PER_METRE}.0);
    let roof = textureLoad(roofs, clamp(cell, vec2i(0), vec2i(${SIZE - 1})), 0).r - p.y;
    if(roof < 0.2){return open;}
    open = min(open, smoothstep(0.0, 0.5, roof - ${GALE} * far));
    if(open <= 0.0){return 0.0;}
  }
  return 0.0;
}`
type Roofed = (inputs: object) => Node<'float'>
const shelter = wgslFn(RAIN_SHELTER_WGSL) as unknown as Roofed
const aloft = wgslFn(RAIN_ALOFT_WGSL) as unknown as Roofed
const driven = wgslFn(RAIN_DRIVEN_WGSL) as unknown as Roofed

/** How open the sky is straight above the surface at `p`. */
export const rainShelterNode = (p: Node<'vec3'>) => shelter({ p, corner, roofs: texture(map) })
/** 0 for a drop at `p` that a roof has stopped. `fall` is the way that the rain comes down. */
export const rainAloftNode = (p: Node<'vec3'>, fall: readonly [number, number, number]) =>
  aloft({ p, drift: vec2(fall[0] / fall[1], fall[2] / fall[1]), corner, roofs: texture(map) })
/** How much of the rain a gale drives onto a pane at `p` that looks along `out`, on the plan. */
export const rainDrivenNode = (p: Node<'vec3'>, out: Node<'vec2'>) =>
  driven({ p, out, corner, roofs: texture(map) })
