import { Color, type DataTexture, Vector4 } from 'three'
import { renderGroup, uniform } from 'three/tsl'
import { TextureNode } from 'three/webgpu'
import { disableTextureMatrix } from '../three-internals'

/**
 * Texture node for integer-loaded lookup tables (`textureLoad`): never uses UV transforms,
 * so `updateMatrix` stays `false` across `clone()`/`load()` calls and emits no unused `mat3`
 * UV-transform uniform into every mesh's per-object UBO.
 */
class LookupTextureNode extends TextureNode {
  constructor(value: DataTexture) {
    super(value)
    disableTextureMatrix(this)
  }
  override clone(): this {
    const node = super.clone() as this
    disableTextureMatrix(node)
    return node
  }
}

export function lookupTexture(value: DataTexture): TextureNode {
  return new LookupTextureNode(value)
}

/** 1 = Ultra isotropic per-tile/slab normal tilt + roughness micro-variation (0 on low/medium/high). */
const ultraMicroTile = uniform(0).setGroup(renderGroup)
let weatheringEnabled = true

/** Turns the Ultra weathering off and on between two frames, without a recompile. */
export function setUltraWeathering(enabled: boolean): void {
  weatheringEnabled = enabled
}

/**
 * Live controls of the colored appearance's daylight look, shared by the atmosphere (which drives
 * them every frame), the material hooks and the post-processing. Uniforms only: switching time,
 * weather, lamps or quality never recompiles a material. Kept in Three's shared `renderGroup` so
 * they upload once per render pass instead of duplicating into every object's UBO.
 */
export const daylightUniforms = {
  /** EON rough-diffuse amount on matte surfaces (0 = Lambert). Off on the Low tier. */
  eon: uniform(0).setGroup(renderGroup),
  /** 1 = opaque standard linear albedo remapped into 0.0045–0.78 (no black holes, no pure whites). */
  albedoClamp: uniform(0).setGroup(renderGroup),
  /** Time-of-day lamp level: 0 by day … 1 at night (lamps on 'auto'). */
  lampLevel: uniform(0).setGroup(renderGroup),
  /** Extra emission of lamp shades and screens at night (× lampLevel). */
  emissiveBoost: uniform(5).setGroup(renderGroup),
  /** 1 / the night exposure lift, so glows don't blow out when the meter brightens the scene. */
  glowComp: uniform(1).setGroup(renderGroup),
  /** 1 / exposure: lit lamp emitters target a fixed display brightness (always read as lit). */
  emitterExpInv: uniform(1).setGroup(renderGroup),
  /** Lit lamp emitter brightness on screen, × display white. */
  emitterDisplay: uniform(4).setGroup(renderGroup),
  /** 1 = the camera stands outside every room (drives the exterior window glow & distant mirror glass). */
  cameraOutside: uniform(1).setGroup(renderGroup),
  /** Peak exposed lamp radiance seen through distant facade glass. */
  windowGlow: uniform(0.68).setGroup(renderGroup),
  /** Clear glazing transmits the scene via alpha. Keep its diffuse scattering small. */
  glassOpacity: uniform(0.025).setGroup(renderGroup),
  glassTint: uniform(new Color(0.012, 0.024, 0.044)).setGroup(renderGroup),
  ultraMicroTile,
  /**
   * 1 = Ultra hard-surface weathering (see `weatherHardSurface`), 0 on low/medium/high. Follows the
   * tier that `ultraMicroTile` was given, once per render.
   */
  ultraWeathering: uniform(0)
    .setGroup(renderGroup)
    .onRenderUpdate(() => (weatheringEnabled ? ultraMicroTile.value : 0)),
  /** Ultra daytime sky IBL attenuation (1 on low/medium/high & night; ~0.56 on ultra daytime for 4-5x sun/sky contrast). */
  ultraSkyScale: uniform(1).setGroup(renderGroup),
  /** 1 = Ultra night ambience (warm architectural facade suite glow + distant skyline windows; 0 on high/day). */
  ultraNightGlow: uniform(0).setGroup(renderGroup),
  /** 1 = Ultra close-range light: wall lamps graze their wall, frosted windows are backlit. */
  ultraCloseLight: uniform(0).setGroup(renderGroup),
  /** How much brighter the outdoors reads from inside on an Ultra day (see `windowGainNode`). */
  ultraWindowGain: uniform(1).setGroup(renderGroup),
  /** 1 = an Ultra day opens up rooms their windows leave dim (see `openDimRoom`). */
  ultraDimRoom: uniform(0).setGroup(renderGroup),
  /** Extra light between a room's surfaces (see `roomFillNode`): xyz by facing, w everywhere. */
  ultraRoomFill: uniform(new Vector4(0, 0, 0, 0)).setGroup(renderGroup),
  /** Floor height of the room it was set for. */
  ultraFillFloor: uniform(0).setGroup(renderGroup),
  /** 1 = an Ultra night carries lamplight further between the surfaces of halls (see `hallShare`). */
  ultraHallBounce: uniform(0).setGroup(renderGroup),
  /** 1 = the camera stands in a room its author lit low: its lamps glow, they do not glare. */
  ultraLampMood: uniform(0).setGroup(renderGroup),
  /** 1 = indoor glazes mirror a wider, higher band of a high-sun Ultra sky. */
  ultraSkySpread: uniform(0).setGroup(renderGroup),
}

/** Renderers currently showing the daylight look; material hooks only attach for these. */
const activeRenderers = new WeakSet<object>()

export function setDaylightRenderer(renderer: object, active: boolean): void {
  if (active) activeRenderers.add(renderer)
  else activeRenderers.delete(renderer)
}

export function isDaylightRenderer(renderer: unknown): boolean {
  return !!renderer && typeof renderer === 'object' && activeRenderers.has(renderer)
}

export type ActiveDaylightAtmosphere = {
  skyRadiance: (dir: any) => any
}

let activeDaylightAtmosphere: ActiveDaylightAtmosphere | null = null
const atmosphereListeners = new Set<() => void>()

export function setActiveDaylightAtmosphere(atmosphere: ActiveDaylightAtmosphere | null): void {
  if (activeDaylightAtmosphere === atmosphere) return
  activeDaylightAtmosphere = atmosphere
  for (const listener of atmosphereListeners) listener()
}

export function getActiveDaylightAtmosphere(): ActiveDaylightAtmosphere | null {
  return activeDaylightAtmosphere
}

export function subscribeActiveDaylightAtmosphere(listener: () => void): () => void {
  atmosphereListeners.add(listener)
  return () => {
    atmosphereListeners.delete(listener)
  }
}
