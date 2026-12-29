import { type Layers, type Object3D, Scene } from 'three'
import { enterBeauty, within } from './prewarm-beauty'
import { sceneLights } from './prewarm-scene'
import {
  type BeautyLightingProfile,
  type BeautyScenePass,
  getRoomShadowSpots,
  hasVisibleRoomShadowSpots,
} from './room-shadow-lighting'

type Loose = Record<string, any>
type RenderObject = Loose

/** The lights of the pass in one lighting. `key` covers all that a program reads of the scene. */
export type WorkTarget = { lighting: Loose; lights: Loose; key: string }

/** What a scan works with: the state of the pass, and its lights in each lighting. */
export type PrewarmWork = {
  /** Whether the room spots are among the lights that the pass draws with now. */
  indoor: boolean
  /** The lighting of the draws on screen. */
  drawn: BeautyLightingProfile
  /** The live draws of the pass, the last made at the end. */
  draws: RenderObject[]
  context: Loose
  /** Stands for the scene in the render objects of the prewarm. */
  world: Scene
  targets: Record<BeautyLightingProfile, WorkTarget>
  /** Another key, and nothing compiled for the last one is found any more. */
  key: string
}

/** Null as long as the pass has drawn nothing with the lights it has. */
export function openPrewarmWork({
  renderer: r,
  scene,
  scenePass,
  layers,
  profiles,
}: {
  renderer: Loose
  scene: Scene
  scenePass: BeautyScenePass & { compositeFog?: boolean }
  layers: Layers
  profiles: readonly BeautyLightingProfile[]
}): PrewarmWork | null {
  const spots = getRoomShadowSpots(scene)
  if (!spots.length || !scenePass.getLiveRenderState().rendered) return null
  const indoor = hasVisibleRoomShadowSpots(scene)
  // A single lighting is that of every draw, whatever its spots do.
  const drawn = profiles.length === 1 ? profiles[0]! : indoor ? 'indoor' : 'exterior'
  const liveLights = (scenePass.getLightingProfile(drawn) as Loose | null)?.getNode(scene)
  const { renderTarget } = scenePass
  const mrt = scenePass.getMRT()
  const draws = [...(r._objects._renderObjects as Set<RenderObject>)].filter(
    (draw) =>
      draw.lightsNode === liveLights &&
      draw.scene === scene &&
      draw.context.renderTarget === renderTarget &&
      draw.context.mrt === mrt &&
      draw._sourceMaterial === null &&
      // It has been drawn: its layout is known.
      draw._nodeBuilderState !== null &&
      draw.attributes !== null,
  )
  const context: Loose | undefined = draws[0]?.context
  if (!context) return null
  const world = new Scene()
  const { environment, environmentIntensity, environmentNode, fog } = scene as Loose
  // A pass that adds the fog behind takes it off the scene while it draws: no live draw has it.
  const fogNode = scenePass.compositeFog ? null : (scene as Loose).fogNode
  Object.assign(world, { environment, environmentIntensity, environmentNode, fog, fogNode })
  const spotSet = new Set<Object3D>(spots)
  const allLights = sceneLights(scene, layers, spotSet)
  const target = (profile: BeautyLightingProfile): WorkTarget => {
    const lighting = scenePass.getLightingProfile(profile) as Loose
    const lights = lighting.createNode(
      profile === 'indoor' ? allLights : allLights.filter((light) => !spotSet.has(light)),
    )
    const key = within(enterBeauty(r, scenePass, context, lighting), () => {
      const { id, version } = r.contextNode
      return [r._nodes.getCacheKey(world, lights), id, version, context.stateKey].join()
    })
    return { lighting, lights, key }
  }
  const targets = Object.fromEntries(
    profiles.map((profile) => [profile, target(profile)]),
  ) as PrewarmWork['targets']
  const key = profiles.map((profile) => targets[profile].key).join('|')
  return { indoor, drawn, draws, context, world, targets, key }
}
