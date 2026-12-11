import { GLASS_OPACITY_THRESHOLD } from './material-shadow'

export { materialCastsShadow } from './material-shadow'

import {
  type AnyNodeId,
  getMaterialPresetByRef,
  type MaterialMapProperties,
  type MaterialPresetPayload,
  type MaterialProperties,
  type MaterialSchema,
  materialColorPaint,
  parseMaterialColor,
  parseMaterialRef,
  resolveMaterial,
  type SceneMaterial,
  type SceneMaterialId,
  type SurfaceRole,
  useScene,
} from '@pascal-app/core'
import * as THREE from 'three'
import { float, mix, normalView, positionViewDirection } from 'three/tsl'
import { MeshLambertNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { resolveCdnUrl } from './asset-url'
import { afterNextViewerFrame, requestViewerFrame } from './frame-demand'
import { SOLAR_PANEL_DEFAULT_REF } from './geometry-material-refs'
import { isKtx2Url, ktx2Loader, whenKtx2Ready } from './ktx2-loader'
import { applyFinishDetail, isContinuousFinish, packRoughnessMap } from './pbr-micro-detail'
import { pendingPerfWork } from './perf-pending-work'
import { getSceneTheme } from './scene-themes'
import { requestShadowUpdate } from './shadow-cache'
import { stampPascalTextureRef } from './texture-reference'

export type RenderShading = 'solid' | 'rendered'
export type ColorPreset = 'clay' | 'white' | 'mono' | 'blueprint'

export const CLAY_PALETTE: Record<SurfaceRole, string> = {
  wall: '#dcd6c7',
  floor: '#cfc8b6',
  ceiling: '#e4ded0',
  roof: '#b8ad96',
  joinery: '#c4bba6',
  glazing: '#c8d4dc',
  furnishing: '#d2ccbe',
}

// Albedos are clamped to ≈0.83 linear (max channel #eb): real white paint
// reflects ~80%, and pure-white albedo kills GI/shadow contrast.
export const WHITE_PALETTE: Record<SurfaceRole, string> = {
  wall: '#ebeae6',
  floor: '#e7e4dd',
  ceiling: '#ebeae6',
  roof: '#dedbd2',
  joinery: '#e5e2d9',
  glazing: '#dbe8ee',
  furnishing: '#e9e7e1',
}

export const MONO_PALETTE: Record<SurfaceRole, string> = {
  wall: '#c8c8c8',
  floor: '#b8b8b8',
  ceiling: '#d8d8d8',
  roof: '#9a9a9a',
  joinery: '#adadad',
  glazing: '#c2cbd0',
  furnishing: '#c0c0c0',
}

export const BLUEPRINT_PALETTE: Record<SurfaceRole, string> = {
  wall: '#90a9c7',
  floor: '#7f98ba',
  ceiling: '#aec0d8',
  roof: '#5f789b',
  joinery: '#6f86a8',
  glazing: '#b6d7ea',
  furnishing: '#8ba2bf',
}

export const PRESET_PALETTES: Record<ColorPreset, Record<SurfaceRole, string>> = {
  clay: CLAY_PALETTE,
  white: WHITE_PALETTE,
  mono: MONO_PALETTE,
  blueprint: BLUEPRINT_PALETTE,
}

export function resolveSurfaceColor(
  role: SurfaceRole,
  preset: ColorPreset,
  sceneThemeId?: string,
): string {
  // The active scene theme may tint individual roles (e.g. Mediterranean's blue
  // roof); fall back to the chosen colour preset's palette when it doesn't.
  const tints = sceneThemeId ? getSceneTheme(sceneThemeId).clayTints : undefined
  return tints?.[role] ?? (PRESET_PALETTES[preset] ?? CLAY_PALETTE)[role]
}

// DoubleSide on any NodeMaterial inside the MRT scenePass (SSGI's output /
// diffuseColor / normal targets) causes WebGPU to create a render pipeline
// whose back-face shader variant doesn't declare outputs for every MRT target
// — the validator rejects it and poisons the entire render context. FrontSide
// avoids that code path. Same pattern as MeshStandardMaterial in renderer.tsx.
export const glassMaterial = new MeshLambertNodeMaterial({
  color: '#e0f2fe',
  transparent: true,
  opacity: 0.35,
  side: THREE.FrontSide,
})
glassMaterial.userData.__pascalCachedMaterial = true

function resolveNodeMaterialSide(side: THREE.Side): THREE.Side {
  return side === THREE.DoubleSide ? THREE.FrontSide : side
}

const sideMap: Record<MaterialProperties['side'], THREE.Side> = {
  front: THREE.FrontSide,
  back: THREE.BackSide,
  double: THREE.FrontSide,
}

const materialCache = new Map<string, THREE.Material>()
const defaultMaterialCache = new Map<string, THREE.Material>()
const surfaceRoleMaterialCache = new Map<string, THREE.Material>()
const textureCache = new Map<string, THREE.Texture>()
const textureLoadPromises = new Map<string, Promise<THREE.Texture | null>>()
const pendingTextures = new Set<string>()
const perfTextureLoads = new Set<ReturnType<typeof pendingPerfWork>>()
function beginMaterialTextureLoad() {
  const pending = pendingPerfWork('material-textures')
  pending.set(true)
  perfTextureLoads.add(pending)
  return () => {
    pending.set(false)
    perfTextureLoads.delete(pending)
  }
}
const failedTextures = new Set<string>()
const textureLoader = new THREE.TextureLoader()
let materialTextureVersion = 0
let materialCacheGeneration = 0

// Highlight clones can observe late assignments without polling every material.
export function getMaterialTextureVersion(): number {
  return materialTextureVersion
}

/** Cold map loads still in flight for each material, until each lands or fails. */
const materialPendingMaps = new WeakMap<THREE.Material, number>()

/**
 * Whether every map queued for this material has settled: assigned, or failed
 * (a failed map never arrives). Unlike `materialTextureLoadState`, other
 * materials' loads do not count.
 */
export function materialMapsSettled(material: THREE.Material): boolean {
  return (materialPendingMaps.get(material) ?? 0) === 0
}

/** Conservative capture readiness across the current material cache. */
export function materialTextureLoadState(): { pending: number; failed: number } {
  return { pending: pendingTextures.size + textureLoadPromises.size, failed: failedTextures.size }
}

function slotAffectsShadow(slot: TextureSlot, material?: CommonMaterial): boolean {
  if (slot === 'alphaMap' || slot === 'displacementMap') return true
  if (slot !== 'map') return false
  if (!material) return true
  return (
    material.transparent ||
    material.alphaTest > 0 ||
    (material as { alphaHash?: boolean }).alphaHash === true
  )
}

function loadTexture(url: string, key: string, affectsShadow: boolean): THREE.Texture {
  const generation = materialCacheGeneration
  const finish = beginMaterialTextureLoad()
  pendingTextures.add(key)
  try {
    const texture = textureLoader.load(
      url,
      (loaded: THREE.Texture) => {
        loaded.userData.pendingLoad = false
        if (affectsShadow) requestShadowUpdate()
        requestViewerFrame('material-texture')
        finish()
        if (generation !== materialCacheGeneration) return
        pendingTextures.delete(key)
        failedTextures.delete(key)
      },
      undefined,
      () => {
        finish()
        if (generation !== materialCacheGeneration) return
        pendingTextures.delete(key)
        failedTextures.add(key)
      },
    )
    texture.userData.pendingLoad = pendingTextures.has(key)
    return texture
  } catch (error) {
    finish()
    if (generation === materialCacheGeneration) {
      pendingTextures.delete(key)
      failedTextures.add(key)
    }
    throw error
  }
}

const wrapMap = {
  Repeat: THREE.RepeatWrapping,
  ClampToEdge: THREE.ClampToEdgeWrapping,
  MirroredRepeat: THREE.MirroredRepeatWrapping,
} as const

type CommonMaterial = THREE.Material & {
  color: THREE.Color
  map?: THREE.Texture | null
  emissive?: THREE.Color
  emissiveIntensity?: number
  opacity: number
  transparent: boolean
  side: THREE.Side
  needsUpdate: boolean
}

type StandardMaterial =
  | THREE.MeshStandardMaterial
  | THREE.MeshPhysicalMaterial
  | MeshStandardNodeMaterial

type TextureMaterial = CommonMaterial & Partial<Record<TextureSlot, THREE.Texture | null>>

type TextureSlot =
  | 'map'
  | 'normalMap'
  | 'roughnessMap'
  | 'metalnessMap'
  | 'displacementMap'
  | 'aoMap'
  | 'bumpMap'
  | 'alphaMap'
  | 'lightMap'
  | 'emissiveMap'

const SRGB_TEXTURE_SLOTS: TextureSlot[] = ['map', 'emissiveMap']
const TEXTURE_SLOTS: TextureSlot[] = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'displacementMap',
  'aoMap',
  'bumpMap',
  'alphaMap',
  'lightMap',
  'emissiveMap',
]

