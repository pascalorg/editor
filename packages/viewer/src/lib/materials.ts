import { markExteriorMaterial } from './exterior-material'
import { GLASS_OPACITY_THRESHOLD } from './material-shadow'
import { markSurfaceFinish } from './surface-depth'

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
import { float, materialRoughness, mix, normalView, positionViewDirection } from 'three/tsl'
import {
  MeshLambertNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type Node,
} from 'three/webgpu'
import { isConstrainedSamplerBackend } from './daylight/sampler-budget'
import { rendererResidency, textureLayout } from './daylight/variant-registry'
import { prepareSamplerPacks, releaseSamplerPacks } from './material-sampler-pack'
import { recordCatalogueFinish } from './materials/catalogue-finish'

export { describeMaterial } from './daylight/variant-registry'

import { resolveCdnUrl } from './asset-url'
import { afterNextViewerFrame, requestViewerFrame } from './frame-demand'
import { SOLAR_PANEL_DEFAULT_REF } from './geometry-material-refs'
import { ArtifactTextureLoader, isKtx2Url, ktx2Loader, whenKtx2Ready } from './ktx2-loader'
import { applyFinishDetail, isContinuousFinish, packRoughnessMap } from './pbr-micro-detail'
import {
  applyPhysicalMasks,
  applyPomFinish,
  clearPomFinish,
  farRoughness,
  PHYSICAL_MAP_SLOTS,
  resolvePomHeight,
} from './pbr-pom'
import { pendingPerfWork } from './perf-pending-work'
import { getSceneTheme } from './scene-themes'
import { requestShadowUpdate } from './shadow-cache'
import {
  clearSharedImages,
  loadSharedImage,
  loadWithOriginFallback,
  placeTexture,
  sharedImageKey,
} from './shared-texture-images'
import { installSharedTextureUploads, shareTextureUpload } from './shared-texture-uploads'
import { stampPascalTextureRef } from './texture-reference'

installSharedTextureUploads()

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
const textureLoader = new ArtifactTextureLoader()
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

/**
 * A map that lands after its material was first drawn changes the material's pipeline key: the
 * renderer keys a texture slot by `null` or by the texture's mapping, channel, filters and wraps
 * (`RenderObject.getMaterialCacheKey`). Attached as they landed, five PBR maps rebuilt the
 * material's render objects and compiled a pipeline five times over. A batch keeps what has
 * landed until the last cold map of the same assignment settles, then attaches them together:
 * one key change, and none when every map failed.
 *
 * The wait is bounded. One map that never answers (a stalled request, an optional map on a slow
 * host) would otherwise withhold the albedo beside it for good: `MAP_BATCH_FLUSH_MS` after a map
 * lands with others still in flight, what has landed is attached, and the batch stays open for
 * the rest.
 */
type MapBatchAttach = {
  take: () => boolean
  slotChanged: boolean
  refreshFinish?: boolean
  shadows?: boolean
}

type MapBatch = {
  epoch: number
  pending: number
  attach: MapBatchAttach[]
  shadows: boolean
  disposed: boolean
  stopDisposeWatch: () => void
  settled: boolean
  flushTimer: ReturnType<typeof setTimeout> | null
}
const materialMapBatches = new WeakMap<THREE.Material, MapBatch>()
/** The batches with a flush timer running: a `WeakMap` cannot be walked to stop them. */
const timedMapBatches = new Set<MapBatch>()

export const MAP_BATCH_FLUSH_MS = 300
let mapBatchFlushMs = MAP_BATCH_FLUSH_MS

/** Shortens the partial-flush window for a test; no argument restores it. */
export function setMapBatchFlushMsForTests(ms = MAP_BATCH_FLUSH_MS): void {
  mapBatchFlushMs = ms
}

function stopMapBatchFlush(batch: MapBatch): void {
  if (batch.flushTimer === null) return
  clearTimeout(batch.flushTimer)
  batch.flushTimer = null
  timedMapBatches.delete(batch)
}

const materialAssignmentEpochs = new WeakMap<THREE.Material, number>()

/**
 * A new assignment of the material begins. The batch of the one before is superseded here, not
 * when the next cold map joins: a preset without maps, or one whose maps are all cached, joins
 * nothing, and used to leave the old window to fire and the old maps counted as pending.
 */
function bumpMaterialAssignmentEpoch(material: THREE.Material): number {
  supersedeMapBatch(material)
  releaseSamplerPacks(material)
  materialsWithTransientMiss.delete(material)
  pomHeightMaps.delete(material)
  delete material.userData.__pomPlaceholder
  if (material instanceof MeshStandardNodeMaterial) clearPomFinish(material)
  const next = (materialAssignmentEpochs.get(material) ?? 0) + 1
  materialAssignmentEpochs.set(material, next)
  return next
}

/**
 * Ends the material's open batch for good: its window is stopped, what had landed is dropped,
 * and the maps still in flight stop counting against the material. Their loads still fill the
 * texture cache; `settleMapBatch` turns their late answers away.
 */
function supersedeMapBatch(material: THREE.Material): void {
  const batch = materialMapBatches.get(material)
  if (batch) {
    stopMapBatchFlush(batch)
    batch.settled = true
    batch.disposed = true
    batch.attach.length = 0
    batch.stopDisposeWatch()
    materialMapBatches.delete(material)
  }
  if (materialPendingMaps.get(material)) {
    materialPendingMaps.set(material, 0)
    material.userData.pendingTextures = 0
  }
  if (material.userData.pendingShadowTextures) {
    material.userData.pendingShadowTextures = 0
  }
}

function mapBatchSuperseded(material: THREE.Material, batch: MapBatch): boolean {
  return (
    batch.settled || batch.disposed || batch.epoch !== (materialAssignmentEpochs.get(material) ?? 0)
  )
}

function joinMapBatch(material: THREE.Material, shadows: boolean): MapBatch {
  let batch = materialMapBatches.get(material)
  if (!batch || batch.settled) {
    const created: MapBatch = {
      epoch: materialAssignmentEpochs.get(material) ?? 0,
      pending: 0,
      attach: [],
      shadows: false,
      disposed: false,
      stopDisposeWatch: () => material.removeEventListener('dispose', onDispose),
      settled: false,
      flushTimer: null,
    }
    // A material disposed while its maps were in flight (a preview swapped to another material)
    // takes nothing: a late clone would never be freed.
    const onDispose = () => supersedeMapBatch(material)
    material.addEventListener('dispose', onDispose)
    materialMapBatches.set(material, created)
    batch = created
  }
  batch.pending++
  batch.shadows ||= shadows
  materialPendingMaps.set(material, (materialPendingMaps.get(material) ?? 0) + 1)
  material.userData.pendingTextures = (material.userData.pendingTextures ?? 0) + 1
  material.userData.pendingShadowTextures =
    (material.userData.pendingShadowTextures ?? 0) + (shadows ? 1 : 0)
  return batch
}

/**
 * One load of the batch ended, so the material's pending counts come down. `attach` is absent
 * when the load failed; it returns whether it took. `textureKey` is the load's texture cache
 * key. An answer for a superseded batch is dropped whole: its counts were already reset.
 */
function settleMapBatch(
  material: THREE.Material,
  batch: MapBatch,
  textureKey: string,
  attach: MapBatchAttach | null,
  shadows = false,
): void {
  if (mapBatchSuperseded(material, batch)) return
  materialPendingMaps.set(material, Math.max(0, (materialPendingMaps.get(material) ?? 1) - 1))
  material.userData.pendingTextures = Math.max(0, (material.userData.pendingTextures ?? 1) - 1)
  if (attach) {
    attach.shadows = shadows
    batch.attach.push(attach)
  } else {
    if (shadows) {
      material.userData.pendingShadowTextures = Math.max(
        0,
        (material.userData.pendingShadowTextures ?? 1) - 1,
      )
    }
    if (transientTextureMisses.has(textureKey)) materialsWithTransientMiss.add(material)
  }
  batch.pending--
  if (batch.pending > 0) {
    if (
      attach &&
      batch.flushTimer === null &&
      !batch.disposed &&
      materialMapBatches.get(material) === batch
    ) {
      batch.flushTimer = setTimeout(() => {
        batch.flushTimer = null
        timedMapBatches.delete(batch)
        attachLandedMaps(material, batch)
      }, mapBatchFlushMs)
      timedMapBatches.add(batch)
    }
    return
  }
  stopMapBatchFlush(batch)
  batch.settled = true
  batch.stopDisposeWatch()
  const attached = attachLandedMaps(material, batch)
  if (!attached && material.userData.__pomPlaceholder && isCommonMaterial(material)) {
    const preset = appliedPresets.get(material)
    if (preset && applyPresetFinish(material, preset)) {
      material.needsUpdate = true
      materialTextureVersion++
      requestViewerFrame('material-texture')
    }
  }
}

