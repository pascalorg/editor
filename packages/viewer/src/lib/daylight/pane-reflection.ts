import type { Material } from 'three'
import {
  abs,
  cameraPosition,
  clamp,
  dot,
  float,
  materialOpacity,
  max,
  normalize,
  normalWorld,
  output,
  positionWorld,
  pow,
  property,
  vec3,
  vec4,
} from 'three/tsl'
import type { MeshStandardNodeMaterial, Node } from 'three/webgpu'
import { frostedEmission } from './backlit-pane'
import { mirrorRadianceNode } from './facade-glass'

/** Three's own sum of everything the surface mirrors: sky, rooms, sun and lamps. */
const mirrored = property('vec3', 'totalSpecular') as unknown as Node<'vec3'>
/** What one face of a pane mirrors head-on, three's F0 for a dielectric. */
const FACE_F0 = 0.04
/** What a whole pane of a window does: the hooks give it this F0, for both of its faces. */
const WINDOW_F0 = 0.1
/** Glass outdoors is never quite clean, nor quite clear: this much daylight stays in it. */
const BODY = [0.8, 0.9, 0.88] as const
/** An alpha this thin belongs to a pane that is fading out: its reflection goes with it. */
const THINNEST = 0.02

/**
 * What blending would take from a reflection, to add to the pane's own colour. A surface mirrors
 * light however clear it is, but the blend multiplies all of it by `alpha`, a few hundredths on clear
 * glass. With this, `alpha × colour` holds the whole reflection. Nothing is left to add on a closed pane.
 */
export function blendedReflectionNode(specular: Node<'vec3'>, alpha: Node<'float'>): Node<'vec3'> {
  return mirrorRadianceNode(specular).mul(alpha.oneMinus().div(max(alpha, THINNEST)))
}

/**
 * How much more two reflecting layers mirror than one whose F0 is `f0`, at a Schlick `fresnel` of 0
 * head-on to 1 at a glance. Light also bounces between them, so they never mirror more than all of it.
 */
export function twoLayersNode(f0: number, fresnel: Node<'float'>): Node<'float'> {
  return float(2).div(fresnel.mul(1 - f0).add(1 + f0))
}

const schlick = () =>
  pow(
    clamp(float(1).sub(abs(dot(normalWorld, normalize(cameraPosition.sub(positionWorld))))), 0, 1),
    5,
  )

/**
 * The same for the pane being shaded, whose alpha already holds any rain on it. The blend takes
 * premultiplied colour as it is, and three has multiplied `output` by then: so must this be.
 */
function paneReflectionNode(material: Material, f0: number, fresnel: Node<'float'>) {
  const added = blendedReflectionNode(mirrored, output.a).mul(twoLayersNode(f0, fresnel))
  return material.premultipliedAlpha ? added.mul(output.a) : added
}

/** For a window, which is double glazed. */
export const windowReflectionNode = (material: Material) =>
  paneReflectionNode(material, WINDOW_F0, schlick())

/**
 * Glass that is no window (balustrades, vitrines, glass tables, partitions, vehicle glazing):
 * neutralizes the library's `#87ceeb` placeholder tint and avoids exterior distance hazing,
 * back-face opacity blow-up, and exterior night-window emissive glow. It mirrors what stands around
 * it: the sky outdoors, the room indoors.
 */
export function tunedInteriorGlassNodes(material: MeshStandardNodeMaterial, custom: boolean) {
  const fresnel = schlick()
  const reflection = paneReflectionNode(material, FACE_F0, fresnel)
  if (custom) {
    const frosted = (material.roughness ?? 0.1) > 0.25
    return {
      opacityNode: clamp(clamp(materialOpacity, 0.04, 1).add(fresnel.mul(0.22)), 0, 0.92),
      ...(frosted
        ? { emissiveNode: frostedEmission(material) }
        : { outputNode: material.outputNode ?? vec4(output.rgb.add(reflection), output.a) }),
    }
  }
  return {
    colorNode: vec3(...BODY),
    roughnessNode: float(0.04),
    metalnessNode: float(0),
    opacityNode: clamp(float(0.06).add(fresnel.mul(0.32)), 0, 0.42),
    outputNode: material.outputNode ?? vec4(output.rgb.add(reflection), output.a),
  }
}