function getTextureChannel(slot?: TextureSlot): number {
  if (slot === 'aoMap' || slot === 'lightMap') {
    return 2
  }

  return 0
}

function getCacheKey(props: MaterialProperties, shading: RenderShading): string {
  return `${shading}-${props.color}-${props.roughness}-${props.metalness}-${props.opacity}-${props.transparent}-${props.side}`
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function resolveTextureRepeat(repeat: unknown, scale: unknown): [number, number] {
  const fallback = isFiniteNumber(scale) ? scale : 1
  if (Array.isArray(repeat) && isFiniteNumber(repeat[0]) && isFiniteNumber(repeat[1])) {
    return [repeat[0], repeat[1]]
  }
  if (isFiniteNumber(repeat)) return [repeat, repeat]
  if (repeat && typeof repeat === 'object' && 'x' in repeat && 'y' in repeat) {
    const { x, y } = repeat
    if (isFiniteNumber(x) && isFiniteNumber(y)) return [x, y]
  }
  return [fallback, fallback]
}

type MaterialTexture = NonNullable<MaterialSchema['texture']>

function textureOffset(texture: MaterialTexture): [number, number] {
  return texture.offset ?? [0, 0]
}

function getPlacementKey(texture: MaterialTexture): string {
  const [repeatX, repeatY] = resolveTextureRepeat(texture.repeat, texture.scale)
  const [offsetX, offsetY] = textureOffset(texture)
  return `${repeatX}x${repeatY}+${offsetX},${offsetY}`
}

export function getTextureKey(material?: MaterialSchema): string {
  const texture = material?.texture
  if (!texture) return 'none'
  const normal = texture.normalMap ? `-n:${texture.normalMap}*${texture.normalScale ?? 1}` : ''
  const bump = texture.bumpMap ? `-b:${texture.bumpMap}*${texture.bumpScale ?? 1}` : ''
  return `${texture.url}-${getPlacementKey(texture)}${normal}${bump}`
}

let pbrTextureAnisotropy = 8

/** Called after renderer.init(), before the canvas creates or uploads its finish maps. */
export function configureMaterialAnisotropy(maximum?: number) {
  pbrTextureAnisotropy =
    maximum !== undefined && Number.isFinite(maximum)
      ? Math.max(1, Math.min(16, Math.floor(maximum)))
      : 8
  const update = (texture?: THREE.Texture | null) => {
    if (!texture || texture.anisotropy === pbrTextureAnisotropy) return
    texture.anisotropy = pbrTextureAnisotropy
    if (texture.version > 0) texture.needsUpdate = true
  }
  for (const source of textureCache.values()) {
    update(source)
    update(packedMaps.get(source))
  }
  for (const material of materialCache.values()) {
    for (const slot of TEXTURE_SLOTS) update((material as TextureMaterial)[slot])
  }
}

/** Configures wrap, anisotropy, repeat, offset, color space, and provenance on a native scene texture. */
function configureNativeTexture(
  texture: THREE.Texture,
  textureConfig: MaterialTexture,
  resolvedUrl: string,
  slot: 'map' | 'normalMap' | 'bumpMap',
  cacheKey: string,
): THREE.Texture {
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping
  texture.anisotropy = pbrTextureAnisotropy

  const [repeatX, repeatY] = resolveTextureRepeat(textureConfig.repeat, textureConfig.scale)
  texture.repeat.set(repeatX, repeatY)
  texture.offset.set(...textureOffset(textureConfig))
  texture.updateMatrix()
  texture.colorSpace = slot === 'map' ? THREE.SRGBColorSpace : THREE.NoColorSpace
  stampPascalTextureRef(texture, {
    kind: 'project-asset',
    src: resolvedUrl,
    slot,
  })

  textureCache.set(cacheKey, texture)
  return texture
}

const STALE_GENERATION_ERROR = 'stale-material-cache-generation'

function cloneDecodedTexture(texture: THREE.Texture): THREE.Texture {
  return typeof texture.clone === 'function' ? texture.clone() : texture
}

function loadKtx2Async(url: string, isCurrent: () => boolean): Promise<THREE.Texture> {
  return whenKtx2Ready().then(() => {
    if (!isCurrent()) throw new Error(STALE_GENERATION_ERROR)
    return ktx2Loader.loadManagedAsync(url)
  })
}

function loadWithOriginFallback(
  rawUrl: string,
  resolvedUrl: string,
  loadFrom: (target: string) => Promise<THREE.Texture>,
  isCurrent: () => boolean,
): Promise<THREE.Texture> {
  // A catalog map ships in the app's public folder before the asset CDN has it
  // (a branch, a deploy ahead of the CDN): a CDN miss retries the app's own copy.
  return resolvedUrl !== rawUrl && rawUrl.startsWith('/')
    ? loadFrom(resolvedUrl).catch((error) => {
        if (!isCurrent()) throw error
        return loadFrom(rawUrl)
      })
    : loadFrom(resolvedUrl)
}

function runCachedTextureLoad(
  cacheKey: string,
  warnLabel: string,
  warnTarget: string,
  load: (isCurrent: () => boolean) => Promise<THREE.Texture>,
  configure: (texture: THREE.Texture) => THREE.Texture,
): Promise<THREE.Texture | null> {
  const existingPromise = textureLoadPromises.get(cacheKey)
  if (existingPromise) return existingPromise

  const generation = materialCacheGeneration
  const isCurrent = () => generation === materialCacheGeneration
  const finish = beginMaterialTextureLoad()
  let promise: Promise<THREE.Texture | null>
  promise = load(isCurrent)
    .then((texture) => {
      if (textureLoadPromises.get(cacheKey) === promise) {
        textureLoadPromises.delete(cacheKey)
      }
      if (!isCurrent()) {
        return null
      }
      const owned = configure(cloneDecodedTexture(texture))
      failedTextures.delete(cacheKey)
      return owned
    })
    .catch((error) => {
      if (textureLoadPromises.get(cacheKey) === promise) {
        textureLoadPromises.delete(cacheKey)
      }
      if (!isCurrent()) {
        return null
      }
      console.warn(warnLabel, warnTarget, error)
      failedTextures.add(cacheKey)
      return null
    })

  void promise.finally(finish)
  textureLoadPromises.set(cacheKey, promise)
  return promise
}

/** Async loader for `.ktx2` maps on `scene:mat_*` native materials; awaits renderer support detection. */
function loadNativeKtx2Texture(
  textureConfig: MaterialTexture,
  url: string,
  slot: 'map' | 'normalMap' | 'bumpMap',
): Promise<THREE.Texture | null> {
  const resolvedUrl = /^(?:asset|blob|data):/.test(url) ? url : (resolveCdnUrl(url) ?? url)
  const cacheKey = `${url}-${getPlacementKey(textureConfig)}-${slot}`
  const cached = textureCache.get(cacheKey)
  if (cached) return Promise.resolve(cached)

  return runCachedTextureLoad(
    cacheKey,
    '[viewer] Failed to load native KTX2 texture',
    resolvedUrl,
    (isCurrent) =>
      loadWithOriginFallback(
        url,
        resolvedUrl,
        (target) => loadKtx2Async(target, isCurrent),
        isCurrent,
      ),
    (texture) => {
      configureNativeTexture(texture, textureConfig, resolvedUrl, slot, cacheKey)
      texture.needsUpdate = true
      return texture
    },
  )
}

function getSyncNativeTexture(
  textureConfig: MaterialTexture,
  url: string,
  slot: 'map' | 'normalMap' | 'bumpMap',
): THREE.Texture | null {
  const cacheKey = `${url}-${getPlacementKey(textureConfig)}-${slot}`
  const cached = textureCache.get(cacheKey)
  if (cached) return cached

  const resolvedUrl = /^(?:asset|blob|data):/.test(url) ? url : (resolveCdnUrl(url) ?? url)
  if (isKtx2Url(resolvedUrl)) return null

  const texture = loadTexture(resolvedUrl, cacheKey, slotAffectsShadow(slot))
  return configureNativeTexture(texture, textureConfig, resolvedUrl, slot, cacheKey)
}

const materialAssignmentEpochs = new WeakMap<THREE.Material, number>()

function bumpMaterialAssignmentEpoch(material: THREE.Material): number {
  const next = (materialAssignmentEpochs.get(material) ?? 0) + 1
  materialAssignmentEpochs.set(material, next)
  return next
}

function queueNativeKtx2Slot(
  material: CommonMaterial,
  textureConfig: MaterialTexture,
  url: string,
  slot: 'map' | 'normalMap' | 'bumpMap',
) {
  const generation = materialCacheGeneration
  const epoch = materialAssignmentEpochs.get(material) ?? 0
  void loadNativeKtx2Texture(textureConfig, url, slot).then((texture) => {
    if (
      !texture ||
      generation !== materialCacheGeneration ||
      (materialAssignmentEpochs.get(material) ?? 0) !== epoch
    ) {
      return
    }
    ;(material as TextureMaterial)[slot] = texture
    material.needsUpdate = true
    materialTextureVersion++
    if (slotAffectsShadow(slot, material)) requestShadowUpdate()
    requestViewerFrame('material-texture')
  })
}

function isStandardMaterial(material: THREE.Material): material is StandardMaterial {
  return (
    material instanceof THREE.MeshStandardMaterial ||
    material instanceof THREE.MeshPhysicalMaterial ||
    material instanceof MeshStandardNodeMaterial
  )
}

function isCommonMaterial(material: THREE.Material): material is CommonMaterial {
  return 'color' in material && material.color instanceof THREE.Color
}

function applyTextureProperties(
  texture: THREE.Texture,
  props: MaterialMapProperties,
  slot?: TextureSlot,
): THREE.Texture {
  texture.wrapS = wrapMap[props.wrapS]
  texture.wrapT = wrapMap[props.wrapT]
  texture.anisotropy = pbrTextureAnisotropy
  texture.repeat.set(props.repeatX, props.repeatY)
  texture.rotation = props.rotation
  texture.flipY = props.flipY
  texture.updateMatrix()
  texture.channel = getTextureChannel(slot)
  texture.colorSpace = SRGB_TEXTURE_SLOTS.includes(slot ?? 'map')
    ? THREE.SRGBColorSpace
    : THREE.NoColorSpace
  texture.needsUpdate = true
  return texture
}

function setTextureCacheKey(texture: THREE.Texture, cacheKey: string): THREE.Texture {
  texture.userData.pascalTextureCacheKey = cacheKey
  return texture
}

function getPresetTextureCacheKey(
  path: string,
  props: MaterialMapProperties,
  slot?: TextureSlot,
): string {
  return `${path}-${props.repeatX}-${props.repeatY}-${props.rotation}-${props.wrapS}-${props.wrapT}-${props.flipY}-${slot ?? 'map'}`
}

function createAssignedTexture(
  source: THREE.Texture,
  props: MaterialMapProperties,
  slot?: TextureSlot,
): THREE.Texture {
  const texture = source.clone()
  const cacheKey = source.userData.pascalTextureCacheKey
  if (typeof cacheKey === 'string') {
    setTextureCacheKey(texture, cacheKey)
  }
  return applyTextureProperties(texture, props, slot)
}

function applyTexturePropertiesToMaterial(material: CommonMaterial, props: MaterialMapProperties) {
  const slots = isStandardMaterial(material) ? TEXTURE_SLOTS : (['map'] as const)
  const textureMaterial = material as TextureMaterial

  for (const slot of slots) {
    const texture = textureMaterial[slot as TextureSlot]
    if (!texture) continue
    applyTextureProperties(texture, props, slot as TextureSlot)
  }
}

function loadPresetTexture(
  path: string,
  props: MaterialMapProperties,
  slot?: TextureSlot,
): Promise<THREE.Texture | null> {
  const resolvedPath = resolveCdnUrl(path) ?? path
  const cacheKey = getPresetTextureCacheKey(resolvedPath, props, slot)
  const cached = textureCache.get(cacheKey)
  if (cached) return Promise.resolve(cached)

  // `.ktx2` loads wait for `detectSupport` (KTX2Loader.load throws before it) —
  // materials can be created while a capture canvas's renderer is still
  // initializing, and failing here would cache the material permanently
  // texture-less (white).
  return runCachedTextureLoad(
    cacheKey,
    '[viewer] Failed to load material texture',
    resolvedPath,
    (isCurrent) => {
      const loadFrom = (url: string) =>
        isKtx2Url(url) ? loadKtx2Async(url, isCurrent) : textureLoader.loadAsync(url)
      return loadWithOriginFallback(path, resolvedPath, loadFrom, isCurrent)
    },
    (texture) => {
      applyTextureProperties(texture, props, slot)
      stampPascalTextureRef(texture, {
        kind: 'material',
        src: resolvedPath,
        slot: slot ?? 'map',
      })
      setTextureCacheKey(texture, cacheKey)
      textureCache.set(cacheKey, texture)
      return texture
    },
  )
}

const appliedPresets = new WeakMap<THREE.Material, MaterialPresetPayload>()
const packedMaps = new WeakMap<THREE.Texture, THREE.DataTexture | null>()

function applyPresetFinish(material: CommonMaterial, preset: MaterialPresetPayload) {
  if (!(material instanceof MeshStandardNodeMaterial)) return
  const mapKey = material.roughnessMap?.userData.pascalTextureCacheKey
  const source = textureCache.get(mapKey)
  const { roughnessMap, ...otherMaps } = preset.maps
  // Combined ORM maps and arbitrary imported textures keep their original binding.
  const dedicated = roughnessMap && !Object.values(otherMaps).includes(roughnessMap)
  if (source && dedicated && !packedMaps.has(source)) {
    const packed = packRoughnessMap(source)
    packedMaps.set(source, packed ?? null)
    if (packed) source.addEventListener('dispose', () => packed.dispose())
  }
  applyFinishDetail(
    material,
    !material.transparent && isContinuousFinish(undefined, preset.maps.albedoMap),
    !!preset.maps.normalMap,
    source && dedicated ? (packedMaps.get(source) ?? undefined) : undefined,
  )
}

function queueTextureAssignment(
  material: CommonMaterial,
  slot: TextureSlot,
  path: string | undefined,
  props: MaterialMapProperties,
) {
  const textureMaterial = material as TextureMaterial

  if (!path) {
    if (textureMaterial[slot] != null) {
      // Rebuild the node graph: a cached WebGPU material keeps a TextureNode
      // for the slot, whose per-frame material reference would pull the null
      // and crash in TextureNode.update ("null (reading 'matrix')").
      textureMaterial[slot] = null
      material.needsUpdate = true
      materialTextureVersion++
    }
    return
  }

  const resolvedPath = resolveCdnUrl(path) ?? path
  const cacheKey = getPresetTextureCacheKey(resolvedPath, props, slot)

  if (textureMaterial[slot]?.userData.pascalTextureCacheKey === cacheKey) {
    applyTextureProperties(textureMaterial[slot], props, slot)
    return
  }

  const cached = textureCache.get(cacheKey)
  if (cached) {
    textureMaterial[slot] = createAssignedTexture(cached, props, slot)
    material.needsUpdate = true
    materialTextureVersion++
    return
  }

  // Cold load: clear the slot for the fetch window, and rebuild the node
  // graph if it previously held a texture — reused cached materials otherwise
  // keep a TextureNode whose reference pulls the null and crashes the render
  // pass. Cold loads are the norm for freshly generated library materials.
  if (textureMaterial[slot] != null) {
    textureMaterial[slot] = null
    material.needsUpdate = true
    materialTextureVersion++
  }

  const preset = appliedPresets.get(material)
  const generation = materialCacheGeneration
  const epoch = materialAssignmentEpochs.get(material) ?? 0
  // A material disposed while its map was in flight (a preview swapped to
  // another material) takes nothing: the late clone would never be freed.
  let disposed = false
  const onDispose = () => {
    disposed = true
  }
  material.addEventListener('dispose', onDispose)
  materialPendingMaps.set(material, (materialPendingMaps.get(material) ?? 0) + 1)
  material.userData.pendingTextures = (material.userData.pendingTextures ?? 0) + 1
  // Settles either way, so the material's pending counts always come down.
  loadPresetTexture(path, props, slot)
    .catch(() => null)
    .then((texture) => {
      material.removeEventListener('dispose', onDispose)
      materialPendingMaps.set(material, (materialPendingMaps.get(material) ?? 1) - 1)
      material.userData.pendingTextures--
      if (
        !texture ||
        disposed ||
        generation !== materialCacheGeneration ||
        (materialAssignmentEpochs.get(material) ?? 0) !== epoch ||
        !preset ||
        appliedPresets.get(material) !== preset
      ) {
        return
      }
      textureMaterial[slot] = createAssignedTexture(texture, props, slot)
      if (slot === 'roughnessMap') applyPresetFinish(material, preset)
      material.needsUpdate = true
      materialTextureVersion++
      if (slotAffectsShadow(slot, material)) requestShadowUpdate()
      requestViewerFrame('material-texture')
    })
}

function applyMaterialMapProperties(
  material: CommonMaterial,
  mapProperties: MaterialMapProperties,
) {
  material.color.set(mapProperties.color)
  if (isStandardMaterial(material)) {
    material.roughness = mapProperties.roughness
    material.metalness = mapProperties.metalness
    // Zero vertex displacement on architectural split-normal meshes so box faces stay joined across beauty and shadow passes.
    material.displacementScale = 0
    material.bumpScale = mapProperties.bumpScale
    material.aoMapIntensity = mapProperties.aoMapIntensity
    material.lightMapIntensity = mapProperties.lightMapIntensity
    material.normalScale.set(mapProperties.normalScaleX, mapProperties.normalScaleY)
  }
  if (material.emissive) {
    material.emissive.set(mapProperties.emissiveColor)
  }
  if ('emissiveIntensity' in material) {
    material.emissiveIntensity = mapProperties.emissiveIntensity
  }
  material.transparent = mapProperties.transparent
  material.opacity = mapProperties.opacity
  material.side = resolveNodeMaterialSide(
    mapProperties.side === 0
      ? THREE.FrontSide
      : mapProperties.side === 1
        ? THREE.BackSide
        : THREE.DoubleSide,
  )
  applyTexturePropertiesToMaterial(material, mapProperties)
  material.needsUpdate = true
}

/**
 * Fresnel-driven opacity for glass: nearly the authored opacity head-on,
 * increasingly opaque (showing the environment reflection) at grazing angles.
 * This is what makes glass read as a surface instead of a flat blue tint.
 */
function applyGlassFresnel(material: MeshStandardNodeMaterial) {
  // The daylight look swaps in its tuned glass for flagged materials (lib/daylight/material-hooks).
  material.userData.isGlass = true
  const facing = normalView.dot(positionViewDirection).abs().clamp(0, 1)
  const fresnel = facing.oneMinus().pow(3)
  material.opacityNode = mix(float(material.opacity), float(0.92), fresnel)
  material.envMapIntensity = 1.4
}

/**
 * Glass (a transparent material below the glass opacity) gets its fresnel
 * edges, as every scene material does once its preset is applied. Exported for
 * a material built outside the shared cache (the material preview's own).
 */
export function maybeApplyGlassFresnel(material: THREE.Material) {
  if (
    material instanceof MeshStandardNodeMaterial &&
    material.transparent &&
    material.opacity < GLASS_OPACITY_THRESHOLD
  ) {
    applyGlassFresnel(material)
  }
}

function applyMaterialPresetTextures(material: CommonMaterial, preset: MaterialPresetPayload) {
  const { maps, mapProperties } = preset

  queueTextureAssignment(material, 'map', maps.albedoMap, mapProperties)
  if (!isStandardMaterial(material)) {
    material.needsUpdate = true
    return
  }

  queueTextureAssignment(material, 'normalMap', maps.normalMap, mapProperties)
  queueTextureAssignment(material, 'roughnessMap', maps.roughnessMap, mapProperties)
  queueTextureAssignment(material, 'metalnessMap', maps.metalnessMap, mapProperties)
  queueTextureAssignment(material, 'displacementMap', maps.displacementMap, mapProperties)
  queueTextureAssignment(material, 'aoMap', maps.aoMap, mapProperties)
  queueTextureAssignment(material, 'bumpMap', maps.bumpMap, mapProperties)
  queueTextureAssignment(material, 'alphaMap', maps.alphaMap, mapProperties)
  queueTextureAssignment(material, 'lightMap', maps.lightMap, mapProperties)
  queueTextureAssignment(material, 'emissiveMap', maps.emissiveMap, mapProperties)
  material.needsUpdate = true
}

export function applyMaterialPresetToMaterials(
  materialInput: THREE.Material | THREE.Material[],
  preset: MaterialPresetPayload | null | undefined,
) {
  if (!preset) return

  const materials = (Array.isArray(materialInput) ? materialInput : [materialInput]).filter(
    isCommonMaterial,
  )

  if (materials.length === 0) return

  for (const material of materials) {
    bumpMaterialAssignmentEpoch(material)
    appliedPresets.set(material, preset)
    applyMaterialMapProperties(material, preset.mapProperties)
    applyMaterialPresetTextures(material, preset)
    applyPresetFinish(material, preset)
  }
}

export function createMaterialFromPreset(
  preset: MaterialPresetPayload,
  shading: RenderShading = 'rendered',
): THREE.Material {
  const cacheKey = `${shading}-${JSON.stringify(preset)}`

  if (materialCache.has(cacheKey)) {
    return materialCache.get(cacheKey)!
  }

  const material =
    shading === 'solid' ? new MeshLambertNodeMaterial() : new MeshStandardNodeMaterial()
  applyMaterialPresetToMaterials(material, preset)
  maybeApplyGlassFresnel(material)
  material.userData.__pascalCachedMaterial = true
  materialCache.set(cacheKey, material)
  return material
}

export function createMaterialFromPresetRef(
  materialPreset?: string,
  shading: RenderShading = 'rendered',
): THREE.Material | null {
  const preset = getMaterialPresetByRef(materialPreset)
  if (!preset) return null
  return createMaterialFromPreset(preset, shading)
}

export function createMaterial(
  material?: MaterialSchema,
  shading: RenderShading = 'rendered',
): THREE.Material {
  const props = resolveMaterial(material)
  const architectural =
    !props.transparent && isContinuousFinish(material?.preset, material?.texture?.url)
  const glassPreset = material?.preset === 'glass'
  const cacheKey = `${getCacheKey(props, shading)}-${getTextureKey(material)}-${glassPreset}-${architectural}`

  if (materialCache.has(cacheKey)) {
    return materialCache.get(cacheKey)!
  }

  const texture = material?.texture?.url ? material.texture : undefined
  const materialParams: {
    color: string
    map?: THREE.Texture
    opacity: number
    side: THREE.Side
    transparent: boolean
  } = {
    color: props.color,
    opacity: props.opacity,
    transparent: props.transparent,
    side: sideMap[props.side],
  }

  const syncMap = texture ? getSyncNativeTexture(texture, texture.url, 'map') : null
  if (syncMap) materialParams.map = syncMap

  let threeMaterial: MeshLambertNodeMaterial | MeshStandardNodeMaterial
  if (shading === 'solid') {
    threeMaterial = new MeshLambertNodeMaterial(materialParams)
  } else {
    const standard = new MeshStandardNodeMaterial({
      ...materialParams,
      roughness: props.roughness,
      metalness: props.metalness,
    })
    if (texture?.normalMap) {
      const syncNormal = getSyncNativeTexture(texture, texture.normalMap, 'normalMap')
      if (syncNormal) standard.normalMap = syncNormal
      else queueNativeKtx2Slot(standard, texture, texture.normalMap, 'normalMap')
      const normalScale = texture.normalScale ?? 1
      standard.normalScale.set(normalScale, normalScale)
    }
    if (texture?.bumpMap) {
      const syncBump = getSyncNativeTexture(texture, texture.bumpMap, 'bumpMap')
      if (syncBump) standard.bumpMap = syncBump
      else queueNativeKtx2Slot(standard, texture, texture.bumpMap, 'bumpMap')
      standard.bumpScale = texture.bumpScale ?? 1
    }
    applyFinishDetail(standard, architectural, !!texture?.normalMap)
    threeMaterial = standard
  }

  if (texture && !syncMap) {
    queueNativeKtx2Slot(threeMaterial, texture, texture.url, 'map')
  }

  // Explicit source transparency keeps its opacity; the glass preset owns this styling.
  if (glassPreset) maybeApplyGlassFresnel(threeMaterial)
  threeMaterial.userData.__pascalCachedMaterial = true
  materialCache.set(cacheKey, threeMaterial)
  return threeMaterial
}

/**
 * Cache-signature fragment for a catalog preset ref. Dynamic library
 * materials (AI-generated `library:mtl_*`) register asynchronously, so a ref
 * that fails to resolve is NOT static content: tag it so signature-keyed
 * material caches re-resolve once the library registers instead of pinning
 * the dangling-ref fallback for the whole session.
 */
export function materialPresetRefSignature(ref: string): string {
  return getMaterialPresetByRef(ref) || parseMaterialColor(ref) ? ref : `${ref}#unresolved`
}

/**
 * Resolve a MaterialRef ('library:<id>' | 'scene:<id>') or a plain '#rrggbb'
 * colour to a three.js material; the colour paints like
 * `material: { properties: { color } }`. Returns null for an unknown / dangling
 * ref so callers fall back to the slot's default (authored material, then
 * themed default). Never throws.
 */
export function resolveMaterialRef(
  ref: string | undefined,
  sceneMaterials: Record<SceneMaterialId, SceneMaterial> | undefined,
  shading: RenderShading = 'rendered',
): THREE.Material | null {
  const color = parseMaterialColor(ref)
  if (color) return createMaterial(materialColorPaint(color), shading)
  const parsed = parseMaterialRef(ref)
  if (!parsed) return null
  if (parsed.kind === 'library') return createMaterialFromPresetRef(ref, shading)
  const sceneMaterial = sceneMaterials?.[parsed.id as SceneMaterialId]
  if (!sceneMaterial) return null
  return createMaterial(sceneMaterial.material, shading)
}

/**
 * Resolve a node kind's declared slot default — either a catalog `library:<id>`
 * finish or a flat `#rrggbb` colour — to a renderable material. Shared by the
 * procedural kinds whose colored-mode unpainted appearance comes from a
 * declarative default (slab, wall).
 */
let slotDefaultOverrides: Readonly<Record<string, string>> | null = null

/**
 * Swaps declared slot DEFAULTS (never painted refs) for another finish, e.g.
 * the worker thumbnail renders unpainted walls as plaster instead of the
 * prepared-drywall default. Must be set before the scene builds its
 * materials; `null` restores the declared defaults.
 */
export function setSlotDefaultOverrides(overrides: Readonly<Record<string, string>> | null) {
  slotDefaultOverrides = overrides
}

/** A declared slot default after `setSlotDefaultOverrides`. */
export function resolveSlotDefaultRef(slotDefault: string): string {
  return slotDefaultOverrides?.[slotDefault] ?? slotDefault
}

export { SOLAR_PANEL_DEFAULT_REF } from './geometry-material-refs'

export function createSolarPanelTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null

  const size = 256
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  ctx.fillStyle = '#dde3ec'
  ctx.fillRect(0, 0, size, size)

  const pad = size * 0.04
  const x = pad
  const y = pad
  const cellW = size - pad * 2
  const cellH = size - pad * 2
  const chamfer = cellW * 0.16

  ctx.beginPath()
  ctx.moveTo(x + chamfer, y)
  ctx.lineTo(x + cellW - chamfer, y)
  ctx.lineTo(x + cellW, y + chamfer)
  ctx.lineTo(x + cellW, y + cellH - chamfer)
  ctx.lineTo(x + cellW - chamfer, y + cellH)
  ctx.lineTo(x + chamfer, y + cellH)
  ctx.lineTo(x, y + cellH - chamfer)
  ctx.lineTo(x, y + chamfer)
  ctx.closePath()

  const grad = ctx.createLinearGradient(x, y, x + cellW, y + cellH)
  grad.addColorStop(0, '#0f1b3a')
  grad.addColorStop(1, '#162546')
  ctx.fillStyle = grad
  ctx.fill()

  ctx.save()
  ctx.clip()
  ctx.strokeStyle = 'rgba(120, 150, 200, 0.10)'
  ctx.lineWidth = 0.5
  const fingers = 16
  for (let f = 1; f < fingers; f++) {
    const fx = x + (cellW * f) / fingers
    ctx.beginPath()
    ctx.moveTo(fx, y)
    ctx.lineTo(fx, y + cellH)
    ctx.stroke()
  }

  ctx.strokeStyle = 'rgba(200, 210, 225, 0.35)'
  ctx.lineWidth = Math.max(1, cellH * 0.008)
  for (let b = 1; b <= 2; b++) {
    const by = y + (cellH * b) / 3
    ctx.beginPath()
    ctx.moveTo(x, by)
    ctx.lineTo(x + cellW, by)
    ctx.stroke()
  }
  ctx.restore()

  const tex = new THREE.CanvasTexture(canvas)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.anisotropy = 8
  tex.needsUpdate = true
  return tex
}

