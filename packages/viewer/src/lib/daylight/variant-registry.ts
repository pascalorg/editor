import type { Material, Texture } from 'three'

/** Only immutable pipeline inputs belong here. A camera pose, controller name or resource ID
 * is not a pass feature. Attribute layout, clipping scope, lights and MRT order are. */
type Feature =
  | string
  | number
  | boolean
  | null
  | readonly Feature[]
  | { readonly [key: string]: Feature }
export type PassKey = string | { readonly [key: string]: Feature }
export type MaterialDescriptor = { readonly key: string; readonly transparent: boolean }

export function structuralKey(value: Feature): string {
  return JSON.stringify(value, (_, part) =>
    part && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(
          Object.keys(part)
            .sort()
            .map((key) => [key, part[key]]),
        )
      : part,
  )
}

export function textureLayout(map: Texture & { wrapR?: number; compareFunction?: number | null }) {
  return [
    'isCubeTexture' in map,
    'isDepthTexture' in map,
    'isDataArrayTexture' in map,
    'isData3DTexture' in map,
    'isVideoTexture' in map,
    map.generateMipmaps,
    map.flipY,
    map.premultiplyAlpha,
    map.anisotropy,
    map.mapping,
    map.channel,
    map.format,
    map.type,
    map.colorSpace,
    map.internalFormat,
    map.magFilter,
    map.minFilter,
    map.wrapS,
    map.wrapT,
    map.wrapR ?? null,
    map.compareFunction ?? null,
  ]
}

const physicalLobes = [
  'clearcoat',
  'transmission',
  'sheen',
  'anisotropy',
  'iridescence',
  'dispersion',
  'diffuseRoughness',
  'retroreflectivity',
] as const

/** r187 selects physical lighting branches by lobe presence, including TSL overrides. */
export function physicalFeatureMask(material: Material): number {
  const values = material as unknown as Record<string, unknown>
  let mask = 0
  for (const [bit, name] of physicalLobes.entries()) {
    if (Number(values[name]) > 0 || values[`${name}Node`] != null) mask |= 1 << bit
  }
  return mask
}

/** Preparation identity only. Three still owns the binding, program and native pipeline caches. */
export function describeMaterial(material: Material, context: PassKey): MaterialDescriptor {
  const values = material as unknown as Record<string, unknown>
  const features: Record<string, Feature> = {}
  for (const [name, value] of Object.entries(values)) {
    if ((value as Texture | null)?.isTexture) features[name] = textureLayout(value as Texture)
    else if (typeof value === 'boolean' && name !== 'visible') features[name] = value
  }
  for (const name of [
    'side',
    'shadowSide',
    'blending',
    'blendSrc',
    'blendDst',
    'blendEquation',
    'blendSrcAlpha',
    'blendDstAlpha',
    'blendEquationAlpha',
    'depthFunc',
    'stencilFunc',
    'stencilFail',
    'stencilZFail',
    'stencilZPass',
    'stencilWriteMask',
    'stencilFuncMask',
    'polygonOffsetFactor',
    'polygonOffsetUnits',
    'normalMapType',
    'combine',
    'glslVersion',
  ])
    features[name] = (values[name] ?? null) as Feature
  features.alphaTest = material.alphaTest > 0
  if (values.isMeshPhysicalMaterial || values.isMeshPhysicalNodeMaterial) {
    features.physical = physicalFeatureMask(material)
  }
  const key = structuralKey({
    context,
    type: material.type,
    program: material.customProgramCacheKey(),
    defines: (values.defines ?? null) as Feature,
    features,
    clipCount: material.clippingPlanes?.length ?? 0,
    opening: !!material.userData.isOpeningGlass,
    noRooms: !!material.userData.noRooms,
    water: !!material.userData.isWaterReflector,
  })
  return { key, transparent: material.transparent }
}

