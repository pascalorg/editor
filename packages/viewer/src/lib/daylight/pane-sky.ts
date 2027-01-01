import { cameraPosition, float, pmremTexture, positionWorld, smoothstep } from 'three/tsl'
import type { MeshStandardNodeMaterial, Node, NodeBuilder } from 'three/webgpu'
import {
  classifyDaylightGlass,
  OPENING_GLASS_MIRROR_END_M,
  OPENING_GLASS_MIRROR_START_M,
} from './material-hooks'
import { ENV_INTENSITY } from './photometry'
import { daylightUniforms } from './runtime'
import { raisedSkyDirection } from './window-radiance'

type SkyTexture = Parameters<typeof pmremTexture>[0]

/** 1 on a pane near enough to be seen through, 0 once distance has made a mirror of it. */
const clearShare = () =>
  smoothstep(
    OPENING_GLASS_MIRROR_START_M,
    OPENING_GLASS_MIRROR_END_M,
    cameraPosition.sub(positionWorld).length(),
  ).oneMinus()

/** Where a pane `near` enough looks up the sky, for a reflection that leaves it along `direction`. */
export const paneSkyDirection = (direction: Node<'vec3'>, near: Node<'float'>) =>
  raisedSkyDirection(direction, near.mul(daylightUniforms.ultraSkySpread))

/**
 * How bright that sky is. An Ultra day dims the light that the sky sheds, to model the rooms, but the
 * sky in the picture keeps its own brightness, and glass mirrors that one. Lightning adds to both.
 */
export const paneSkyGain = (near: Node<'float'>) =>
  near.mix(daylightUniforms.ultraSkyScale, daylightUniforms.ultraSkyScale.max(1))

/** The sky as a material's environment: the light it sheds, or on smooth glass its picture. */
export function skyEnvironmentNode(sky: SkyTexture, builder: NodeBuilder): Node<'vec3'> {
  const material = builder.material as unknown as MeshStandardNodeMaterial
  const { getUV } = builder.context as { getUV?: (node: null, b: NodeBuilder) => Node<'vec3'> }
  const smooth = (material?.roughness ?? 1) <= 0.25
  if (!getUV || !smooth || !classifyDaylightGlass(material as never))
    return pmremTexture(sky).mul(ENV_INTENSITY).mul(daylightUniforms.ultraSkyScale)
  const near = float(clearShare()).toVar()
  return pmremTexture(sky, paneSkyDirection(getUV(null, builder), near))
    .mul(ENV_INTENSITY)
    .mul(paneSkyGain(near))
}
