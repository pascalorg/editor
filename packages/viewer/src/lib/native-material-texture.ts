import type { MaterialSchema } from '@pascal-app/core'
import * as THREE from 'three'
import { stampPascalTextureRef } from './texture-reference'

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

export type MaterialTexture = NonNullable<MaterialSchema['texture']>

function textureOffset(texture: MaterialTexture): [number, number] {
  return texture.offset ?? [0, 0]
}

export function getPlacementKey(texture: MaterialTexture): string {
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

export type NativeTextureSlot = 'map' | 'normalMap' | 'bumpMap'

export function configureNativeTexture(
  texture: THREE.Texture,
  textureConfig: MaterialTexture,
  resolvedUrl: string,
  slot: NativeTextureSlot,
) {
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping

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
}