export function getSolarPanelDefaultMaterial(shading: RenderShading = 'rendered'): THREE.Material {
  const cacheKey = `solar-panel-cells-${shading}`
  const cached = defaultMaterialCache.get(cacheKey)
  if (cached) return cached

  let map = textureCache.get(SOLAR_PANEL_DEFAULT_REF) ?? null
  if (!map) {
    map = createSolarPanelTexture()
    if (map) textureCache.set(SOLAR_PANEL_DEFAULT_REF, map)
  }

  const color = new THREE.Color(map ? 0xffffff : 0x0c0c1f)
  const material =
    shading === 'solid'
      ? new MeshLambertNodeMaterial({ color, side: THREE.FrontSide })
      : new MeshStandardNodeMaterial({
          color,
          roughness: 0.22,
          metalness: 0.35,
          side: THREE.FrontSide,
        })
  if (map) material.map = map
  material.userData.__pascalCachedMaterial = true
  defaultMaterialCache.set(cacheKey, material)
  return material
}

export function resolveSlotDefaultMaterial(
  slotDefault: string,
  shading: RenderShading = 'rendered',
  roughness = 0.9,
): THREE.Material {
  slotDefault = resolveSlotDefaultRef(slotDefault)
  if (slotDefault === SOLAR_PANEL_DEFAULT_REF) {
    return getSolarPanelDefaultMaterial(shading)
  }
  if (parseMaterialRef(slotDefault)?.kind === 'library') {
    return (
      createMaterialFromPresetRef(slotDefault, shading) ??
      cachedDefaultMaterial(`slot-#ffffff-${roughness}`, '#ffffff', roughness, shading)
    )
  }
  const color = slotDefault.startsWith('#') ? slotDefault.toLowerCase() : slotDefault
  return cachedDefaultMaterial(`slot-${color}-${roughness}`, color, roughness, shading)
}

