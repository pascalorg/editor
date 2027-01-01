import { alphaT, anisotropyB, anisotropyT, cameraWorldMatrix, dot, max } from 'three/tsl'
import type { Node, NodeBuilder } from 'three/webgpu'
import { lampLobe } from './lamp-near-field'

type Float = Node<'float'>
type Vec3 = Node<'vec3'>

/** `lampLobe` with its own roughness along and across the brushing. Equal ones give it back. */
export function brushedLobe(
  [normal, along, across]: [Vec3, Vec3, Vec3],
  view: Vec3,
  toLamp: Vec3,
  wide: Float,
  narrow: Float,
) {
  const h = toLamp.add(view)
  const half = h.div(max(dot(h, h).sqrt(), 1e-4))
  const slope = (axis: Vec3, a: Float) => dot(axis, half).div(a).pow(2)
  const a2 = wide.mul(narrow)
  const facing = max(dot(normal, half), 0)
  const denom = slope(along, wide).add(slope(across, narrow)).add(facing.mul(facing)).mul(a2)
  const ndf = a2.div(max(denom.mul(denom).mul(Math.PI), 1e-4))
  return ndf.mul(max(dot(normal, toLamp), 0)).div(wide.add(narrow).add(1))
}

/**
 * The highlight of a lamp on the surface being shaded, by the direction to the lamp. Brushed metal
 * draws it out into a gleam on Ultra, the only tier with a reflection attachment.
 */
export function lampHighlight(
  builder: NodeBuilder | undefined,
  normal: Vec3,
  view: Vec3,
  a: Float,
): (toLamp: Vec3) => Float {
  const material = builder?.material as { useAnisotropy?: boolean } | undefined
  if (!material?.useAnisotropy || !builder?.renderer.getMRT()?.has('reflection'))
    return (toLamp) => lampLobe(normal, view, toLamp, a)
  const world = (axis: Vec3) => axis.transformDirection(cameraWorldMatrix).toVar()
  const frame: [Vec3, Vec3, Vec3] = [normal, world(anisotropyT), world(anisotropyB)]
  const wide = alphaT.max(a).toVar()
  return (toLamp) => brushedLobe(frame, view, toLamp, wide, a)
}
