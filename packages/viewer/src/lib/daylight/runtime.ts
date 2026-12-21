import { Color, type DataTexture } from 'three'
import { renderGroup, uniform } from 'three/tsl'
import { TextureNode } from 'three/webgpu'

/**
 * Texture node for integer-loaded lookup tables (`textureLoad`): never uses UV transforms,
 * so `updateMatrix` stays `false` across `clone()`/`load()` calls and emits no unused `mat3`
 * UV-transform uniform into every mesh's per-object UBO.
 */
class LookupTextureNode extends TextureNode {
  constructor(value: DataTexture) {
    super(value)
    this.updateMatrix = false
  }
  override clone(): this {
    const node = super.clone() as this
    node.updateMatrix = false
    return node
  }
}

export function lookupTexture(value: DataTexture): TextureNode {
  return new LookupTextureNode(value)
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
  /** 1 = albedo remapped into sRGB 40–243 (no black holes, no pure whites). */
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
  /** 1 = the camera stands outside every room (drives exterior window glow and distance opacity). */
  cameraOutside: uniform(1).setGroup(renderGroup),
  /** Night window glow, and whether panes emit enough to bloom softly. */
  windowGlow: uniform(0.68).setGroup(renderGroup),
  windowEmit: uniform(1).setGroup(renderGroup),
  /** Clear glazing transmits the scene via alpha. Keep diffuse scattering small. */
  glassOpacity: uniform(0.025).setGroup(renderGroup),
  glassTint: uniform(new Color(0.012, 0.024, 0.044)).setGroup(renderGroup),
}

/**
 * Monotonic revision bumped whenever a daylight DataTexture (room lighting table or room-id map)
 * is replaced or dirtied. Lets static render-object refresh skip per-object binding updates while
 * daylight textures are unchanged, and rebind every daylight object immediately on commit.
 */
let daylightTextureRevision = 0

export function getDaylightTextureRevision(): number {
  return daylightTextureRevision
}

export function bumpDaylightTextureRevision(): void {
  daylightTextureRevision++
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