export function createDefaultMaterial(
  color = '#ffffff',
  roughness = 0.9,
  shading: RenderShading = 'rendered',
  side: THREE.Side = THREE.FrontSide,
): THREE.Material {
  const resolvedSide = resolveNodeMaterialSide(side)
  if (shading === 'solid') {
    return new MeshLambertNodeMaterial({
      color,
      side: resolvedSide,
    })
  }

  return new MeshStandardNodeMaterial({
    color,
    roughness,
    metalness: 0,
    side: resolvedSide,
  })
}

function cachedDefaultMaterial(
  key: string,
  color: string,
  roughness: number,
  shading: RenderShading,
  side: THREE.Side = THREE.FrontSide,
): THREE.Material {
  const cacheKey = `${key}-${shading}`
  const cached = defaultMaterialCache.get(cacheKey)
  if (cached) return cached

  const material = createDefaultMaterial(color, roughness, shading, side)
  material.userData.__pascalCachedMaterial = true
  defaultMaterialCache.set(cacheKey, material)
  return material
}

export function createSurfaceRoleMaterial(
  role: SurfaceRole,
  preset: ColorPreset,
  side: THREE.Side = THREE.FrontSide,
  sceneThemeId?: string,
): THREE.Material {
  // DoubleSide on glazing trips the MRT back-face pipeline issue documented
  // on `glassMaterial` above — the validator rejects the back-face variant
  // for missing MRT outputs and poisons the render context (manifests as
  // "Color target has no corresponding fragment stage output" on scene
  // open). Callers that need both sides visible must rotate the host mesh 180° so the
  // FrontSide faces the viewer.
  const resolvedSide =
    role === 'glazing' ? THREE.FrontSide : resolveNodeMaterialSide(side ?? THREE.FrontSide)
  const cacheKey = `${role}-${preset}-${resolvedSide}-${sceneThemeId ?? 'base'}`
  const cached = surfaceRoleMaterialCache.get(cacheKey)
  if (cached) return cached

  const material =
    role === 'glazing'
      ? new MeshLambertNodeMaterial({
          color: resolveSurfaceColor(role, preset, sceneThemeId),
          depthWrite: false,
          opacity: 0.25,
          side: resolvedSide,
          transparent: true,
        })
      : new MeshLambertNodeMaterial({
          color: resolveSurfaceColor(role, preset, sceneThemeId),
          side: resolvedSide,
        })

  material.userData.__pascalCachedMaterial = true
  surfaceRoleMaterialCache.set(cacheKey, material)
  return material
}

