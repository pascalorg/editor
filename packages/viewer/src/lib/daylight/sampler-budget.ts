type SamplerLimits = {
  capabilities?: { maxTextures?: number }
  backend?: {
    isWebGLBackend?: boolean
    capabilities?: { maxTextures?: number }
    state?: { maxTextures?: number }
    gl?: WebGL2RenderingContext
    device?: { limits?: { maxSampledTexturesPerShaderStage?: number } }
  }
}

/** Use the active backend's negotiated limit, including an internal WebGPU → WebGL fallback. */
export function getMaxFragmentTextures(renderer: unknown): number {
  const gpu = renderer as SamplerLimits | null
  const backend = gpu?.backend
  // r187 caches MAX_TEXTURE_IMAGE_UNITS on WebGLState. A device can also
  // negotiate just the 16-texture WebGPU minimum on a higher-capacity adapter.
  const gl = backend?.gl
  const limit =
    (backend?.isWebGLBackend
      ? undefined
      : backend?.device?.limits?.maxSampledTexturesPerShaderStage) ??
    backend?.capabilities?.maxTextures ??
    backend?.state?.maxTextures ??
    gl?.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) ??
    gpu?.capabilities?.maxTextures
  return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : 16
}

export function isConstrainedSamplerBackend(renderer: unknown): boolean {
  return getMaxFragmentTextures(renderer) <= 16
}

/**
 * The sampled textures that Ultra needs in one fragment shader. A sunlit surface under its three
 * cascades takes up to 18 and a wet one 19, as its SDF trace takes 18; the rest is for the maps of
 * a material. WebGPU promises 16, which High stays within.
 */
export const ULTRA_SAMPLED_TEXTURES = 24

/** Whether the device behind `renderer` can bind what Ultra draws with. */
export function supportsUltra(renderer: unknown): boolean {
  return getMaxFragmentTextures(renderer) >= ULTRA_SAMPLED_TEXTURES
}

export function maxRoomShadowSpotsForRenderer(renderer: unknown): 1 | 3 {
  return isConstrainedSamplerBackend(renderer) ? 1 : 3
}

/** Count every scene binding, including Three's DFG LUT, before budgeting material maps. */
export function computeMaterialSamplerBudget(renderer: unknown, activeGlobalSamplers: number) {
  if (!Number.isFinite(activeGlobalSamplers)) return 0
  return Math.max(
    0,
    getMaxFragmentTextures(renderer) - Math.max(0, Math.ceil(activeGlobalSamplers)),
  )
}
