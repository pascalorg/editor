import {
  Color,
  DataTexture,
  FrontSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix3,
  NoColorSpace,
  RedFormat,
  type Texture,
} from 'three'
import {
  Fn,
  materialAO,
  materialColor,
  materialReference,
  materialRoughness,
  mx_noise_float,
  normalView,
  normalWorldGeometry,
  positionWorld,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import { MeshPhysicalNodeMaterial, type MeshStandardNodeMaterial, type Node } from 'three/webgpu'
import { disableTextureMatrix } from './three-internals'

const continuous = /(?:^|[^a-z])(?:concrete|plaster|stucco|stone|ground|drywall)(?:[^a-z]|$)/i
const patterned =
  /(?:wood|timber|plank|parquet|tile|brick|paver|mosaic|herringbone|floorboard|cobble)/i

export function isContinuousFinish(preset?: string, albedoPath = '') {
  // Ignore the host and query. An asset signature (or a data URI) is not finish metadata.
  const path = /^(?:data|blob):/i.test(albedoPath)
    ? ''
    : albedoPath.split(/[?#]/)[0]?.replace(/^(?:https?:)?\/\/[^/]+/i, '')
  const name = `${preset ?? ''} ${path ?? ''}`
  return !patterned.test(name) && continuous.test(name)
}

const macro = mx_noise_float(positionWorld.mul(0.42)).clamp(-1, 1)
const nearBase = positionWorld.y.abs().smoothstep(0, 0.85).oneMinus()
const upright = normalWorldGeometry.y.abs().oneMinus()
// AO locates authored creases. On meshes without an AO map materialAO evaluates to one.
const patina = nearBase.mul(upright).mul(0.035).add(materialAO.clamp(0, 1).oneMinus().mul(0.025))
// MaterialNode returns color × sampled RGBA when a map is present.
const albedo = vec4(materialColor as unknown as Node<'vec4'>)
const darkestAlbedo = new Color(0x282828).r
const lightestAlbedo = new Color(0xf3f3f3).r
const architecturalColor = vec4(
  albedo.rgb
    .clamp(darkestAlbedo, lightestAlbedo)
    .mul(macro.mul(0.075).add(1).sub(patina))
    .clamp(darkestAlbedo, lightestAlbedo),
  albedo.a,
)

const IDENTITY_MATRIX = new Matrix3()
const FALLBACK_PACKED_R8 = (() => {
  const tex = new DataTexture(new Uint8Array([255]), 1, 1, RedFormat)
  tex.colorSpace = NoColorSpace
  tex.minFilter = LinearMipmapLinearFilter
  tex.magFilter = LinearFilter
  tex.generateMipmaps = true
  tex.needsUpdate = true
  return tex
})()

const packedRoughnessCache = new Map<string, Node<'float'>>()

function finishRoughness(macroEnabled: boolean) {
  return Fn((builder) => {
    const material = (builder.context as { material: MeshStandardNodeMaterial }).material
    let base: Node<'float'> = materialRoughness
    if (macroEnabled) base = base.add(macro.mul(0.035)).add(patina).clamp(0, 1)
    if (!material.normalMap) return base
    // Isotropic GGX: alpha = perceptual roughness squared. Broaden alpha² by the
    // pixel footprint of the shading normal and cap the kernel near discontinuities.
    const dx = normalView.dFdx()
    const dy = normalView.dFdy()
    const variance = dx.dot(dx).add(dy.dot(dy)).mul(0.25).min(0.18)
    return base.pow(4).add(variance).min(1).sqrt().sqrt()
  })()
}

const packedRoughnessByMaterial = new WeakMap<object, DataTexture>()
const packedRoughnessById = new Map<number, WeakRef<DataTexture>>()
const trackedPackedDisposes = new WeakSet<DataTexture>()

function registerPackedRoughness(material: MeshStandardNodeMaterial, packed: DataTexture): void {
  packedRoughnessByMaterial.set(material, packed)
  packedRoughnessById.set(packed.id, new WeakRef(packed))
  if (!trackedPackedDisposes.has(packed)) {
    trackedPackedDisposes.add(packed)
    packed.addEventListener('dispose', () => {
      const current = packedRoughnessById.get(packed.id)?.deref()
      if (!current || current === packed) {
        packedRoughnessById.delete(packed.id)
      }
    })
  }
}

function resolvePackedRoughness(material: unknown): DataTexture | undefined {
  if (!material || typeof material !== 'object') return undefined
  const direct = packedRoughnessByMaterial.get(material)
  if (direct?.isTexture === true) return direct
  const id = (material as Partial<MeshStandardNodeMaterial> | undefined)?.userData
    ?.__packedRoughnessId
  if (typeof id === 'number') {
    const live = packedRoughnessById.get(id)?.deref()
    if (live?.isTexture === true) return live
  }
  return undefined
}

function getSharedPackedRoughness(
  macroEnabled: boolean,
  hasNormalMap: boolean,
  channel: number,
): Node<'float'> {
  const key = `${macroEnabled ? 1 : 0}:${hasNormalMap ? 1 : 0}:${channel}`
  const existing = packedRoughnessCache.get(key)
  if (existing) return existing

  const matrix = uniform(IDENTITY_MATRIX.clone()).onObjectUpdate(({ material }) => {
    const raw = (material as Partial<MeshStandardNodeMaterial> | undefined)?.roughnessMap
    const current = raw?.isTexture === true ? raw : undefined
    if (current) {
      if (current.matrixAutoUpdate) current.updateMatrix()
      return current.matrix
    }
    return IDENTITY_MATRIX
  })
  const placedUV = (matrix.mul(vec3(uv(channel), 1)) as unknown as Node<'vec3'>).xy
  const packedBase = texture(FALLBACK_PACKED_R8, vec2())
  disableTextureMatrix(packedBase)
  ;(packedBase as unknown as { mergeable: boolean }).mergeable = false
  const packedSample = packedBase.sample(placedUV)
  disableTextureMatrix(packedSample)
  packedSample.onObjectUpdate(
    ({ material }: { material?: unknown }) =>
      resolvePackedRoughness(material) ?? FALLBACK_PACKED_R8,
  )

  const scalar = materialReference('roughness', 'float') as unknown as Node<'float'>
  let base: Node<'float'> = scalar.mul((packedSample as unknown as { r: Node<'float'> }).r)
  if (macroEnabled) base = base.add(macro.mul(0.035)).add(patina).clamp(0, 1)
  if (hasNormalMap) {
    // Isotropic GGX: alpha = perceptual roughness squared. Broaden alpha² by the
    // pixel footprint of the shading normal and cap the kernel near discontinuities.
    const dx = normalView.dFdx()
    const dy = normalView.dFdy()
    const variance = dx.dot(dx).add(dy.dot(dy)).mul(0.25).min(0.18)
    base = base.pow(4).add(variance).min(1).sqrt().sqrt()
  }

  packedRoughnessCache.set(key, base)
  finishGraphs.add(base)
  return base
}

const architecturalRoughness = finishRoughness(true)
const filteredRoughness = finishRoughness(false)

function readOpaqueGreen(image: HTMLImageElement): Uint8Array {
  const { naturalWidth: width, naturalHeight: height } = image
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('Canvas readback unavailable')
  try {
    ctx.drawImage(image, 0, 0)
    const rgba = ctx.getImageData(0, 0, width, height).data
    const pixels = new Uint8Array(width * height)
    for (let i = 0; i < pixels.length; i++) {
      // Canvas readback can lose RGB precision under partial alpha.
      if (rgba[i * 4 + 3] !== 255) throw new Error('Roughness map has alpha')
      pixels[i] = rgba[i * 4 + 1]!
    }
    return pixels
  } finally {
    canvas.width = canvas.height = 0
  }
}

// Keep the conventional green-channel map on the material for GLB export.
// Only the render graph binds the R8 sampler. Never close a GLTFLoader bitmap:
// clones, a second canvas and device recovery may still need its shared Source.
export function packRoughnessMap(map: Texture): DataTexture | undefined {
  const image = map.image
  if (
    typeof HTMLImageElement === 'undefined' ||
    !(image instanceof HTMLImageElement) ||
    !image.complete ||
    !image.naturalWidth ||
    typeof OffscreenCanvas === 'undefined'
  )
    return
  try {
    let staging: Uint8Array | undefined = readOpaqueGreen(image)
    const packed = new DataTexture(null, image.naturalWidth, image.naturalHeight, RedFormat)
    // r187 reads image.data synchronously before onUpdate. Each renderer can
    // rebuild the staging bytes from the export image for its own upload.
    packed.image = {
      width: image.naturalWidth,
      height: image.naturalHeight,
      get data() {
        staging ??= readOpaqueGreen(image)
        return staging
      },
    }
    packed.onUpdate = () => {
      staging = undefined
    }
    packed.wrapS = map.wrapS
    packed.wrapT = map.wrapT
    packed.magFilter = map.magFilter
    packed.minFilter = map.minFilter
    packed.generateMipmaps = map.generateMipmaps
    packed.anisotropy = map.anisotropy
    packed.flipY = map.flipY
    packed.needsUpdate = true
    return packed
  } catch {
    // Cross-origin canvas readback can be forbidden even for a drawable image.
    return
  }
}

const finishGraphs = new WeakSet<object>([architecturalRoughness, filteredRoughness])
export function applyFinishDetail(
  material: MeshStandardNodeMaterial,
  architectural: boolean,
  hasNormalMap: boolean,
  packed?: DataTexture,
) {
  // Preserve custom node graphs on materials passed into the preset painter.
  if (!material.colorNode || material.colorNode === architecturalColor) {
    material.colorNode = architectural ? architecturalColor : null
  }
  if (!material.roughnessNode || finishGraphs.has(material.roughnessNode)) {
    if (packed && material.roughnessMap) {
      registerPackedRoughness(material, packed)
      // Store only a JSON-safe texture id so Material.clone() never serializes a DataTexture into userData.
      material.userData ??= {}
      material.userData.__packedRoughnessId = packed.id
      material.roughnessNode = getSharedPackedRoughness(
        architectural,
        hasNormalMap,
        material.roughnessMap.channel ?? 0,
      )
      return
    }
    packedRoughnessByMaterial.delete(material)
    if (material.userData) delete material.userData.__packedRoughnessId
    material.roughnessNode = architectural
      ? architecturalRoughness
      : hasNormalMap
        ? filteredRoughness
        : null
  }
}

/** Caller-owned transmitting pane for showcase/capture renders. Thickness is in scene metres. */
export function createRefractiveGlass() {
  return new MeshPhysicalNodeMaterial({
    side: FrontSide,
    transmission: 1,
    ior: 1.52,
    thickness: 0.006,
    roughness: 0.045,
    metalness: 0,
  })
}