function attachLandedMaps(material: THREE.Material, batch: MapBatch): boolean {
  let attached = false
  let slotChanged = false
  let refreshFinish = false
  let attachedShadowCount = 0
  for (const entry of batch.attach) {
    if (entry.shadows) attachedShadowCount++
    if (entry.take()) {
      attached = true
      slotChanged ||= entry.slotChanged
      refreshFinish ||= Boolean(entry.refreshFinish)
    }
  }
  batch.attach.length = 0
  if (attachedShadowCount > 0) {
    material.userData.pendingShadowTextures = Math.max(
      0,
      (material.userData.pendingShadowTextures ?? attachedShadowCount) - attachedShadowCount,
    )
  }
  if (!attached) return false
  let finishChanged = false
  if (refreshFinish && isCommonMaterial(material)) {
    const preset = appliedPresets.get(material)
    if (preset) finishChanged = applyPresetFinish(material, preset)
  }
  if (slotChanged || finishChanged) {
    material.needsUpdate = true
  }
  materialTextureVersion++
  if (batch.shadows) requestShadowUpdate('material', 'derived')
  requestViewerFrame('material-texture')
  return true
}

/**
 * Texture cache keys whose last load failed on an answer that may pass, from any address asked
 * (see `isPermanentMiss` in `shared-texture-images`), and the materials left without such a map. A
 * cached material is otherwise handed out bare until the next cache clear: it asks again when next
 * requested.
 */
const transientTextureMisses = new Set<string>()
let materialsWithTransientMiss = new WeakSet<THREE.Material>()

/** Conservative capture readiness across the current material cache. */
export function materialTextureLoadState(): { pending: number; failed: number } {
  return { pending: pendingTextures.size + textureLoadPromises.size, failed: failedTextures.size }
}

