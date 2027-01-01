import {
  dot,
  Fn,
  float,
  getNormalFromDepth,
  getViewPosition,
  If,
  int,
  ivec2,
  Loop,
  mix,
  screenUV,
  select,
  textureSize,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { Node, TextureNode } from 'three/webgpu'

type Float = Node<'float'>
type Vec2 = Node<'vec2'>
type Vec3 = Node<'vec3'>

/** Texels averaged each way: the noise of the GTAO repeats after five. */
const SPAN = 5
/** Share of the wide AO in what is kept. */
const BROAD = 0.48
/** Cosine between two normals above which they are one surface. */
const SAME_SURFACE = 0.65

const sizeOf = (map: TextureNode) => vec2(textureSize(map as never) as unknown as Node<'uvec2'>)
/** The texel of an image of `size` nearest to `at`, which may lie outside it. */
const within = (at: Vec2, size: Vec2) => ivec2(at.max(0).min(size.sub(1)))

/** A unit normal on two channels, which filter linearly. It never points straight away. */
const encodeNormal = (n: Vec3): Vec2 => n.xy.div(n.z.add(1).mul(2).max(1e-6).sqrt())
const decodeNormal = (encoded: Vec2): Vec3 => {
  const square = dot(encoded, encoded).clamp()
  return vec3(encoded.mul(square.oneMinus().sqrt().mul(2)), square.mul(-2).add(1))
}

/** A normal from depth faces the eye. That of a face seen from behind does not. */
const sameNormal = (stored: Vec2, normal: Vec3) =>
  dot(decodeNormal(stored), normal).abs().greaterThan(SAME_SURFACE)

type AoHistoryInputs = {
  depth: TextureNode
  near: TextureNode
  broad: TextureNode
  /** Where this pixel lies in `broad`, which may be a frame older, and whether it lies there. */
  broadUv: Vec2
  broadKnown: Node<'bool'>
  /** 1 where depth is too coarse for AO. */
  fade: Float
  inverse: Node<'mat4'>
  perspective: boolean
  /** View normal to keep instead of the one of the depth surface. */
  authored: Vec3 | null
}

/**
 * One half-resolution texel of what a frame keeps for the next: vec4(AO, view z, encoded normal).
 *
 * The GTAO takes few samples and shows as grain, and it starts from the nearest of the four depth
 * texels under it: along an outline that is another surface. So a texel averages those around it
 * that lie on its own plane, all of whose depth does.
 */
export function aoHistoryTexel({
  depth,
  near,
  broad,
  broadUv,
  broadKnown,
  fade,
  inverse,
  perspective,
  authored,
}: AoHistoryInputs): Node<'vec4'> {
  return Fn(() => {
    const full = sizeOf(depth).toVar()
    const low = sizeOf(near).toVar()
    const cell = screenUV.mul(low).floor().toVar()
    const point = (texel: Vec2) => {
      const inside = within(texel, full).toVar()
      return getViewPosition(vec2(inside).add(0.5).div(full), depth.load(inside).r, inverse)
    }
    /** The first of the four depth texels under a half-resolution one. */
    const under = (texel: Node<'ivec2'>) => vec2(texel).add(0.5).div(low).mul(full).sub(0.5).floor()

    const normal = getNormalFromDepth(screenUV, depth, inverse).toVar()
    const own = screenUV.mul(full).floor().toVar()
    const plane = dot(normal, point(own)).toVar()
    const raw = depth.load(ivec2(own)).r.toVar()
    const eye = getViewPosition(screenUV, raw, inverse).toVar()
    const beside = getViewPosition(screenUV.add(vec2(float(1).div(full.x), 0)), raw, inverse)
    const tolerance = beside.x.sub(eye.x).abs().mul(1.5).add(0.0015).toVar()

    const sum = vec3(0).toVar()
    const broadCell = broadUv.mul(low).floor().toVar()
    Loop({ start: int(0), end: int(SPAN * SPAN), type: 'int', condition: '<' }, ({ i }) => {
      const shift = vec2(ivec2(i.mod(SPAN), i.div(SPAN)))
        .sub((SPAN - 1) / 2)
        .toVar()
      const tap = within(cell.add(shift), low).toVar()
      const first = under(tap).toVar()
      const gap = dot(normal, point(first))
        .sub(plane)
        .abs()
        .max(
          dot(normal, point(first.add(1)))
            .sub(plane)
            .abs(),
        )
        .div(tolerance)
        .toVar()
      const weight = gap.mul(gap).oneMinus().max(0)
      const wide = broad.load(within(broadCell.add(shift), low)).r
      sum.addAssign(vec3(near.load(tap).r, wide, 1).mul(weight))
    })
    const total = sum.z.max(1e-4)
    const wide = select(broadKnown, sum.y.div(total), float(1))
    const visibility = select(
      sum.z.greaterThan(1e-3),
      sum.x.div(total).mul(mix(float(1), wide, BROAD)),
      float(1),
    )
    // The depth texel is up to half a texel beside this one: on a floor seen at a low angle, its
    // depth is centimetres off. What is kept is where the ray through this texel meets the plane.
    const way = perspective ? eye : vec3(0, 0, 1)
    const facing = dot(normal, way).toVar()
    const steps = plane.sub(dot(normal, eye)).div(select(facing.abs().lessThan(1e-5), 1, facing))
    const limit = eye.z.abs().mul(0.02)
    const z = eye.z.add(way.z.mul(steps).clamp(limit.negate(), limit))
    return vec4(mix(visibility, float(1), fade), z, encodeNormal(authored ?? normal))
  })()
}

type HistoryReceiver = {
  uv: Vec2
  /** View-space position and unit normal, in the frame the history holds. */
  position: Vec3
  normal: Vec3
}

/** Whether a filtered sample of the history is of the receiver. Along an outline it is of two. */
export function historyMatch(texel: Node<'vec4'>, { position, normal }: HistoryReceiver) {
  const depth = texel.g.sub(position.z).abs().lessThan(position.z.abs().mul(0.01).max(0.015))
  return { depth, normal: sameNormal(texel.ba, normal) }
}

/** The AO of the receiver from the texels around it that are of its own plane. Without one, no AO. */
function gatherHistoryAo(
  history: TextureNode,
  projection: Node<'mat4'>,
  { uv, position, normal }: HistoryReceiver,
): Float {
  const size = sizeOf(history).toVar()
  const centre = uv.mul(size).toVar()
  const scale = vec2(projection.mul(vec4(1, 0, 0, 0)).x, projection.mul(vec4(0, 1, 0, 0)).y).toVar()
  const parallel = projection.mul(vec4(0, 0, 0, 1)).w.greaterThan(0.5)
  const tolerance = position.z.abs().mul(0.005).max(0.012).toVar()
  const sum = vec2(0).toVar()
  Loop({ start: int(0), end: int(9), type: 'int', condition: '<' }, ({ i }) => {
    const texel = within(
      centre
        .floor()
        .add(vec2(ivec2(i.mod(3), i.div(3))))
        .sub(1),
      size,
    ).toVar()
    const stored = history.load(texel).toVar()
    const offset = vec2(texel).add(0.5).sub(centre).toVar()
    // From one texel to the next the ray turns by this much, in view space at a depth of 1.
    const turn = offset.div(size).mul(vec2(2, -2)).div(scale).toVar()
    const reach = stored.g.div(position.z)
    const at = select(
      parallel,
      vec3(position.xy.add(turn), stored.g),
      vec3(position.xy.mul(reach).sub(turn.mul(stored.g)), stored.g),
    )
    const weight = select(
      dot(normal, at.sub(position)).abs().lessThan(tolerance).and(sameNormal(stored.ba, normal)),
      float(1).div(dot(offset, offset).add(0.05)),
      float(0),
    )
    sum.addAssign(vec2(stored.r, 1).mul(weight))
  })
  return select(sum.y.greaterThan(0), sum.x.div(sum.y.max(1e-4)), float(1))
}

/**
 * The AO a surface reads back: the filtered sample where all of it is of that surface, and along an
 * outline only the texels that are. The sample would draw a halo there, and no AO a bright rim.
 * `known` tells whether the last frame shows the receiver at all.
 */
export function readHistoryAo(
  sampled: TextureNode<'vec4'>,
  known: Node<'bool'>,
  projection: Node<'mat4'>,
  receiver: HistoryReceiver,
): Float {
  return Fn(() => {
    const { depth, normal } = historyMatch(sampled, receiver)
    const visibility = float(1).toVar()
    If(known, () => {
      visibility.assign(sampled.r)
      If(depth.and(normal).not(), () => {
        visibility.assign(gatherHistoryAo(sampled, projection, receiver))
      })
    })
    return visibility
  })()
}

/**
 * What the light bounced between the surfaces of a crease gives back of the AO on it, per channel,
 * as a gain on the occluded light (Jimenez et al. 2016). AO alone takes white for black: the inside
 * of a porcelain bath lights itself, a dark floor does not.
 */
export function creaseBounce(visibility: Float, albedo: Vec3): Vec3 {
  const a = albedo.mul(2.0404).sub(0.3324)
  const b = albedo.mul(-4.7951).add(0.6417)
  const c = albedo.mul(2.7552).add(0.6903)
  return a.mul(visibility).add(b).mul(visibility).add(c).max(1)
}
