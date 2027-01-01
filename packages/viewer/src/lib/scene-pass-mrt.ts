import { Layers, MaterialBlending, NoBlending } from 'three'
import {
  cameraProjectionMatrix,
  context,
  diffuseColor,
  Fn,
  float,
  int,
  ivec2,
  mix,
  modelViewProjection,
  mrt,
  positionView,
  renderGroup,
  screenUV,
  texture,
  uniform,
  vec2,
  vec4,
} from 'three/tsl'
import {
  BlendMode,
  type MRTNode,
  type Node,
  type NodeBuilder,
  type PassNode,
  type TextureNode,
} from 'three/webgpu'
import { insideReflectionCapture } from './daylight/reflection-capture'
import { isHighlight } from './editor-highlight'
import { importedUnlitMaterial } from './gltf-unlit'
import { type LayerPassIndex, LayerPassNode } from './layer-pass'
import { LAMP_GLOW_LAYER } from './layers'

const materialBlend = new BlendMode(MaterialBlending)

/**
 * A sprite's own outputs. r187 builds a draw's blending from the MRT of the pass alone
 * (`WebGPUPipelineUtils`) and ignores the blend modes of a material's `mrtNode`. Alpha 0 here
 * therefore only spares the attachments the pass blends ({@link scenePassMrt}); the others are
 * overwritten, see {@link overwritesAttachments}.
 */
export function spritePassThroughMrt(outputs: Parameters<typeof mrt>[0]) {
  return mrt(outputs)
}

/**
 * Whether a pass has attachments that every draw overwrites, whatever its blending and alpha
 * (`reflection`, `surface`, `keyRG`, `velocity`). An additive sprite must not draw there: Ultra's
 * GI, AO and reflections would stop at the outline of its disc.
 */
export function overwritesAttachments(target: MRTNode | null): boolean {
  if (!target) return false
  return Object.keys(target.outputNodes).some(
    (name) => target.getBlendMode(name).blending === NoBlending,
  )
}

type LampGlowContext = { lampGlowSceneDepth?: TextureNode }

/** The lamp halos over a beauty pass that cannot hold them, to be added to its resolved colour. */
export class LampGlowPass extends LayerPassNode {
  constructor(index: LayerPassIndex, beauty: PassNode) {
    super(index, beauty.camera, LAMP_GLOW_LAYER, beauty)
    const layers = new Layers()
    layers.set(LAMP_GLOW_LAYER)
    this.setLayers(layers)
    this.contextNode = context({ lampGlowSceneDepth: texture(beauty.getTexture('depth')) })
  }
}

const inReflection = uniform(0)
  .setGroup(renderGroup)
  .onRenderUpdate(() => (insideReflectionCapture() ? 1 : 0))

/**
 * Where a halo's quad goes: off screen, every corner on one point behind the far plane, in a pass
 * whose attachments it would overwrite; {@link LampGlowPass} draws it there. Any other pass (mirror,
 * capture, direct draw) blends it in place under the hardware depth test. Three keys programs by the
 * pass's MRT, so each branch is a program of its own. A reflection has the MRT of the view, and only
 * its colour is read.
 */
export const lampGlowClip = Fn(({ renderer }: NodeBuilder) =>
  overwritesAttachments(renderer.getMRT())
    ? mix(vec4(0, 0, 2, 1), vec4(modelViewProjection as Node<'vec4'>), inReflection)
    : modelViewProjection,
)

/** 0 where the scene hides a halo in {@link LampGlowPass}, whose own depth buffer is empty. */
export const lampGlowVisibility = Fn((builder: NodeBuilder) => {
  const depth = (builder.context as LampGlowContext).lampGlowSceneDepth
  if (!depth) return float(1)
  const size = vec2(depth.size(int(0)) as unknown as Node<'uvec2'>)
  const pixel = ivec2(screenUV.mul(size).clamp(vec2(0), size.sub(1)))
  const scene = depth.load(pixel) as unknown as Node<'float'>
  const clip = cameraProjectionMatrix.mul(vec4(positionView, 1))
  const own = clip.z.div(clip.w)
  const hidden = builder.renderer.reversedDepthBuffer ? own.lessThan(scene) : own.greaterThan(scene)
  return hidden.select(float(0), float(1))
})

/**
 * Per-pixel weights. R: screen-space AO/GI applies (unlit assets already contain their lighting
 * and must not be lit again). G: the pixel feeds the bloom (not editor highlights, see `markHighlight`).
 */
export function sceneLightingMask() {
  const weight = uniform(1).onObjectUpdate(({ material }) =>
    importedUnlitMaterial(material) ? 0 : 1,
  )
  const bloomWeight = uniform(1).onObjectUpdate(({ material }) => (isHighlight(material) ? 0 : 1))
  ;(
    weight as unknown as { isPascalMaterialInvariantUniform?: boolean }
  ).isPascalMaterialInvariantUniform = true
  ;(
    bloomWeight as unknown as { isPascalMaterialInvariantUniform?: boolean }
  ).isPascalMaterialInvariantUniform = true
  return vec4(weight, bloomWeight, 0, diffuseColor.a)
}

/**
 * The scene pass's attachments. three blends `output` by the material and leaves every other
 * attachment unblended, so a transparent draw overwrites the whole of what it covers in the normals
 * and the diffuse colour, however faint it is: a dust sprite's square was inked as an edge. With the
 * material's blending on them, a draw that writes alpha 0 there (the dust's `mrtNode`) leaves them
 * as they are, and an opaque draw, which has no blending, still overwrites.
 */
export function scenePassMrt(outputs: Parameters<typeof mrt>[0]) {
  return mrt(outputs)
    .setBlendMode('diffuseColor', materialBlend)
    .setBlendMode('normal', materialBlend)
    .setBlendMode('lighting', materialBlend)
    .setBlendMode('bloomMask', materialBlend)
}
