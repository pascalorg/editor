import { getPascalTextureRef } from '@pascal-app/viewer'
import * as THREE from 'three'
import { referenceMetalRoughness } from './export-metal-roughness'

export const STANDARD_MAP_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'emissiveMap',
  'alphaMap',
  'lightMap',
  'displacementMap',
  'bumpMap',
] as const

export const REFERENCE_MAP_SLOTS = [
  ...STANDARD_MAP_SLOTS,
  'clearcoatMap',
  'clearcoatNormalMap',
  'clearcoatRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'transmissionMap',
  'thicknessMap',
  'specularIntensityMap',
  'specularColorMap',
  'sheenRoughnessMap',
  'sheenColorMap',
  'anisotropyMap',
] as const

export function replaceReferencedTextures(
  material: THREE.Material,
  placeholderCache: Map<THREE.Texture, THREE.Texture>,
) {
  const textureMaterial = material as THREE.Material & Record<string, unknown>

  const metalRoughnessDone = referenceMetalRoughness(material, createReferencePlaceholder)
  for (const slot of REFERENCE_MAP_SLOTS) {
    if (metalRoughnessDone && (slot === 'roughnessMap' || slot === 'metalnessMap')) continue
    const texture = textureMaterial[slot]
    if (!(texture instanceof THREE.Texture) || !getPascalTextureRef(texture)) continue

    let placeholder = placeholderCache.get(texture)
    if (!placeholder) {
      placeholder = createReferencePlaceholder(texture)
      placeholderCache.set(texture, placeholder)
    }
    textureMaterial[slot] = placeholder
  }
}

/** GLTFExporter serializes images via canvas drawImage/createImageBitmap,
 *  which reject a DataTexture's raw `{data,width,height}` image — so in DOM
 *  environments the placeholder must be canvas-backed. The DataTexture branch
 *  covers non-DOM runs (bun tests), where the exporter itself never runs. */
function createPlaceholderCanvas(): OffscreenCanvas | HTMLCanvasElement | null {
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(1, 1)
      : typeof document !== 'undefined'
        ? Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
        : null
  if (!canvas) return null
  const ctx = canvas.getContext('2d') as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null
  if (!ctx) return null
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, 1, 1)
  return canvas
}

function createReferencePlaceholder(
  texture: THREE.Texture,
  ref = getPascalTextureRef(texture),
): THREE.Texture {
  if (!ref) throw new Error('Cannot create a placeholder for an invalid Pascal texture reference')

  const canvas = createPlaceholderCanvas()
  const placeholder = canvas
    ? new THREE.Texture(canvas)
    : new THREE.DataTexture(
        new Uint8Array([255, 255, 255, 255]),
        1,
        1,
        THREE.RGBAFormat,
        THREE.UnsignedByteType,
      )
  placeholder.name = texture.name
  placeholder.mapping = texture.mapping
  placeholder.channel = texture.channel
  placeholder.wrapS = texture.wrapS
  placeholder.wrapT = texture.wrapT
  placeholder.magFilter = texture.magFilter
  placeholder.minFilter = texture.minFilter
  placeholder.anisotropy = texture.anisotropy
  placeholder.offset.copy(texture.offset)
  placeholder.repeat.copy(texture.repeat)
  placeholder.center.copy(texture.center)
  placeholder.rotation = texture.rotation
  placeholder.matrixAutoUpdate = texture.matrixAutoUpdate
  placeholder.matrix.copy(texture.matrix)
  placeholder.generateMipmaps = texture.generateMipmaps
  placeholder.premultiplyAlpha = texture.premultiplyAlpha
  placeholder.flipY = texture.flipY
  placeholder.unpackAlignment = texture.unpackAlignment
  placeholder.colorSpace = texture.colorSpace
  placeholder.userData = { pascalTextureRef: ref }
  placeholder.needsUpdate = true
  return placeholder
}
