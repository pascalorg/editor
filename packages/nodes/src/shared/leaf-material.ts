import { diffuseColor, float, normalView, positionViewDirection, vec3 } from 'three/tsl'
import { MeshStandardNodeMaterial, type Node, type NodeBuilder } from 'three/webgpu'

/** Chlorophyll absorbs red and blue again on the way through, so a lit-through leaf turns lime. */
const TRANSMITTED = [1.02, 1.16, 0.4] as const

/** How fast a thin leaf loses the sun's glint as the light turns from behind the eye to glancing. */
const GLANCING_LOSS = 1.6

type LightInput = {
  lightDirection: Node<'vec3'>
  lightColor: Node<'vec3'>
  reflectedLight: { directDiffuse: Node<'vec3'>; directSpecular: Node<'vec3'> }
}
type LightingModel = { direct: (input: LightInput, builder: NodeBuilder) => void }
type LitMaterial = { setupLightingModel: (builder: NodeBuilder) => LightingModel }

export type LeafLight = {
  /** 1 on a thin leaf, 0 on wood; needles and stalks sit between. */
  thinness: Node<'float'>
}

/**
 * Lets sunlight through a two-sided standard material. It adds one diffuse lobe on the far side of
 * the leaf to every direct light: no thickness map, no extra pass, no extra sampler, and still a
 * plain `MeshStandardNodeMaterial` to whatever batches or patches that class.
 */
export function lightThroughLeaves(
  material: MeshStandardNodeMaterial,
  { thinness }: LeafLight,
): void {
  const lit = material as unknown as LitMaterial
  // Read at build time: a renderer may have patched the prototype after this material was made.
  const base = () => MeshStandardNodeMaterial.prototype as unknown as LitMaterial
  lit.setupLightingModel = (builder) => {
    const model = base().setupLightingModel.call(material, builder)
    const reflect = model.direct
    model.direct = function (input, current) {
      const { lightDirection, lightColor, reflectedLight } = input
      const shineBefore = reflectedLight.directSpecular.toVar()
      reflect.call(this, input, current)
      // Fresnel turns a flat card seen against the sun into a white mirror; a body of small
      // curved leaves scatters that glancing light instead.
      const halfway = lightDirection.add(positionViewDirection).normalize()
      const glancing = positionViewDirection.dot(halfway).saturate().oneMinus()
      const kept = glancing.mul(GLANCING_LOSS).min(1).mul(thinness).oneMinus()
      reflectedLight.directSpecular.assign(
        shineBefore.add(reflectedLight.directSpecular.sub(shineBefore).mul(kept)),
      )
      const facing = normalView.dot(lightDirection)
      // A card stands for many leaves at many angles, so light fades across the terminator.
      const behind = float(0.18).sub(facing).div(1.18).saturate()
      const towardSun = positionViewDirection.dot(lightDirection).negate().saturate()
      const glow = behind.mul(towardSun.pow(5).mul(0.55).add(0.62))
      const colour = diffuseColor.rgb.mul(vec3(...TRANSMITTED)).min(0.6)
      reflectedLight.directDiffuse.addAssign(
        lightColor.mul(colour).mul(glow.div(Math.PI)).mul(thinness),
      )
    }
    return model
  }
  // A standard material draws no coat. The daylight shadow filter skips every fragment that faces
  // away from the light unless the material declares a second lobe with its own normal: this one.
  Object.assign(material, {
    clearcoatNode: float(1),
    clearcoatNormalNode: normalView.negate(),
  })
}
