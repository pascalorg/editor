import {
  alphaT,
  anisotropyB,
  anisotropyT,
  cameraPosition,
  cameraWorldMatrix,
  clamp,
  D_GGX_Anisotropic,
  dot,
  Fn,
  float,
  If,
  max,
  mix,
  normalize,
  normalWorld,
  positionWorld,
  roughness,
  select,
  smoothstep,
  specularColorBlended,
  specularF90,
  vec3,
} from 'three/tsl'
import type { Node, NodeBuilder } from 'three/webgpu'
import { LAMP_MIN_D2, softClampLight } from './lamp-near-field'
import { daylightUniforms } from './runtime'

type Float = Node<'float'>
type Vec3 = Node<'vec3'>
type Vec4 = Node<'vec4'>

/** Half the size of a practical lamp, in m: it widens its image on what stands close to it. */
const LAMP_RADIUS = 0.06
/** Highlights fade over these roughnesses, where they are as wide as the diffuse light. */
const SATIN = [0.5, 0.7] as const
const HIGHLIGHT_MAX = 5

/** An exterior lamp from a point within its reach. */
export type ExteriorLamp = {
  /** Unit direction to the lamp, and how far it is. */
  toward: Vec3
  distance: Float
  /** Its light at that distance, and the share of it within its cone. */
  light: Vec3
  cone: Float
  /** Cosine at the edge of its cone, under -1.5 for a lamp that shines all round. */
  edge: Float
}

/** Calls `visit` with the lamp of three texels where its light reaches `P`. */
export function readExteriorLamp(
  P: Vec3,
  texel: (index: 0 | 1 | 2) => Vec4,
  visit: (lamp: ExteriorLamp) => void,
) {
  const a = texel(0)
  const L = a.xyz.sub(P)
  const d2 = dot(L, L)
  // Beyond its reach a lamp adds nothing (its window falls to zero there): skip the rest.
  If(d2.lessThan(a.w.mul(a.w)), () => {
    const c = texel(1)
    const s = texel(2)
    const distance = d2.sqrt().max(1e-6)
    const win = clamp(float(1).sub(distance.div(a.w).pow(4)), 0, 1).pow(2)
    const toward = L.div(distance)
    visit({
      toward,
      distance,
      light: c.xyz.mul(win.div(max(d2, LAMP_MIN_D2))),
      // Spotlights keep their cone (soft edge = the penumbra); omni lamps pass everywhere.
      cone: smoothstep(s.w, c.w, dot(toward.negate(), s.xyz)),
      edge: s.w,
    })
  })
}

/** Irradiance of a lamp on a surface facing `normal`. */
export function exteriorDiffuse({ toward, light, cone, edge }: ExteriorLamp, normal: Vec3) {
  // Spots shade plainly (N·L), as the scene's lights do: a sconce's own wall, edge-on and
  // close, stays nearly dark. Omni lamps keep a little wrap (tightened on Ultra night to
  // prevent back-face glow through thin walls/slabs).
  const omniWrap = mix(float(0.25), float(0), daylightUniforms.ultraNightGlow)
  const wrap = select(edge.lessThan(-1.5), omniWrap, float(0))
  const facing = dot(normal, toward).mul(float(1).sub(wrap)).add(wrap)
  return light.mul(max(facing, 0)).mul(cone)
}

export type Polish = {
  normal: Vec3
  view: Vec3
  /** Directions along and across the brushing. A round highlight needs none. */
  axes?: readonly [Vec3, Vec3]
  /** Squared roughness along and across it. */
  wide: Float
  narrow: Float
  f0: Vec3
  f90: Float
}

/**
 * GGX with height-correlated Smith visibility and Schlick's Fresnel, times N·L: the radiance a
 * surface sends to `view` for a unit of light from `toward`. `spread` widens the lobe, which then
 * peaks lower: a lamp of some size gives no more light than a point.
 */
export function polishedLobe(
  { normal, view, axes, wide, narrow, f0, f90 }: Polish,
  toward: Vec3,
  spread: Float,
): Vec3 {
  const alphaB = narrow.add(spread).min(1)
  const alphaAlong = axes ? wide.add(spread).min(1) : alphaB
  const half = normalize(toward.add(view))
  const facing = (v: Vec3) => dot(normal, v).clamp()
  const [NL, NV, NH] = [facing(toward), facing(view), facing(half)]
  /** A direction along the axes. Round lobes only need its length in the plane of the surface. */
  const across = (v: Vec3, cos: Float): [Float, Float] =>
    axes ? [dot(axes[0], v), dot(axes[1], v)] : [cos.mul(cos).oneMinus().max(0).sqrt(), float(0)]
  const lambda = (v: Vec3, cos: Float) => {
    const [t, b] = across(v, cos)
    return vec3(alphaAlong.mul(t), alphaB.mul(b), cos).length()
  }
  const [dotTH, dotBH] = across(half, NH)
  const slopes = { alphaT: alphaAlong, alphaB, dotNH: NH, dotTH, dotBH }
  const D = D_GGX_Anisotropic(slopes) as unknown as Float
  const V = float(0.5).div(
    NL.mul(lambda(view, NV))
      .add(NV.mul(lambda(toward, NL)))
      .max(1e-6),
  )
  const F = mix(f0, vec3(f90), dot(view, half).clamp().oneMinus().pow(5))
  return F.mul(D.mul(V).mul(NL))
}

/** Only Ultra has a reflection attachment. Glass mirrors the lamps by its own means. */
export const mirrorsLamps = ({ material, renderer }: NodeBuilder) =>
  !material.transparent && Boolean(renderer.getMRT()?.has('reflection'))

/**
 * What the lamps of an open hall or a terrace draw on the polished surface being shaded. Their light
 * is otherwise all diffuse there, and metal, which has no diffuse colour, looks like clay in it.
 */
export function exteriorHighlight(
  { material }: NodeBuilder,
  eachLamp: (P: Vec3, visit: (lamp: ExteriorLamp) => void) => void,
): Vec3 {
  return Fn(() => {
    const out = vec3(0).toVar()
    const P = positionWorld.toVar()
    const normal = normalWorld.toVar()
    const share = smoothstep(...SATIN, roughness)
      .oneMinus()
      .toVar()
    If(share.greaterThan(0), () => {
      const narrow = roughness.max(0.045).pow2().toVar()
      const world = (axis: Vec3) => axis.transformDirection(cameraWorldMatrix).toVar()
      const brushed = (material as { useAnisotropy?: boolean }).useAnisotropy
      const polish: Polish = {
        normal,
        view: normalize(cameraPosition.sub(P)).toVar(),
        axes: brushed ? [world(anisotropyT), world(anisotropyB)] : undefined,
        wide: brushed ? alphaT.max(narrow).toVar() : narrow,
        narrow,
        f0: specularColorBlended as unknown as Vec3,
        f90: specularF90,
      }
      eachLamp(P, ({ toward, distance, light, cone }) => {
        const spread = float(LAMP_RADIUS / 2).div(distance)
        out.addAssign(light.mul(cone).mul(polishedLobe(polish, toward, spread)))
      })
      out.assign(softClampLight(out, HIGHLIGHT_MAX).mul(share))
    })
    return out
  })()
}