export function baseMaterial(shading: RenderShading = 'rendered'): THREE.Material {
  return cachedDefaultMaterial('base', '#e9e7e3', 0.5, shading)
}

export function DEFAULT_WALL_MATERIAL(shading: RenderShading = 'rendered'): THREE.Material {
  return cachedDefaultMaterial('wall', '#e9e6e0', 0.9, shading)
}

export function DEFAULT_SLAB_MATERIAL(shading: RenderShading = 'rendered'): THREE.Material {
  return cachedDefaultMaterial('slab', '#e5e5e5', 0.8, shading)
}

export function DEFAULT_DOOR_MATERIAL(shading: RenderShading = 'rendered'): THREE.Material {
  return cachedDefaultMaterial('door', '#8b4513', 0.7, shading)
}

export function DEFAULT_WINDOW_MATERIAL(shading: RenderShading = 'rendered'): THREE.Material {
  const cacheKey = `window-${shading}`
  const cached = defaultMaterialCache.get(cacheKey)
  if (cached) return cached

  // DoubleSide on a NodeMaterial inside the MRT scene pass compiles a back-face
  // pipeline variant whose fragment outputs don't cover every MRT target — the
  // validator rejects it and poisons the render context (see the note above
  // `glassMaterial`). FrontSide; flip the consumer's back-face group 180° if a
  // back face is actually visible.
  const params = {
    color: '#87ceeb',
    opacity: 0.3,
    transparent: true,
    side: THREE.FrontSide,
  }
  const material =
    shading === 'solid'
      ? new MeshLambertNodeMaterial(params)
      : new MeshStandardNodeMaterial({
          ...params,
          roughness: 0.1,
          metalness: 0.1,
        })
  maybeApplyGlassFresnel(material)
  defaultMaterialCache.set(cacheKey, material)
  return material
}

