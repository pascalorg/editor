import { getPascalTextureRef } from '@pascal-app/viewer'
import * as THREE from 'three'

type TextureRef = NonNullable<ReturnType<typeof getPascalTextureRef>>

/**
 * Derive a composed `metallicRoughness` KTX2 reference when `roughnessMap` and `metalnessMap`
 * point at sibling variants of the same library material (`…/{slug}_roughness_{size}.ktx2` and
 * `…/{slug}_metalness_{size}.ktx2`). Sharing one placeholder for both slots stops Three's
 * GLTFExporter from merging two 1×1 placeholders and dropping one map's `pascalTextureRef`.
 */
function composedLibraryMrRef(
  roughnessTex: THREE.Texture,
  metalnessTex: THREE.Texture,
): TextureRef | null {
  const rRef = getPascalTextureRef(roughnessTex)
  const mRef = getPascalTextureRef(metalnessTex)
  if (!rRef || !mRef || rRef.kind !== 'library-material' || mRef.kind !== 'library-material') {
    return null
  }
  const rComposed = roughnessTex.userData.pascalComposedMrSrc
  const mComposed = metalnessTex.userData.pascalComposedMrSrc
  if (typeof rComposed === 'string' && rComposed.length > 0 && rComposed === mComposed) {
    return {
      v: 1,
      kind: 'library-material',
      src: rComposed,
      map: 'metallicRoughness',
      colorSpace: 'linear',
    }
  }
  const rMatch = /^(.*\/[a-z0-9]+(?:-[a-z0-9]+)*)_roughness_(256|512|1024)\.ktx2([?#].*)?$/.exec(
    rRef.src,
  )
  const mMatch = /^(.*\/[a-z0-9]+(?:-[a-z0-9]+)*)_metalness_(256|512|1024)\.ktx2([?#].*)?$/.exec(
    mRef.src,
  )
  if (!rMatch || !mMatch || rMatch[1] !== mMatch[1]) return null
  const suffix = (rMatch[3] ?? '') === (mMatch[3] ?? '') ? (rMatch[3] ?? '') : ''
  return {
    v: 1,
    kind: 'library-material',
    src: `${rMatch[1]}_metallicRoughness_${rMatch[2]}.ktx2${suffix}`,
    map: 'metallicRoughness',
    colorSpace: 'linear',
  }
}

function cloneTextureWithoutPascalRef(texture: THREE.Texture): THREE.Texture {
  const clone = texture.clone()
  clone.userData = { ...texture.userData }
  delete clone.userData.pascalTextureRef
  delete clone.userData.pascalComposedMrSrc
  return clone
}

/** A roughness-only or metalness-only map, whose reference would claim both channels of the slot. */
const namesOneChannel = (texture: THREE.Texture) => {
  const ref = getPascalTextureRef(texture)
  return ref && ref.map !== 'metallicRoughness' && !texture.userData.pascalComposedMrSrc
}

/**
 * glTF holds roughness and metalness in one image, so their references need care where the two
 * maps are separate. Answers whether it settled both slots; the plain replacement holds otherwise.
 */
export function referenceMetalRoughness(
  source: THREE.Material,
  placeholderFor: (texture: THREE.Texture, ref: TextureRef) => THREE.Texture,
): boolean {
  const material = source as THREE.Material & Record<string, unknown>
  const roughness = material.roughnessMap instanceof THREE.Texture ? material.roughnessMap : null
  const metalness = material.metalnessMap instanceof THREE.Texture ? material.metalnessMap : null
  if (roughness && metalness) {
    if (roughness === metalness) return false
    const composed = composedLibraryMrRef(roughness, metalness)
    if (composed) {
      const placeholder = placeholderFor(roughness, composed)
      material.roughnessMap = placeholder
      material.metalnessMap = placeholder
      return true
    }
    if (!(getPascalTextureRef(roughness) || getPascalTextureRef(metalness))) return false
    // Independent maps (two project PNGs): without references the exporter merges their pixels,
    // and does not copy the metalness map's reference onto the merged image.
    material.roughnessMap = cloneTextureWithoutPascalRef(roughness)
    material.metalnessMap = cloneTextureWithoutPascalRef(metalness)
    return true
  }
  if (metalness && namesOneChannel(metalness)) {
    // With a constant roughness the exporter writes G=255, B=metalness.
    material.metalnessMap = cloneTextureWithoutPascalRef(metalness)
    return true
  }
  const factor = typeof material.metalness === 'number' ? material.metalness : 1
  if (roughness && factor > 0 && namesOneChannel(roughness)) {
    // The exporter writes G=roughness, B=255, so the roughness greys do not scale the metalness.
    material.roughnessMap = cloneTextureWithoutPascalRef(roughness)
    return true
  }
  return false
}