export type VariantReceipt = {
  readonly deviceGeneration: number
  readonly key: string
}
export type VariantRepresentative = {
  renderer: object
  material?: Material
  /** Run inside the engine's budget with the real target, MRT, lights and clip hierarchy. */
  compile: (signal: AbortSignal) => Promise<void>
}
type Pending = { controller: AbortController; promise: Promise<VariantReceipt>; users: number }
type Registry = {
  generation?: number
  device?: object
  residency: { lost: boolean }
  pending: Map<string, Pending>
  ready: Map<string, Promise<VariantReceipt>>
}

const registries = new WeakMap<object, Registry>()
const maxReady = 512

function invalidate(registry: Registry) {
  registry.residency.lost = true
  registry.ready.clear()
  for (const job of registry.pending.values()) job.controller.abort()
  registry.pending.clear()
}

export function invalidateDeviceVariants(renderer: object) {
  const registry = registries.get(renderer)
  if (registry) invalidate(registry)
}

function registryFor(renderer: object, generation?: number) {
  const device = (renderer as { backend?: { device?: { lost?: Promise<unknown> } } }).backend
    ?.device
  const previous = registries.get(renderer)
  const next = generation ?? previous?.generation
  if (previous?.generation !== undefined && next !== undefined && next < previous.generation)
    return null
  if (
    previous &&
    previous.device === device &&
    (previous.generation === undefined || previous.generation === next)
  ) {
    // A view can upload textures and allocate its pass before the engine queues the
    // first PSO. Learning that device's generation does not retire those resources.
    previous.generation = next
    return previous
  }
  if (previous) invalidate(previous)
  const registry: Registry = {
    device,
    residency: { lost: false },
    generation: next,
    ready: new Map(),
    pending: new Map(),
  }
  registries.set(renderer, registry)
  device?.lost?.then(() => invalidate(registry))
  return registry
}

/** Stable token for texture uploads, also usable by renderers without a native GPUDevice. */
export function rendererResidency(renderer: object) {
  const registry = registryFor(renderer)!
  return registry.residency.lost ? null : registry.residency
}

function cancelled() {
  return new DOMException('Variant preparation cancelled', 'AbortError')
}

/** Cancelling one queue consumer must not cancel another view's in-flight preparation. */
export function prepareVariant(
  deviceGeneration: number,
  passKey: PassKey,
  representative: VariantRepresentative,
  signal?: AbortSignal,
): Promise<VariantReceipt> {
  if (signal?.aborted) return Promise.reject(cancelled())
  const registry = registryFor(representative.renderer, deviceGeneration)
  if (!registry || registry.residency.lost) return Promise.reject(cancelled())
  const currentKey = () =>
    representative.material
      ? describeMaterial(representative.material, passKey).key
      : structuralKey(passKey)
  const key = currentKey()
  const ready = registry.ready.get(key)
  if (ready) return ready
  let job = registry.pending.get(key)
  if (!job) {
    const controller = new AbortController()
    const promise = Promise.resolve()
      .then(async () => {
        controller.signal.throwIfAborted()
        if (currentKey() !== key) throw cancelled()
        // Device loss must settle consumers even if a driver promise never completes.
        await Promise.race([
          new Promise<never>((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(cancelled()), { once: true })
          }),
          representative.compile(controller.signal),
        ])
        controller.signal.throwIfAborted()
        if (registryFor(representative.renderer) !== registry || currentKey() !== key)
          throw cancelled()
        if (registry.ready.size >= maxReady)
          registry.ready.delete(registry.ready.keys().next().value!)
        registry.ready.set(key, promise)
        return { key, deviceGeneration }
      })
      .finally(() => {
        if (registry.pending.get(key)?.controller === controller) registry.pending.delete(key)
      })
    job = { controller, promise, users: 0 }
    registry.pending.set(key, job)
  }
  const shared = job
  shared.users++
  if (!signal) return shared.promise
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (--shared.users === 0 && registry.pending.get(key) === shared) {
        registry.pending.delete(key)
        shared.controller.abort()
      }
      reject(cancelled())
    }
    signal.addEventListener('abort', abort, { once: true })
    shared.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
