import {
  clearcoat,
  clearcoatNormalView,
  clearcoatRoughness,
  dot,
  Fn,
  float,
  mix,
  positionViewDirection,
  roughness,
  smoothstep,
  specularColorBlended,
  vec3,
} from 'three/tsl'
import type { Node, NodeBuilder } from 'three/webgpu'

/** r187 fixes the coat to a dielectric with an index of 1.5. */
const COAT_F0 = 0.04
/** Luma of F0 over which a surface becomes a metal. No gem, however clear, reaches the first. */
export const METAL_F0 = [0.17, 0.25] as const
const LUMA = vec3(0.2126, 0.7152, 0.0722)

function isCoated({ material }: NodeBuilder) {
  return (material as { useClearcoat?: boolean }).useClearcoat === true
}

/**
 * The Ultra trace follows one specular lobe per pixel. On a coated material that is the coat's,
 * joined by as much of the base as is about equally smooth: the glaze and the body of a tile both
 * mirror the window, the brushed metal under a car's lacquer does not.
 */
function coatedLobe() {
  const rough = mix(roughness, roughness.min(clearcoatRoughness), clearcoat)
  const baseShare = smoothstep(0.1, 0.35, roughness.sub(rough)).oneMinus()
  return { rough, baseShare }
}

export const glossyRoughness = Fn((builder: NodeBuilder) =>
  (isCoated(builder) ? coatedLobe().rough : roughness).clamp(0, 1),
)

/** Schlick F0 of the traced lobe. The base is seen through what the coat lets through. */
function lobeF0(builder: NodeBuilder): Node<'vec3'> {
  const base = specularColorBlended.rgb
  if (!isCoated(builder)) return base
  const coat = clearcoat.mul(COAT_F0)
  return vec3(coat).add(base.mul(coat.oneMinus()).mul(coatedLobe().baseShare))
}

/** Scalar F0 of the traced lobe: the attachments have no room for its hue. */
export const glossyF0 = Fn((builder: NodeBuilder) => dot(lobeF0(builder), LUMA))

/**
 * The indirect specular in the beauty image that the trace of the same lobe replaces. On a metal it
 * keeps the level but takes the hue of F0, which the trace has no other way to know: brass mirrors a
 * window in gold.
 */
export function glossyIndirect(builder: NodeBuilder, base: Node<'vec3'>): Node<'vec3'> {
  const light = lobeIndirect(builder, base).toVar()
  const f0 = lobeF0(builder).toVar()
  const level = dot(f0, LUMA)
  const tinted = f0.mul(dot(light, LUMA)).div(level.max(1e-4))
  return mix(light, tinted, smoothstep(METAL_F0[0], METAL_F0[1], level))
}

/**
 * What `glossyIndirect` stored of a reflection, in the hue in which it was `drawn` in the beauty
 * image: the light to take off when the reflection goes.
 */
export const OWN_REFLECTION_WGSL = `
fn ownReflection(stored:vec3f, drawn:vec3f, f0:f32) -> vec3f {
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let share = min(1.0, dot(stored, luma) / max(dot(drawn, luma), 1e-6));
  return mix(stored, drawn * share, smoothstep(${METAL_F0[0]}, ${METAL_F0[1]}, f0));
}`

function lobeIndirect(builder: NodeBuilder, base: Node<'vec3'>): Node<'vec3'> {
  if (!isCoated(builder)) return base
  const { lightingModel } = builder.context as {
    lightingModel: { clearcoatSpecularIndirect: Node<'vec3'> }
  }
  // `PhysicalLightingModel.finish` has already dimmed the base by the coat's Fresnel term.
  const facing = clearcoatNormalView.dot(positionViewDirection).clamp()
  const fresnel = float(1 - COAT_F0)
    .mul(facing.oneMinus().pow(5))
    .add(COAT_F0)
  return base
    .mul(clearcoat.mul(fresnel).oneMinus())
    .mul(coatedLobe().baseShare)
    .add(lightingModel.clearcoatSpecularIndirect.mul(clearcoat))
}