function loadTexture(
  url: string,
  key: string,
  imageKey: string,
  affectsShadows = false,
): THREE.Texture {
  const generation = materialCacheGeneration
  const finish = beginMaterialTextureLoad()
  pendingTextures.add(key)
  try {
    const texture = loadSharedImage(
      textureLoader,
      url,
      imageKey,
      (loaded) => {
        loaded.userData.pendingLoad = false
        if (affectsShadows) requestShadowUpdate('material', 'derived')
        requestViewerFrame('material-texture')
        finish()
        if (generation !== materialCacheGeneration) return
        pendingTextures.delete(key)
        failedTextures.delete(key)
        enqueueTexturePrewarm(loaded)
      },
      () => {
        finish()
        if (generation !== materialCacheGeneration) return
        pendingTextures.delete(key)
        failedTextures.add(key)
      },
    )
    texture.userData.pendingLoad = pendingTextures.has(key)
    return shareTextureUpload(texture)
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

type PhysicalMapSlot = (typeof PHYSICAL_MAP_SLOTS)[number]
const physicalTextureMaps = PHYSICAL_MAP_SLOTS.map((slot): [PhysicalMapSlot, PhysicalMapSlot] => [
  slot,
  slot,
])

function needsPhysical(
  props: MaterialProperties | MaterialMapProperties,
  maps?: MaterialTexture | MaterialPresetPayload['maps'],
) {
  return (
    (props.clearcoat ?? 0) > 0 ||
    (props.iridescence ?? 0) > 0 ||
    (props.anisotropy ?? 0) > 0 ||
    (props.sheen ?? 0) > 0 ||
    (props.transmission ?? 0) > 0 ||
    (props.ior !== undefined && props.ior !== 1.5) ||
    (props.specularIntensity !== undefined && props.specularIntensity !== 1) ||
    (props.specularColor !== undefined && props.specularColor !== '#ffffff') ||
    (!!maps && PHYSICAL_MAP_SLOTS.some((slot) => !!maps[slot]))
  )
}

function applyPhysicalProperties(
  material: MeshPhysicalNodeMaterial | THREE.MeshPhysicalMaterial,
  props: MaterialProperties | MaterialMapProperties,
  maps?: MaterialTexture | MaterialPresetPayload['maps'],
) {
  material.clearcoat =
    props.clearcoat ?? (maps?.clearcoatMap || maps?.clearcoatRoughnessMap ? 1 : 0)
  material.clearcoatRoughness = props.clearcoatRoughness ?? (maps?.clearcoatRoughnessMap ? 1 : 0)
  material.iridescence =
    props.iridescence ?? (maps?.iridescenceMap || maps?.iridescenceThicknessMap ? 1 : 0)
  material.iridescenceIOR = props.iridescenceIOR ?? 1.3
  material.iridescenceThicknessMinimum = props.iridescenceThicknessMinimum ?? 100
  material.iridescenceThicknessMaximum = props.iridescenceThicknessMaximum ?? 400
  material.anisotropy = props.anisotropy ?? (maps?.anisotropyMap ? 0.9 : 0)
  material.anisotropyRotation = props.anisotropyRotation ?? 0
  material.sheen = props.sheen ?? (maps?.sheenColorMap || maps?.sheenRoughnessMap ? 1 : 0)
  material.sheenColor.set(props.sheenColor ?? '#ffffff')
  material.sheenRoughness = props.sheenRoughness ?? 1
  material.ior = props.ior ?? 1.5
  material.specularIntensity = props.specularIntensity ?? 1
  material.specularColor.set(props.specularColor ?? '#ffffff')
  material.transmission = props.transmission ?? 0
  material.thickness = props.thickness ?? (maps?.thicknessMap ? 1 : 0)
  material.attenuationColor.set(props.attenuationColor ?? '#ffffff')
  material.attenuationDistance = props.attenuationDistance ?? Infinity
  material.dispersion = props.dispersion ?? 0
}

// In-place preview/preset consumers already hold the original material. Switch only
// the built-in node classes, preserving identity, listeners, viewport state and maps.
// The physical constructor initializes r187's accessors and all of its extra slots.
function switchPhysicalModel(material: CommonMaterial, physical: boolean) {
  if (!(material instanceof MeshStandardNodeMaterial)) return
  const prototype = Object.getPrototypeOf(material)
  if (
    prototype !== MeshStandardNodeMaterial.prototype &&
    prototype !== MeshPhysicalNodeMaterial.prototype
  )
    return
  const wasPhysical = material instanceof MeshPhysicalNodeMaterial
  if (physical === wasPhysical) return
  if (material.userData.__pascalCachedMaterial) {
    for (const [key, value] of materialCache) if (value === material) materialCache.delete(key)
  }
  if (physical) {
    const defaults = new MeshPhysicalNodeMaterial()
    for (const [key, value] of Object.entries(defaults)) {
      if (!Object.hasOwn(material, key)) Reflect.set(material, key, value)
    }
    Object.setPrototypeOf(material, MeshPhysicalNodeMaterial.prototype)
    if (material.userData.isGlass) {
      material.opacityNode = null
      delete material.userData.isGlass
      material.envMapIntensity = 1
    }
  } else {
    const standard = new MeshStandardNodeMaterial()
    for (const key of Object.keys(new MeshPhysicalNodeMaterial())) {
      if (!Object.hasOwn(standard, key)) Reflect.deleteProperty(material, key)
    }
    Object.setPrototypeOf(material, MeshStandardNodeMaterial.prototype)
  }
  material.needsUpdate = true
}

type TextureSlot =
  | PhysicalMapSlot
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

type PresetCacheSlot = TextureSlot | 'pomHeight'

const SRGB_TEXTURE_SLOTS: PresetCacheSlot[] = ['map', 'emissiveMap', 'sheenColorMap']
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
const PHYSICAL_TEXTURE_SLOTS = [...TEXTURE_SLOTS, ...PHYSICAL_MAP_SLOTS]
function textureSlots(material: THREE.Material) {
  return material instanceof MeshPhysicalNodeMaterial ||
    material instanceof THREE.MeshPhysicalMaterial
    ? PHYSICAL_TEXTURE_SLOTS
    : TEXTURE_SLOTS
}

function getTextureChannel(slot?: PresetCacheSlot, aoMapChannel?: 0 | 2): number {
  if (slot === 'aoMap') {
    return aoMapChannel === 2 ? 2 : 0
  }
  if (slot === 'lightMap') {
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
  const wrap =
    texture.wrapS || texture.wrapT || texture.flipY !== undefined
      ? `-w:${texture.wrapS ?? 'Repeat'},${texture.wrapT ?? 'Repeat'},${texture.flipY ?? 'default'}`
      : ''
  const normal = texture.normalMap ? `-n:${texture.normalMap}*${texture.normalScale ?? 1}` : ''
  const bump = texture.bumpMap ? `-b:${texture.bumpMap}*${texture.bumpScale ?? 1}` : ''
  const rough = texture.roughnessMap ? `-r:${texture.roughnessMap}` : ''
  const metal = texture.metalnessMap ? `-m:${texture.metalnessMap}` : ''
  const ao = texture.aoMap
    ? `-a:${texture.aoMap}*${texture.aoMapIntensity ?? 1}@${getTextureChannel('aoMap', texture.aoMapChannel)}`
    : ''
  const disp = texture.displacementMap
    ? `-d:${texture.displacementMap}*${texture.displacementScale ?? 0.02}`
    : ''
  const physical = PHYSICAL_MAP_SLOTS.some((slot) => texture[slot])
    ? `-physical:${JSON.stringify(PHYSICAL_MAP_SLOTS.map((slot) => texture[slot]))}`
    : ''
  return `${texture.url}-${getPlacementKey(texture)}${wrap}${normal}${bump}${rough}${metal}${ao}${disp}${physical}`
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
    if (texture.version > 0) texture.version++
  }
  for (const source of textureCache.values()) {
    update(source)
    update(packedMaps.get(source))
  }
  for (const material of materialCache.values()) {
    for (const slot of textureSlots(material)) update((material as TextureMaterial)[slot])
  }
}

type NativeTextureSlot =
  | PhysicalMapSlot
  | 'map'
  | 'normalMap'
  | 'bumpMap'
  | 'roughnessMap'
  | 'metalnessMap'
  | 'aoMap'
  | 'displacementMap'

function nativeTextureCacheKey(
  textureConfig: MaterialTexture,
  url: string,
  slot: NativeTextureSlot,
): string {
  const wrapS = textureConfig.wrapS ?? 'Repeat'
  const wrapT = textureConfig.wrapT ?? 'Repeat'
  const flipY = textureConfig.flipY === undefined ? 'default' : String(textureConfig.flipY)
  const ch = slot === 'aoMap' ? `@${getTextureChannel('aoMap', textureConfig.aoMapChannel)}` : ''
  return `${url}-${getPlacementKey(textureConfig)}-${wrapS}-${wrapT}-${flipY}-${slot}${ch}`
}

/** Configures wrap, anisotropy, repeat, offset, color space, and provenance on a native scene texture. */
function configureNativeTexture(
  texture: THREE.Texture,
  textureConfig: MaterialTexture,
  resolvedUrl: string,
  slot: NativeTextureSlot,
  cacheKey: string,
): THREE.Texture {
  texture.wrapS = wrapMap[textureConfig.wrapS ?? 'Repeat']
  texture.wrapT = wrapMap[textureConfig.wrapT ?? 'Repeat']
  if (textureConfig.flipY !== undefined) {
    texture.flipY = textureConfig.flipY
  }
  texture.anisotropy = pbrTextureAnisotropy

  const [repeatX, repeatY] = resolveTextureRepeat(textureConfig.repeat, textureConfig.scale)
  texture.repeat.set(repeatX, repeatY)
  texture.offset.set(...textureOffset(textureConfig))
  texture.updateMatrix()
  texture.channel = getTextureChannel(slot, textureConfig.aoMapChannel)
  texture.colorSpace = SRGB_TEXTURE_SLOTS.includes(slot) ? THREE.SRGBColorSpace : THREE.NoColorSpace
  stampPascalTextureRef(texture, {
    kind: 'project-asset',
    src: resolvedUrl,
    slot,
  })

  textureCache.set(cacheKey, texture)
  enqueueTexturePrewarm(texture)
  return texture
}

const STALE_GENERATION_ERROR = 'stale-material-cache-generation'

function loadKtx2Async(url: string, isCurrent: () => boolean): Promise<THREE.Texture> {
  return whenKtx2Ready().then(() => {
    if (!isCurrent()) throw new Error(STALE_GENERATION_ERROR)
    return ktx2Loader.loadManagedAsync(url)
  })
}

function runCachedTextureLoad(
  cacheKey: string,
  warnLabel: string,
  warnTarget: string,
  load: (isCurrent: () => boolean, onTransientMiss: () => void) => Promise<THREE.Texture>,
  configure: (texture: THREE.Texture) => THREE.Texture,
): Promise<THREE.Texture | null> {
  const existingPromise = textureLoadPromises.get(cacheKey)
  if (existingPromise) return existingPromise

  const generation = materialCacheGeneration
  const isCurrent = () => generation === materialCacheGeneration
  const finish = beginMaterialTextureLoad()
  let transientMiss = false
  let promise: Promise<THREE.Texture | null>
  promise = load(isCurrent, () => {
    transientMiss = true
  })
    .then((texture) => {
      if (textureLoadPromises.get(cacheKey) === promise) {
        textureLoadPromises.delete(cacheKey)
      }
      if (!isCurrent()) {
        return null
      }
      const owned = configure(shareTextureUpload(placeTexture(texture)))
      failedTextures.delete(cacheKey)
      transientTextureMisses.delete(cacheKey)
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
      if (transientMiss) transientTextureMisses.add(cacheKey)
      else transientTextureMisses.delete(cacheKey)
      return null
    })

  void promise.finally(finish)
  textureLoadPromises.set(cacheKey, promise)
  return promise
}

function materialTextureUrl(url: string) {
  return /^(?:asset|blob|data):/.test(url) ? url : (resolveCdnUrl(url) ?? url)
}

/** Async loader for `.ktx2` maps on `scene:mat_*` native materials; awaits renderer support detection. */
function loadNativeKtx2Texture(
  textureConfig: MaterialTexture,
  url: string,
  slot: NativeTextureSlot,
): Promise<THREE.Texture | null> {
  const resolvedUrl = materialTextureUrl(url)
  const cacheKey = nativeTextureCacheKey(textureConfig, url, slot)
  const cached = textureCache.get(cacheKey)
  if (cached) return Promise.resolve(cached)

  return runCachedTextureLoad(
    cacheKey,
    '[viewer] Failed to load native KTX2 texture',
    resolvedUrl,
    (isCurrent, onTransientMiss) =>
      loadWithOriginFallback(
        url,
        resolvedUrl,
        textureConfig.flipY,
        (target) => loadKtx2Async(target, isCurrent),
        isCurrent,
        onTransientMiss,
      ),
    (texture) => {
      configureNativeTexture(texture, textureConfig, resolvedUrl, slot, cacheKey)
      texture.version++
      return texture
    },
  )
}

function slotAffectsShadows(
  slot: PresetCacheSlot,
  { transparent, alphaTest = 0, alphaHash = false }: AlphaState,
): boolean {
  return (
    slot === 'alphaMap' ||
    slot === 'displacementMap' ||
    (slot === 'map' && (alphaTest > 0 || transparent || alphaHash))
  )
}

type AlphaState = { transparent: boolean; alphaTest?: number; alphaHash?: boolean }

function getSyncNativeTexture(
  textureConfig: MaterialTexture,
  url: string,
  slot: NativeTextureSlot,
  affectsShadows = false,
): THREE.Texture | null {
  const cacheKey = nativeTextureCacheKey(textureConfig, url, slot)
  const cached = textureCache.get(cacheKey)
  if (cached) return cached

  const resolvedUrl = materialTextureUrl(url)
  if (isKtx2Url(resolvedUrl)) return null

  const imageKey = sharedImageKey(resolvedUrl, textureConfig.flipY)
  const texture = loadTexture(resolvedUrl, cacheKey, imageKey, affectsShadows)
  return configureNativeTexture(texture, textureConfig, resolvedUrl, slot, cacheKey)
}

function queueNativeKtx2Slot(
  material: CommonMaterial,
  textureConfig: MaterialTexture,
  url: string,
  slot: NativeTextureSlot,
) {
  const generation = materialCacheGeneration
  const shadowsSlot = slotAffectsShadows(slot, material)
  const batch = joinMapBatch(material, shadowsSlot)
  // Settles either way, so the material's pending counts always come down.
  void loadNativeKtx2Texture(textureConfig, url, slot)
    .catch(() => null)
    .then((texture) => {
      settleMapBatch(
        material,
        batch,
        nativeTextureCacheKey(textureConfig, url, slot),
        texture
          ? {
              slotChanged: true,
              take: () => {
                if (generation !== materialCacheGeneration) return false
                ;(material as TextureMaterial)[slot] = texture
                if (material instanceof MeshPhysicalNodeMaterial) applyPhysicalMasks(material)
                return true
              },
            }
          : null,
        shadowsSlot,
      )
    })
}

const NATIVE_TEXTURE_MAPS: Array<[NativeTextureSlot, keyof MaterialTexture]> = [
  ['map', 'url'],
  ['normalMap', 'normalMap'],
  ['bumpMap', 'bumpMap'],
  ['roughnessMap', 'roughnessMap'],
  ['metalnessMap', 'metalnessMap'],
  ['aoMap', 'aoMap'],
  ['displacementMap', 'displacementMap'],
]
const NATIVE_PHYSICAL_MAPS = [...NATIVE_TEXTURE_MAPS, ...physicalTextureMaps]

/**
 * A cached scene material left without a KTX2 map by an answer that may pass asks for it again.
 * Only an empty slot is queued: an image map always holds its texture, loaded or not.
 */
function retryTransientNativeMaps(material: THREE.Material, textureConfig: MaterialTexture) {
  if (!materialsWithTransientMiss.has(material) || !materialMapsSettled(material)) return
  // A preset applied in place owns the slots and the miss: `retryTransientPresetMaps` answers it.
  if (appliedPresets.has(material) || !isCommonMaterial(material)) return
  materialsWithTransientMiss.delete(material)
  const maps =
    material instanceof MeshPhysicalNodeMaterial
      ? NATIVE_PHYSICAL_MAPS
      : isStandardMaterial(material)
        ? NATIVE_TEXTURE_MAPS
        : NATIVE_TEXTURE_MAPS.slice(0, 1)
  for (const [slot, field] of maps) {
    const url = textureConfig[field]
    if (typeof url === 'string' && url && (material as TextureMaterial)[slot] == null) {
      queueNativeKtx2Slot(material, textureConfig, url, slot)
    }
  }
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

function texturePropertiesMatch(
  texture: THREE.Texture,
  props: MaterialMapProperties,
  slot?: PresetCacheSlot,
): boolean {
  const expectedChannel = getTextureChannel(slot, props.aoMapChannel)
  const expectedColorSpace = SRGB_TEXTURE_SLOTS.includes(slot ?? 'map')
    ? THREE.SRGBColorSpace
    : THREE.NoColorSpace
  return (
    texture.wrapS === wrapMap[props.wrapS] &&
    texture.wrapT === wrapMap[props.wrapT] &&
    texture.anisotropy === pbrTextureAnisotropy &&
    texture.repeat.x === props.repeatX &&
    texture.repeat.y === props.repeatY &&
    texture.rotation === props.rotation &&
    texture.flipY === props.flipY &&
    texture.channel === expectedChannel &&
    texture.colorSpace === expectedColorSpace
  )
}

function applyTextureProperties(
  texture: THREE.Texture,
  props: MaterialMapProperties,
  slot?: PresetCacheSlot,
): THREE.Texture {
  const nextWrapS = wrapMap[props.wrapS]
  const nextWrapT = wrapMap[props.wrapT]
  const nextChannel = getTextureChannel(slot, props.aoMapChannel)
  const nextColorSpace = SRGB_TEXTURE_SLOTS.includes(slot ?? 'map')
    ? THREE.SRGBColorSpace
    : THREE.NoColorSpace
  const pixelsChanged =
    texture.version > 0 && (texture.flipY !== props.flipY || texture.colorSpace !== nextColorSpace)
  const uploadChanged =
    texture.version === 0 ||
    texture.wrapS !== nextWrapS ||
    texture.wrapT !== nextWrapT ||
    texture.anisotropy !== pbrTextureAnisotropy ||
    pixelsChanged
  // Other placements may draw from the same GPU texture: this one leaves it for one of its own.
  if (pixelsChanged) texture.dispose()
  texture.wrapS = nextWrapS
  texture.wrapT = nextWrapT
  texture.anisotropy = pbrTextureAnisotropy
  texture.repeat.set(props.repeatX, props.repeatY)
  texture.rotation = props.rotation
  texture.flipY = props.flipY
  texture.updateMatrix()
  texture.channel = nextChannel
  texture.colorSpace = nextColorSpace
  if (uploadChanged) texture.version++
  if (pixelsChanged) enqueueTexturePrewarm(texture)
  return texture
}

function setTextureCacheKey(texture: THREE.Texture, cacheKey: string): THREE.Texture {
  texture.userData.pascalTextureCacheKey = cacheKey
  return texture
}

function getPresetTextureCacheKey(
  path: string,
  props: MaterialMapProperties,
  slot?: PresetCacheSlot,
  composedMrSrc?: string,
): string {
  const ch = slot === 'aoMap' ? `@${getTextureChannel('aoMap', props.aoMapChannel)}` : ''
  const mr = composedMrSrc ? `:mr:${composedMrSrc}` : ''
  return `${path}-${props.repeatX}-${props.repeatY}-${props.rotation}-${props.wrapS}-${props.wrapT}-${props.flipY}-${slot ?? 'map'}${ch}${mr}`
}

function cloneOwnedTexture(
  source: THREE.Texture,
  props: MaterialMapProperties,
  slot?: PresetCacheSlot,
  composedMrSrc?: string,
): THREE.Texture {
  const texture = shareTextureUpload(placeTexture(source))
  const cacheKey = source.userData.pascalTextureCacheKey
  if (typeof cacheKey === 'string') {
    setTextureCacheKey(texture, cacheKey)
  }
  const mr = composedMrSrc ?? source.userData.pascalComposedMrSrc
  if (typeof mr === 'string') {
    texture.userData.pascalComposedMrSrc = mr
  }
  const configured = applyTextureProperties(texture, props, slot)
  enqueueTexturePrewarm(configured)
  return configured
}
function createAssignedTexture(
  source: THREE.Texture,
  props: MaterialMapProperties,
  slot: PresetCacheSlot | undefined,
  shareCached: boolean,
  composedMrSrc?: string,
): THREE.Texture {
  if (
    shareCached &&
    sharedCachedTextures.has(source) &&
    texturePropertiesMatch(source, props, slot) &&
    (!composedMrSrc || source.userData.pascalComposedMrSrc === composedMrSrc)
  ) {
    enqueueTexturePrewarm(source)
    return source
  }
  return cloneOwnedTexture(source, props, slot, composedMrSrc)
}

function applyTexturePropertiesToMaterial(material: CommonMaterial, props: MaterialMapProperties) {
  const slots = isStandardMaterial(material) ? textureSlots(material) : (['map'] as const)
  const textureMaterial = material as TextureMaterial

  for (const slot of slots) {
    const texture = textureMaterial[slot as TextureSlot]
    if (!texture) continue
    if (texturePropertiesMatch(texture, props, slot as TextureSlot)) continue
    if (sharedCachedTextures.has(texture)) {
      textureMaterial[slot as TextureSlot] = cloneOwnedTexture(texture, props, slot as TextureSlot)
    } else {
      applyTextureProperties(texture, props, slot as TextureSlot)
    }
  }
  const pomHeight = pomHeightMaps.get(material)
  if (pomHeight && !texturePropertiesMatch(pomHeight, props, 'pomHeight')) {
    if (sharedCachedTextures.has(pomHeight)) {
      pomHeightMaps.set(material, cloneOwnedTexture(pomHeight, props, 'pomHeight'))
      const preset = appliedPresets.get(material)
      if (preset) applyPresetFinish(material, preset)
    } else {
      applyTextureProperties(pomHeight, props, 'pomHeight')
    }
  }
}

function loadPresetTexture(
  path: string,
  props: MaterialMapProperties,
  slot?: PresetCacheSlot,
  composedMrSrc?: string,
): Promise<THREE.Texture | null> {
  const resolvedPath = materialTextureUrl(path)
  const cacheKey = getPresetTextureCacheKey(resolvedPath, props, slot, composedMrSrc)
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
    (isCurrent, onTransientMiss) => {
      const loadFrom = (url: string) =>
        isKtx2Url(url) ? loadKtx2Async(url, isCurrent) : textureLoader.loadAsync(url)
      return loadWithOriginFallback(
        path,
        resolvedPath,
        props.flipY,
        loadFrom,
        isCurrent,
        onTransientMiss,
      )
    },
    (texture) => {
      applyTextureProperties(texture, props, slot)
      stampPascalTextureRef(texture, {
        kind: 'material',
        src: resolvedPath,
        slot: slot ?? 'map',
      })
      if (composedMrSrc) {
        texture.userData.pascalComposedMrSrc = composedMrSrc
      }
      setTextureCacheKey(texture, cacheKey)
      textureCache.set(cacheKey, texture)
      sharedCachedTextures.add(texture)
      enqueueTexturePrewarm(texture)
      return texture
    },
  )
}

const appliedPresets = new WeakMap<THREE.Material, MaterialPresetPayload>()
const packedMaps = new WeakMap<THREE.Texture, THREE.DataTexture | null>()
let pomHeightMaps = new WeakMap<THREE.Material, THREE.Texture>()
let sharedCachedTextures = new WeakSet<THREE.Texture>()

export function isSharedCachedTexture(texture: unknown): boolean {
  return Boolean(texture && sharedCachedTextures.has(texture as THREE.Texture))
}

const MAX_PREWARM_RETRIES = 3
type UploadOwner = NonNullable<ReturnType<typeof rendererResidency>>
type UploadJob = { texture: THREE.Texture; owner: UploadOwner | undefined; attempts: number }
const pendingTexturePrewarmQueue: UploadJob[] = []
let pendingUploads = new WeakMap<THREE.Texture, Map<UploadOwner | undefined, UploadJob>>()

// The engine's byte-budget adapter passes through Three's texture manager. Its
// renderer owns the device token even if the adapter is recreated every frame.
function uploadOwner(renderer: object) {
  const textures = (renderer as { _textures?: { renderer?: object } })._textures
  return rendererResidency(textures?.renderer ?? renderer)
}

type ResidentStamp = { version: number; layout: string }
let residentPrewarmVersion = new WeakMap<THREE.Texture, WeakMap<object, ResidentStamp>>()
let lastUploadOwner = new WeakMap<THREE.Texture, UploadOwner>()

function markResident(texture: THREE.Texture, renderer: object) {
  const owner = uploadOwner(renderer)
  if (!owner) return
  let residents = residentPrewarmVersion.get(texture)
  if (!residents) {
    residents = new WeakMap()
    residentPrewarmVersion.set(texture, residents)
  }
  residents.set(owner, { version: texture.version, layout: textureLayout(texture).join('|') })
  lastUploadOwner.set(texture, owner)
}
let disposedPrewarmTextures = new WeakSet<THREE.Texture>()
let trackedPrewarmDispose = new WeakSet<THREE.Texture>()

function isTextureReadyForPrewarm(texture: THREE.Texture): boolean {
  if (texture.userData?.pendingLoad === true) return false
  if (!(texture.version > 0)) return false
  const hasMipmaps = Array.isArray(texture.mipmaps) && texture.mipmaps.length > 0
  if (!texture.image && !hasMipmaps) return false
  const img = texture.image as { complete?: boolean } | null | undefined
  if (img && img.complete === false) return false
  return true
}

function isTextureGpuResident(texture: THREE.Texture, renderer?: unknown): boolean {
  if (disposedPrewarmTextures.has(texture)) return false
  if (!isTextureReadyForPrewarm(texture)) return false
  const r = renderer as {
    _textures?: {
      has?: (t: THREE.Texture) => boolean
      get?: (
        t: THREE.Texture,
      ) => { initialized?: boolean; version?: number; isDefaultTexture?: boolean } | undefined
    }
  } | null
  const owner = r ? uploadOwner(r) : lastUploadOwner.get(texture)
  if (!owner || owner.lost) return false
  const stamp = residentPrewarmVersion.get(texture)?.get(owner)
  if (stamp && stamp.layout !== textureLayout(texture).join('|')) return false
  if (r?._textures?.get) {
    if (r._textures.has?.(texture) === false) return false
    const state = r._textures.get(texture)
    return (
      state?.initialized === true && !state.isDefaultTexture && state.version === texture.version
    )
  }
  return stamp?.version === texture.version
}

export function enqueueTexturePrewarm(texture: THREE.Texture, renderer?: object): boolean {
  if (!isTextureReadyForPrewarm(texture)) return false
  // Three permits reusing a disposed texture. Only a new explicit request revives it.
  disposedPrewarmTextures.delete(texture)
  if (isTextureGpuResident(texture, renderer)) return false
  const owner = renderer ? uploadOwner(renderer) : undefined
  if (owner === null) return false
  let jobs = pendingUploads.get(texture)
  if (jobs?.has(owner)) return false
  if (!jobs) {
    jobs = new Map()
    pendingUploads.set(texture, jobs)
  }
  const job = { texture, owner, attempts: 0 }
  jobs.set(owner, job)
  if (!trackedPrewarmDispose.has(texture)) {
    trackedPrewarmDispose.add(texture)
    texture.addEventListener?.('dispose', () => {
      disposedPrewarmTextures.add(texture)
      pendingUploads.delete(texture)
      residentPrewarmVersion.delete(texture)
      lastUploadOwner.delete(texture)
    })
  }
  const wasEmpty = pendingTexturePrewarmQueue.length === 0
  pendingTexturePrewarmQueue.push(job)
  if (wasEmpty) {
    requestViewerFrame('texture-prewarm')
  }
  return true
}

function collectMaterialTextures(material: THREE.Material, renderer?: unknown): THREE.Texture[] {
  const textures: THREE.Texture[] = []
  const seen = new Set<THREE.Texture>()
  const push = (tex?: THREE.Texture | null) => {
    if (tex && !seen.has(tex)) {
      seen.add(tex)
      textures.push(tex)
    }
  }
  const textureMaterial = material as TextureMaterial
  for (const slot of textureSlots(material)) push(textureMaterial[slot])
  const height = pomHeightMaps.get(material) ?? resolvePomHeight(material)
  push(height)
  if (
    renderer &&
    material instanceof MeshStandardNodeMaterial &&
    isConstrainedSamplerBackend(renderer)
  ) {
    const packs = prepareSamplerPacks(material, height)
    push(packs.ormh)
    push(packs.tier4)
  }
  const roughKey = textureMaterial.roughnessMap?.userData?.pascalTextureCacheKey
  if (typeof roughKey === 'string') {
    const source = textureCache.get(roughKey)
    if (source) push(packedMaps.get(source))
  }
  return textures
}

/** Enqueues all ready, non-resident textures on the given material(s) for progressive GPU upload. */
export function enqueueMaterialPrewarm(
  material: THREE.Material | THREE.Material[] | null | undefined,
  renderer?: object,
): number {
  if (!material) return 0
  const materials = Array.isArray(material) ? material : [material]
  let queued = 0
  for (const entry of materials) {
    for (const tex of collectMaterialTextures(entry, renderer)) {
      if (enqueueTexturePrewarm(tex, renderer)) queued++
    }
  }
  return queued
}

/**
 * Returns whether every declared map on `material` has settled and its attached textures are
 * resident on the GPU at their current versions (checking `renderer._textures` when provided,
 * plus prewarm residency tracking).
 */
export function areMaterialTexturesResident(
  material: THREE.Material | THREE.Material[] | null | undefined,
  renderer?: unknown,
): boolean {
  if (!material) return true
  const materials = Array.isArray(material) ? material : [material]
  for (const entry of materials) {
    if (!materialMapsSettled(entry) || Number(entry.userData?.pendingTextures) > 0) {
      return false
    }
    for (const tex of collectMaterialTextures(entry, renderer)) {
      if (!isTextureGpuResident(tex, renderer)) return false
    }
  }
  return true
}

export function hasPendingTexturePrewarm(renderer?: unknown): boolean {
  if (!renderer) return pendingTexturePrewarmQueue.length > 0
  const r = renderer as {
    initTexture?: (texture: THREE.Texture) => void
    _initialized?: boolean
  } | null
  if (!r || typeof r.initTexture !== 'function' || r._initialized === false) {
    return false
  }
  const current = uploadOwner(r)
  if (!current) return false
  return pendingTexturePrewarmQueue.some((job) => !job.owner || job.owner === current)
}

/**
 * Progressively initializes newly loaded PBR textures on the active WebGPU/Three renderer
 * ahead of first draw so offscreen camera transitions (e.g. entering Drone inside the atrium)
 * do not stall decoding and mipmap-generating dozens of 1024px textures in one frame.
 * Transient upload failures are re-queued up to {@link MAX_PREWARM_RETRIES} times instead of
 * being dropped permanently.
 */
export function drainTexturePrewarmQueue(renderer: unknown, maxCount = 2): number {
  const r = renderer as {
    initTexture?: (texture: THREE.Texture) => void
    _initialized?: boolean
  } | null
  if (!r || typeof r.initTexture !== 'function' || r._initialized === false) {
    return 0
  }
  const current = uploadOwner(r)
  if (!current) return 0
  let uploaded = 0
  // Inspect each entry at most once. Another view's upload must remain pending, and
  // a transient failure must wait for the next drain instead of consuming the budget.
  let remaining = pendingTexturePrewarmQueue.length
  while (uploaded < maxCount && remaining-- > 0) {
    const job = pendingTexturePrewarmQueue.shift()!
    const { texture, owner } = job
    const jobs = pendingUploads.get(texture)
    if (jobs?.get(owner) !== job) continue
    if (owner?.lost || !isTextureReadyForPrewarm(texture)) {
      jobs.delete(owner)
      continue
    }
    if (owner && owner !== current) {
      pendingTexturePrewarmQueue.push(job)
      continue
    }
    try {
      if (!isTextureGpuResident(texture, r)) {
        r.initTexture(texture)
        uploaded++
      }
      markResident(texture, r)
    } catch {
      job.attempts++
      if (job.attempts < MAX_PREWARM_RETRIES) {
        pendingTexturePrewarmQueue.push(job)
        requestViewerFrame('texture-prewarm')
        continue
      }
    }
    jobs.delete(owner)
  }
  return uploaded
}

const pomHeightPlaceholders = new Map<string, THREE.DataTexture>()

function getPomHeightPlaceholder(props: MaterialMapProperties): THREE.DataTexture {
  const wrapS = wrapMap[props.wrapS]
  const wrapT = wrapMap[props.wrapT]
  const key = `${wrapS}:${wrapT}`
  const existing = pomHeightPlaceholders.get(key)
  if (existing) return existing
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat)
  tex.colorSpace = THREE.NoColorSpace
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.wrapS = wrapS
  tex.wrapT = wrapT
  tex.generateMipmaps = true
  tex.needsUpdate = true
  pomHeightPlaceholders.set(key, tex)
  return tex
}

// Filter the existing packed or macro finish once per shared graph. Only our
// wrappers may be removed on repaint, never caller-provided roughness nodes.
const filteredFinishes = new WeakMap<Node, Node>()
const farFinishNodes = new WeakSet<Node>()

function applySurfaceFinish(
  material: MeshStandardNodeMaterial,
  architectural: boolean,
  hasNormalMap: boolean,
  packed?: THREE.DataTexture,
) {
  const previous = material.roughnessNode
  applyFinishDetail(material, architectural, hasNormalMap, packed)
  if (
    !(material instanceof MeshPhysicalNodeMaterial) ||
    material.transparent ||
    !(material.clearcoat || material.iridescence || material.anisotropy) ||
    (previous && previous === material.roughnessNode)
  )
    return

  const base = material.roughnessNode ?? materialRoughness
  let filtered = filteredFinishes.get(base)
  if (!filtered) {
    filtered = farRoughness(base as Node<'float'>)
    filteredFinishes.set(base, filtered)
    farFinishNodes.add(filtered)
  }
  material.roughnessNode = filtered
}

function applyPresetFinish(material: CommonMaterial, preset: MaterialPresetPayload): boolean {
  if (!(material instanceof MeshStandardNodeMaterial)) return false
  const prevColorNode = material.colorNode
  const prevNormalNode = material.normalNode
  const prevRoughnessNode = material.roughnessNode
  const prevMetalnessNode = material.metalnessNode
  const prevAoNode = material.aoNode
  const finishChanged = () =>
    prevColorNode !== material.colorNode ||
    prevNormalNode !== material.normalNode ||
    prevRoughnessNode !== material.roughnessNode ||
    prevMetalnessNode !== material.metalnessNode ||
    prevAoNode !== material.aoNode

  if (prevRoughnessNode && farFinishNodes.has(prevRoughnessNode)) material.roughnessNode = null
  const pomHeight = pomHeightMaps.get(material)
  const pomScale = preset.manifest?.pomRecommendedScale ?? (pomHeight ? 0.018 : 0)
  if (pomHeight && pomScale > 0 && !material.transparent) {
    delete material.userData.__pomPlaceholder
    if (applyPomFinish(material, pomHeight, pomScale)) return finishChanged()
  }
  if (
    preset.maps.pomHeightMap &&
    !pomHeight &&
    !material.transparent &&
    !materialMapsSettled(material)
  ) {
    const placeholder = getPomHeightPlaceholder(preset.mapProperties)
    const wired = (
      applyPomFinish as (
        target: MeshStandardNodeMaterial,
        heightMap: THREE.Texture | null | undefined,
        scale: number,
        options?: { keepGraphAtZero?: boolean },
      ) => boolean
    )(material, placeholder, 0, { keepGraphAtZero: true })
    if (wired) {
      material.userData.__pomPlaceholder = true
      return finishChanged()
    }
  }
  delete material.userData.__pomPlaceholder
  clearPomFinish(material)
  const mapKey = material.roughnessMap?.userData.pascalTextureCacheKey
  const source = textureCache.get(mapKey)
  const { roughnessMap, ...otherMaps } = preset.maps
  // Combined ORM maps and arbitrary imported textures keep their original binding.
  const dedicated = roughnessMap && !Object.values(otherMaps).includes(roughnessMap)
  if (source && dedicated && !packedMaps.has(source)) {
    const packed = packRoughnessMap(source)
    packedMaps.set(source, packed ?? null)
    if (packed) {
      enqueueTexturePrewarm(packed)
      source.addEventListener('dispose', () => packed.dispose())
    }
  }
  applySurfaceFinish(
    material,
    !material.transparent && isContinuousFinish(undefined, preset.maps.albedoMap),
    !!preset.maps.normalMap,
    source && dedicated ? (packedMaps.get(source) ?? undefined) : undefined,
  )
  return finishChanged()
}

function queuePomHeightAssignment(
  material: CommonMaterial,
  path: string | undefined,
  props: MaterialMapProperties,
) {
  if (!path) {
    if (pomHeightMaps.delete(material)) {
      if (material instanceof MeshStandardNodeMaterial) clearPomFinish(material)
      material.needsUpdate = true
      materialTextureVersion++
    }
    return
  }

  const resolvedPath = materialTextureUrl(path)
  const cacheKey = getPresetTextureCacheKey(resolvedPath, props, 'pomHeight')
  const preset = appliedPresets.get(material)
  const shareCached = material.userData.__pascalCachedMaterial === true
  const existing = pomHeightMaps.get(material)
  if (existing?.userData.pascalTextureCacheKey === cacheKey) {
    if (texturePropertiesMatch(existing, props, 'pomHeight')) return
    if (sharedCachedTextures.has(existing)) {
      pomHeightMaps.set(material, cloneOwnedTexture(existing, props, 'pomHeight'))
      if (preset) applyPresetFinish(material, preset)
      material.needsUpdate = true
      materialTextureVersion++
    } else {
      applyTextureProperties(existing, props, 'pomHeight')
    }
    return
  }

  const cached = textureCache.get(cacheKey)
  if (cached) {
    pomHeightMaps.set(material, createAssignedTexture(cached, props, 'pomHeight', shareCached))
    material.needsUpdate = true
    materialTextureVersion++
    return
  }

  if (pomHeightMaps.delete(material)) {
    if (material instanceof MeshStandardNodeMaterial) clearPomFinish(material)
    material.needsUpdate = true
    materialTextureVersion++
  }

  const generation = materialCacheGeneration
  const batch = joinMapBatch(material, false)
  loadPresetTexture(path, props, 'pomHeight')
    .catch(() => null)
    .then((texture) => {
      settleMapBatch(
        material,
        batch,
        cacheKey,
        texture
          ? {
              slotChanged: false,
              refreshFinish: true,
              take: () => {
                if (
                  generation !== materialCacheGeneration ||
                  !preset ||
                  appliedPresets.get(material) !== preset
                ) {
                  return false
                }
                pomHeightMaps.set(
                  material,
                  createAssignedTexture(texture, props, 'pomHeight', shareCached),
                )
                return true
              },
            }
          : null,
        false,
      )
    })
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

  const resolvedPath = materialTextureUrl(path)
  const preset = appliedPresets.get(material)
  const composedMrSrc =
    (slot === 'roughnessMap' || slot === 'metalnessMap') && preset?.maps.metallicRoughnessMap
      ? materialTextureUrl(preset.maps.metallicRoughnessMap)
      : undefined
  const cacheKey = getPresetTextureCacheKey(resolvedPath, props, slot, composedMrSrc)
  const shareCached = material.userData.__pascalCachedMaterial === true

  const existing = textureMaterial[slot]
  if (existing?.userData.pascalTextureCacheKey === cacheKey) {
    if (
      texturePropertiesMatch(existing, props, slot) &&
      (!composedMrSrc || existing.userData.pascalComposedMrSrc === composedMrSrc)
    ) {
      return
    }
    if (sharedCachedTextures.has(existing)) {
      textureMaterial[slot] = cloneOwnedTexture(existing, props, slot, composedMrSrc)
      material.needsUpdate = true
      materialTextureVersion++
    } else {
      if (composedMrSrc) existing.userData.pascalComposedMrSrc = composedMrSrc
      applyTextureProperties(existing, props, slot)
    }
    return
  }

  const cached = textureCache.get(cacheKey)
  if (cached) {
    const assigned = createAssignedTexture(cached, props, slot, shareCached, composedMrSrc)
    textureMaterial[slot] = assigned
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

  const generation = materialCacheGeneration
  const shadowsSlot = slotAffectsShadows(slot, material)
  const batch = joinMapBatch(material, shadowsSlot)
  // Settles either way, so the material's pending counts always come down.
  loadPresetTexture(path, props, slot, composedMrSrc)
    .catch(() => null)
    .then((texture) => {
      settleMapBatch(
        material,
        batch,
        cacheKey,
        texture
          ? {
              slotChanged: true,
              refreshFinish:
                slot === 'roughnessMap' ||
                Boolean(preset?.maps.pomHeightMap) ||
                slot === 'iridescenceMap' ||
                slot === 'sheenRoughnessMap',
              take: () => {
                if (
                  generation !== materialCacheGeneration ||
                  !preset ||
                  appliedPresets.get(material) !== preset
                ) {
                  return false
                }
                const assigned = createAssignedTexture(
                  texture,
                  props,
                  slot,
                  shareCached,
                  composedMrSrc,
                )
                textureMaterial[slot] = assigned
                return true
              },
            }
          : null,
        shadowsSlot,
      )
    })
}

function applyMaterialMapProperties(
  material: CommonMaterial,
  mapProperties: MaterialMapProperties & { alphaTest?: number },
) {
  // Before the maps are queued: a map of a cut-out surface shapes its shadow too.
  material.alphaTest = mapProperties.alphaTest ?? 0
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
    !(material instanceof MeshPhysicalNodeMaterial) &&
    material.transparent &&
    material.opacity < GLASS_OPACITY_THRESHOLD
  ) {
    applyGlassFresnel(material)
  }
}

const PRESET_TEXTURE_MAPS: Array<[TextureSlot, keyof MaterialPresetPayload['maps']]> = [
  ['map', 'albedoMap'],
  ['normalMap', 'normalMap'],
  ['roughnessMap', 'roughnessMap'],
  ['metalnessMap', 'metalnessMap'],
  ['displacementMap', 'displacementMap'],
  ['aoMap', 'aoMap'],
  ['bumpMap', 'bumpMap'],
  ['alphaMap', 'alphaMap'],
  ['lightMap', 'lightMap'],
  ['emissiveMap', 'emissiveMap'],
]

const PHYSICAL_PRESET_MAPS = [...PRESET_TEXTURE_MAPS, ...physicalTextureMaps]
function presetTextureMaps(material: CommonMaterial) {
  if (
    material instanceof MeshPhysicalNodeMaterial ||
    material instanceof THREE.MeshPhysicalMaterial
  )
    return PHYSICAL_PRESET_MAPS
  return isStandardMaterial(material) ? PRESET_TEXTURE_MAPS : PRESET_TEXTURE_MAPS.slice(0, 1)
}

function applyMaterialPresetTextures(material: CommonMaterial, preset: MaterialPresetPayload) {
  const { maps, mapProperties } = preset
  for (const [slot, map] of presetTextureMaps(material)) {
    queueTextureAssignment(material, slot, maps[map], mapProperties)
  }
  if (isStandardMaterial(material)) {
    queuePomHeightAssignment(material, maps.pomHeightMap, mapProperties)
  }
  material.needsUpdate = true
}

/**
 * A cached preset material left without a map by an answer that may pass asks for it again, in
 * the same assignment. Only the empty slots are queued: going through every slot would mark the
 * maps already attached for another upload, and the material for another build, on each ask.
 */
function retryTransientPresetMaps(material: THREE.Material) {
  if (!materialsWithTransientMiss.has(material) || !materialMapsSettled(material)) return
  const preset = appliedPresets.get(material)
  if (!preset || !isCommonMaterial(material)) return
  materialsWithTransientMiss.delete(material)
  const textureMaterial = material as TextureMaterial
  const roughnessMap = textureMaterial.roughnessMap
  const prevPom = pomHeightMaps.get(material)
  for (const [slot, map] of presetTextureMaps(material)) {
    if (preset.maps[map] && textureMaterial[slot] == null) {
      queueTextureAssignment(material, slot, preset.maps[map], preset.mapProperties)
    }
  }
  if (
    isStandardMaterial(material) &&
    preset.maps.pomHeightMap &&
    pomHeightMaps.get(material) == null
  ) {
    queuePomHeightAssignment(material, preset.maps.pomHeightMap, preset.mapProperties)
  }
  // A map found in the texture cache is attached at once, without the finish a landed one gets.
  if (
    material instanceof MeshPhysicalNodeMaterial ||
    textureMaterial.roughnessMap !== roughnessMap ||
    pomHeightMaps.get(material) !== prevPom
  ) {
    applyPresetFinish(material, preset)
  }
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

  const physical = needsPhysical(preset.mapProperties, preset.maps)
  for (const material of materials) {
    bumpMaterialAssignmentEpoch(material)
    switchPhysicalModel(material, physical)
    if (
      material instanceof MeshPhysicalNodeMaterial ||
      material instanceof THREE.MeshPhysicalMaterial
    ) {
      applyPhysicalProperties(material, preset.mapProperties, preset.maps)
    }
    appliedPresets.set(material, preset)
    recordCatalogueFinish(material, preset)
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

  const cached = materialCache.get(cacheKey)
  if (cached) {
    retryTransientPresetMaps(cached)
    return cached
  }

  const material =
    shading === 'solid'
      ? new MeshLambertNodeMaterial()
      : needsPhysical(preset.mapProperties, preset.maps)
        ? new MeshPhysicalNodeMaterial()
        : new MeshStandardNodeMaterial()
  material.userData.__pascalCachedMaterial = true
  applyMaterialPresetToMaterials(material, preset)
  maybeApplyGlassFresnel(material)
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
  finishRank = 0,
  exterior = false,
): THREE.Material {
  const props = resolveMaterial(material)
  const architectural =
    !props.transparent && isContinuousFinish(material?.preset, material?.texture?.url)
  const glassPreset = material?.preset === 'glass'
  const physical = shading === 'rendered' && needsPhysical(props, material?.texture)
  const propertyKey = physical ? `physical:${JSON.stringify(props)}` : getCacheKey(props, shading)
  const cacheKey = `${propertyKey}-${getTextureKey(material)}-${glassPreset}-${architectural}-${finishRank}-${exterior}`
  const texture = material?.texture?.url ? material.texture : undefined

  const cached = materialCache.get(cacheKey)
  if (cached) {
    // A cached scene material given a preset in place keeps its cache key: the retry is the
    // preset's, whatever maps the scene material names.
    if (appliedPresets.has(cached)) retryTransientPresetMaps(cached)
    else if (texture) retryTransientNativeMaps(cached, texture)
    return cached
  }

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

  const syncMap = texture
    ? getSyncNativeTexture(texture, texture.url, 'map', slotAffectsShadows('map', props))
    : null
  if (syncMap) materialParams.map = syncMap

  let threeMaterial: MeshLambertNodeMaterial | MeshStandardNodeMaterial
  if (shading === 'solid') {
    threeMaterial = new MeshLambertNodeMaterial(materialParams)
  } else {
    const Constructor = physical ? MeshPhysicalNodeMaterial : MeshStandardNodeMaterial
    const standard = new Constructor({
      ...materialParams,
      roughness: props.roughness,
      metalness: props.metalness,
    })
    if (texture?.normalMap) {
      const syncNormal = getSyncNativeTexture(texture, texture.normalMap, 'normalMap', false)
      if (syncNormal) standard.normalMap = syncNormal
      else queueNativeKtx2Slot(standard, texture, texture.normalMap, 'normalMap')
      const normalScale = texture.normalScale ?? 1
      standard.normalScale.set(normalScale, normalScale)
    }
    if (texture?.bumpMap) {
      const syncBump = getSyncNativeTexture(texture, texture.bumpMap, 'bumpMap', false)
      if (syncBump) standard.bumpMap = syncBump
      else queueNativeKtx2Slot(standard, texture, texture.bumpMap, 'bumpMap')
      standard.bumpScale = texture.bumpScale ?? 1
    }
    if (texture?.roughnessMap) {
      const syncRoughness = getSyncNativeTexture(
        texture,
        texture.roughnessMap,
        'roughnessMap',
        false,
      )
      if (syncRoughness) standard.roughnessMap = syncRoughness
      else queueNativeKtx2Slot(standard, texture, texture.roughnessMap, 'roughnessMap')
    }
    if (texture?.metalnessMap) {
      const syncMetalness = getSyncNativeTexture(
        texture,
        texture.metalnessMap,
        'metalnessMap',
        false,
      )
      if (syncMetalness) standard.metalnessMap = syncMetalness
      else queueNativeKtx2Slot(standard, texture, texture.metalnessMap, 'metalnessMap')
    }
    if (texture?.aoMap) {
      const syncAo = getSyncNativeTexture(texture, texture.aoMap, 'aoMap', false)
      if (syncAo) standard.aoMap = syncAo
      else queueNativeKtx2Slot(standard, texture, texture.aoMap, 'aoMap')
      standard.aoMapIntensity = texture.aoMapIntensity ?? 1
    }
    if (texture?.displacementMap) {
      const syncDisp = getSyncNativeTexture(
        texture,
        texture.displacementMap,
        'displacementMap',
        true,
      )
      if (syncDisp) standard.displacementMap = syncDisp
      else queueNativeKtx2Slot(standard, texture, texture.displacementMap, 'displacementMap')
      standard.displacementScale = texture.displacementScale ?? 0.02
    }
    if (standard instanceof MeshPhysicalNodeMaterial) {
      applyPhysicalProperties(standard, props, texture)
      if (texture) {
        for (const slot of PHYSICAL_MAP_SLOTS) {
          const url = texture[slot]
          if (!url) continue
          const map = getSyncNativeTexture(texture, url, slot)
          if (map) standard[slot] = map
          else queueNativeKtx2Slot(standard, texture, url, slot)
        }
      }
      applyPhysicalMasks(standard)
    }
    applySurfaceFinish(standard, architectural, !!texture?.normalMap)
    threeMaterial = standard
  }

  if (texture && !syncMap) {
    queueNativeKtx2Slot(threeMaterial, texture, texture.url, 'map')
  }

  // Explicit source transparency keeps its opacity; the glass preset owns this styling.
  if (glassPreset) maybeApplyGlassFresnel(threeMaterial)
  // Reuse the daylight renderer's outdoor path. A room is a vertical
  // prism and can extend through a sloping roof below the ceiling datum.
  if (exterior) markExteriorMaterial(threeMaterial)
  if (finishRank && !threeMaterial.transparent && threeMaterial.depthWrite)
    markSurfaceFinish(threeMaterial, finishRank)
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
  const preset = getMaterialPresetByRef(ref)
  if (preset && needsPhysical(preset.mapProperties, preset.maps)) return `${ref}#physical`
  return preset || parseMaterialColor(ref) ? ref : `${ref}#unresolved`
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
  finishRank = 0,
  exterior = false,
): THREE.Material | null {
  const color = parseMaterialColor(ref)
  if (color) return createMaterial(materialColorPaint(color), shading, finishRank, exterior)
  const parsed = parseMaterialRef(ref)
  if (!parsed) return null
  if (parsed.kind === 'library') return createMaterialFromPresetRef(ref, shading)
  const sceneMaterial = sceneMaterials?.[parsed.id as SceneMaterialId]
  if (!sceneMaterial) return null
  return createMaterial(sceneMaterial.material, shading, finishRank, exterior)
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
  sceneMaterials?: Record<SceneMaterialId, SceneMaterial>,
): THREE.Material {
  slotDefault = resolveSlotDefaultRef(slotDefault)
  if (slotDefault === SOLAR_PANEL_DEFAULT_REF) {
    return getSolarPanelDefaultMaterial(shading)
  }
  // Assembly finishes may reference a scene material. Never pass a reference to THREE.Color.
  if (parseMaterialRef(slotDefault)) {
    return (
      resolveMaterialRef(slotDefault, sceneMaterials, shading) ??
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
  _shading?: RenderShading, // One material serves every shading: role surfaces batch together.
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
      : // Standard, not Lambert: the daylight look's sky is an environment, which Lambert ignores,
        // leaving every side the sun does not reach pure black.
        new MeshStandardNodeMaterial({
          color: resolveSurfaceColor(role, preset, sceneThemeId),
          roughness: 0.9,
          metalness: 0,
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
  clearSharedImages()
  pendingTextures.clear()
  failedTextures.clear()
  transientTextureMisses.clear()
  materialsWithTransientMiss = new WeakSet()
  pomHeightMaps = new WeakMap()
  sharedCachedTextures = new WeakSet()
  pendingTexturePrewarmQueue.length = 0
  pendingUploads = new WeakMap()
  residentPrewarmVersion = new WeakMap()
  lastUploadOwner = new WeakMap()
  disposedPrewarmTextures = new WeakSet()
  trackedPrewarmDispose = new WeakSet()
  for (const batch of [...timedMapBatches]) stopMapBatchFlush(batch)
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