export function DEFAULT_CEILING_MATERIAL(shading: RenderShading = 'rendered'): THREE.Material {
  return cachedDefaultMaterial('ceiling', '#ebebd3', 0.95, shading)
}

export function DEFAULT_ROOF_MATERIAL(shading: RenderShading = 'rendered'): THREE.Material {
  return cachedDefaultMaterial('roof', '#808080', 0.85, shading)
}

export function DEFAULT_SHELF_MATERIAL(shading: RenderShading = 'rendered'): THREE.Material {
  return cachedDefaultMaterial('shelf', '#e9e6e0', 0.9, shading)
}

export function DEFAULT_STAIR_MATERIAL(shading: RenderShading = 'rendered'): THREE.Material {
  return cachedDefaultMaterial('stair', '#e9e6e0', 0.9, shading)
}

export function disposeMaterial(material: THREE.Material): void {
  material.dispose()
}

type MaterialCacheCleanup = (() => void) | (() => () => void)
type MaterialCacheCleanupOptions = {
  /** The node kind whose built geometry holds this cache's materials: all its nodes rebuild. */
  rebuild?: string
}
const materialCacheCleanups = new Map<MaterialCacheCleanup, MaterialCacheCleanupOptions>()

export function registerMaterialCacheCleanup(
  cleanup: MaterialCacheCleanup,
  options: MaterialCacheCleanupOptions = {},
): () => void {
  materialCacheCleanups.set(cleanup, options)
  return () => {
    materialCacheCleanups.delete(cleanup)
  }
}

