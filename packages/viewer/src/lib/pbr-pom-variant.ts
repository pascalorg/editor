import type { Material } from 'three'
import { materialRoughness, normalView } from 'three/tsl'
import { MeshPhysicalNodeMaterial, type MeshStandardNodeMaterial } from 'three/webgpu'
import { applyPhysicalMasks, clearPomFinish, farRoughness, resolvePomHeight } from './pbr-pom'

const farPhysicalRoughness = farRoughness(materialRoughness)
const farNormalAaRoughness = (() => {
  const dx = normalView.dFdx()
  const dy = normalView.dFdy()
  const variance = dx.dot(dx).add(dy.dot(dy)).mul(0.25).min(0.18)
  return farRoughness(materialRoughness.pow(4).add(variance).min(1).sqrt().sqrt())
})()

const PHYSICAL_OR_BASE_MAP_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'emissiveMap',
  'bumpMap',
  'clearcoatMap',
  'clearcoatRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'anisotropyMap',
] as const

type FarPomSignature = {
  scalars: Float64Array
  maps: unknown[]
}

const SCALAR_COUNT = 26
const scratchScalars = new Float64Array(SCALAR_COUNT)

function fillScalars(source: MeshStandardNodeMaterial, out: Float64Array): void {
  const physical = source as Partial<MeshPhysicalNodeMaterial>
  out[0] = source.version
  out[1] = source.color?.getHex?.() ?? 0
  out[2] = source.roughness
  out[3] = source.metalness
  out[4] = source.opacity
  out[5] = source.alphaTest
  out[6] = source.visible ? 1 : 0
  out[7] = source.side
  out[8] = source.envMapIntensity
  out[9] = source.normalScale?.x ?? 1
  out[10] = source.normalScale?.y ?? 1
  out[11] = source.emissive?.getHex?.() ?? 0
  out[12] = source.emissiveIntensity ?? 1
  out[13] = source.aoMapIntensity ?? 1
  out[14] = source.bumpScale ?? 1
  out[15] = physical.clearcoat ?? 0
  out[16] = physical.clearcoatRoughness ?? 0
  out[17] = physical.iridescence ?? 0
  out[18] = physical.iridescenceIOR ?? 1.3
  out[19] = physical.iridescenceThicknessMinimum ?? 100
  out[20] = physical.iridescenceThicknessMaximum ?? 400
  out[21] = physical.sheen ?? 0
  out[22] = physical.sheenRoughness ?? 1
  out[23] = physical.sheenColor?.getHex?.() ?? 0
  out[24] = physical.anisotropy ?? 0
  out[25] = physical.anisotropyRotation ?? 0
}

function readSignature(source: MeshStandardNodeMaterial): FarPomSignature {
  const mat = source as unknown as Record<string, unknown>
  const scalars = new Float64Array(SCALAR_COUNT)
  fillScalars(source, scalars)
  return {
    scalars,
    maps: PHYSICAL_OR_BASE_MAP_SLOTS.map((slot) => mat[slot]),
  }
}

function matchesSignature(source: MeshStandardNodeMaterial, sig: FarPomSignature): boolean {
  fillScalars(source, scratchScalars)
  for (let i = 0; i < SCALAR_COUNT; i++) {
    if (scratchScalars[i] !== sig.scalars[i]) return false
  }
  const mat = source as unknown as Record<string, unknown>
  for (let i = 0; i < PHYSICAL_OR_BASE_MAP_SLOTS.length; i++) {
    if (mat[PHYSICAL_OR_BASE_MAP_SLOTS[i]!] !== sig.maps[i]) return false
  }
  return true
}

type FarPomCacheEntry = {
  far: MeshStandardNodeMaterial
  signature: FarPomSignature
  onSourceDispose: () => void
}

const farMaterialCache = new WeakMap<Material, FarPomCacheEntry>()

/**
 * Returns true if `material` currently runs the active close-range POM shader graph.
 * Excludes transparent materials, loading placeholders, and non-POM far variants.
 */
export function isPomMaterial(
  material: Material | null | undefined,
): material is MeshStandardNodeMaterial {
  if (!material) return false
  const m = material as MeshStandardNodeMaterial
  return (
    !m.transparent &&
    !m.userData?.__pomPlaceholder &&
    !m.userData?.__isFarPomVariant &&
    Number(m.userData?.__pomScale) > 0.0005 &&
    Boolean(resolvePomHeight(m))
  )
}

function buildFarVariant(source: MeshStandardNodeMaterial): MeshStandardNodeMaterial {
  const far = source.clone() as MeshStandardNodeMaterial
  far.name = source.name
  far.userData = { ...(far.userData ?? {}) }
  delete far.userData.__pomScale
  delete far.userData.__pomHeightId
  delete far.userData.__pomHeightChannel
  delete far.userData.__pomPlaceholder
  far.userData.__isFarPomVariant = true

  clearPomFinish(far)
  if (far instanceof MeshPhysicalNodeMaterial) {
    applyPhysicalMasks(far)
  }
  const needsSpecularFloor =
    !far.transparent &&
    !far.roughnessNode &&
    (Boolean(far.roughnessMap) ||
      Boolean(far.normalMap) ||
      (far instanceof MeshPhysicalNodeMaterial &&
        Boolean(far.clearcoat || far.iridescence || far.anisotropy)))
  if (needsSpecularFloor) {
    far.roughnessNode = far.normalMap ? farNormalAaRoughness : farPhysicalRoughness
  }
  return far
}

/**
 * Returns a cached non-POM variant of `source` for distant beauty draws (`>= POM_FAR_EXIT_M`).
 * Stable identity across frames preserves `RenderBundles` replay and WebGPU pipelines.
 */
export function getFarPomMaterial(source: MeshStandardNodeMaterial): MeshStandardNodeMaterial {
  const existing = farMaterialCache.get(source)
  if (existing && matchesSignature(source, existing.signature)) {
    return existing.far
  }

  const signature = readSignature(source)
  if (existing) {
    existing.far.dispose()
    const rebuilt = buildFarVariant(source)
    existing.far = rebuilt
    existing.signature = signature
    return rebuilt
  }

  const far = buildFarVariant(source)
  const onSourceDispose = () => {
    const entry = farMaterialCache.get(source)
    if (!entry) return
    source.removeEventListener('dispose', entry.onSourceDispose)
    farMaterialCache.delete(source)
    entry.far.dispose()
  }
  farMaterialCache.set(source, { far, signature, onSourceDispose })
  source.addEventListener('dispose', onSourceDispose)
  return far
}
