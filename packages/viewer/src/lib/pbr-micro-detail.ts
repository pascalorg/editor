import { Color, DataTexture, FrontSide, RedFormat, type Texture } from 'three'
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
  vec3,
  vec4,
} from 'three/tsl'
import { MeshPhysicalNodeMaterial, type MeshStandardNodeMaterial, type Node } from 'three/webgpu'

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

function finishRoughness(macroEnabled: boolean, packed?: DataTexture) {
  return Fn((builder) => {
    const material = (builder.context as { material: MeshStandardNodeMaterial }).material
    let base: Node<'float'> = materialRoughness
    const map = material.roughnessMap
    if (packed && map) {
      // The material owns the UV transform, including subsequent repeat/offset edits.
      const matrix = uniform(map.matrix).onObjectUpdate(({ material }) => {
        const current = (material as MeshStandardNodeMaterial).roughnessMap ?? map
        if (current.matrixAutoUpdate) current.updateMatrix()
        return current.matrix
      })
      const placedUV = matrix.mul(vec3(uv(map.channel), 1)).xy
      const scalar = materialReference('roughness', 'float') as unknown as Node<'float'>
      base = scalar.mul(texture(packed, placedUV).r)
    }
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
    if (packed) {
      material.roughnessNode = finishRoughness(architectural, packed)
      finishGraphs.add(material.roughnessNode)
      return
    }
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
