import type { SpotLight } from 'three'
import { If, renderGroup, uniform, vec3 } from 'three/tsl'
import { type Node, type NodeBuilder, type NodeFrame, SpotLightNode } from 'three/webgpu'
import type { BeautyLightingProfile, BeautyScenePass } from './room-shadow-lighting'

/**
 * How the room shadow spots take part in the lights of the scene.
 *
 * Three compiles a program per set of lights. `toggled` hides the spots while the eye is outside,
 * so every surface is compiled once per side of the wall, in the beauty pass, the water mirror and
 * the room captures alike. `shared` keeps them in the set for good. `gated` does too, and lets
 * each program skip a spot that gives no light.
 */
export type RoomSpotMode = 'toggled' | 'shared' | 'gated'

/** `?roomSpots=toggled|shared|gated` (`gated` by default). */
export function roomSpotMode(search = globalThis.location?.search ?? ''): RoomSpotMode {
  const mode = new URLSearchParams(search).get('roomSpots')
  return mode === 'toggled' || mode === 'shared' || mode === 'gated' ? mode : 'gated'
}

/** The lightings that the draws of `pass` can have. */
export function lightingProfiles(
  pass: Pick<BeautyScenePass, 'getLightingProfile'>,
): readonly BeautyLightingProfile[] {
  const shared = pass.getLightingProfile('exterior') === pass.getLightingProfile('indoor')
  return shared ? ['indoor'] : ['exterior', 'indoor']
}

/**
 * The sums that direct lights add to. Each is a variable that Three declares, at zero, where it is
 * first used: from inside the branch of a spot, that would be done again by the light after it,
 * and what the spot gave would be lost. Adding nothing to them here declares them for all.
 */
function declareDirectSums({ context }: NodeBuilder) {
  const { reflectedLight, lightingModel } = context as Record<
    'reflectedLight' | 'lightingModel',
    Record<string, Node<'vec3'> | null | undefined>
  >
  for (const sum of [
    reflectedLight.directDiffuse,
    reflectedLight.directSpecular,
    lightingModel.clearcoatSpecularDirect,
    lightingModel.sheenSpecularDirect,
  ])
    sum?.addAssign(vec3(0))
}

/** A spot whose shading and shadow filter run only while it gives light. */
export class GatedSpotLightNode extends SpotLightNode {
  static get type() {
    return 'GatedSpotLightNode'
  }

  readonly lit = uniform(0).setGroup(renderGroup)

  override setup(builder: NodeBuilder) {
    // The body is set up after the lights node that owns this light has left the builder.
    const state = builder as NodeBuilder & { lightsNode: unknown }
    const { lightsNode } = state
    declareDirectSums(builder)
    If(this.lit.greaterThan(0), () => {
      const previous = state.lightsNode
      state.lightsNode = lightsNode
      try {
        super.setup(builder)
      } finally {
        state.lightsNode = previous
      }
    })
    return undefined as never
  }

  override update(frame: NodeFrame) {
    this.lit.value = this.light && this.light.intensity > 0 ? 1 : 0
    return super.update(frame)
  }
}

/** Three reads the node class of a light from the light. Call it before the first draw. */
export function gateRoomSpot(spot: SpotLight): void {
  Object.assign(spot, { _lightNode: GatedSpotLightNode })
}