export function clearMaterialTexturePendingWork(): void {
  for (const pending of perfTextureLoads) pending.set(false)
  perfTextureLoads.clear()
}

export function clearMaterialCache(): void {
  materialCacheGeneration++
  clearMaterialTexturePendingWork()
  const previous = [
    ...materialCache.values(),
    ...defaultMaterialCache.values(),
    ...surfaceRoleMaterialCache.values(),
    ...textureCache.values(),
  ]
  materialCache.clear()
  defaultMaterialCache.clear()
  surfaceRoleMaterialCache.clear()
  textureCache.clear()
  textureLoadPromises.clear()
  pendingTextures.clear()
  failedTextures.clear()
  const disposals: Array<() => void> = []
  for (const [cleanup, { rebuild }] of materialCacheCleanups) {
    const dispose = cleanup()
    if (dispose) disposals.push(dispose)
    if (rebuild) {
      const scene = useScene.getState()
      for (const node of Object.values(scene.nodes))
        if (node.type === rebuild) scene.markDirty(node.id as AnyNodeId)
    }
  }
  // Consumers must rebuild sources and release batches before the old caches die.
  afterNextViewerFrame(() => {
    for (const resource of previous) resource.dispose()
    for (const dispose of disposals) dispose()
  }, 'materials')
}
