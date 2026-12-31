import type { MaterialSchema } from '@pascal-app/core'
import * as THREE from 'three'

export type MaterialTexture = NonNullable<MaterialSchema['texture']>

/** The maps a native material names beside its colour, its normals and its bumps. */
export type InlineSurfaceSlot = 'roughnessMap' | 'metalnessMap' | 'aoMap'

type SurfaceMapHost = Record<InlineSurfaceSlot, THREE.Texture | null> & { aoMapIntensity: number }

const WRAPPING: Record<NonNullable<MaterialTexture['wrapS']>, THREE.Wrapping> = {
  Repeat: THREE.RepeatWrapping,
  ClampToEdge: THREE.ClampToEdgeWrapping,
  MirroredRepeat: THREE.MirroredRepeatWrapping,
}

/** The UV set an occlusion map reads: the surface's own, unless it was baked on the lightmap's. */
const aoChannel = (texture: MaterialTexture) => (texture.aoMapChannel === 2 ? 2 : 0)

/** How a texture is read, told only where it differs from the plain repeat every other one has. */
export function inlineSamplingKey(texture: MaterialTexture, slot?: string): string {
  const wrap =
    texture.wrapS || texture.wrapT || texture.flipY !== undefined
      ? `-w:${texture.wrapS ?? 'Repeat'},${texture.wrapT ?? 'Repeat'},${texture.flipY ?? 'default'}`
      : ''
  return slot === 'aoMap' ? `${wrap}@${aoChannel(texture)}` : wrap
}

export function inlineSurfaceMapsKey(texture: MaterialTexture): string {
  const roughness = texture.roughnessMap ? `-r:${texture.roughnessMap}` : ''
  const metalness = texture.metalnessMap ? `-m:${texture.metalnessMap}` : ''
  const occlusion = texture.aoMap
    ? `-a:${texture.aoMap}*${texture.aoMapIntensity ?? 1}@${aoChannel(texture)}`
    : ''
  return `${roughness}${metalness}${occlusion}${inlineSamplingKey(texture)}`
}

export function applyInlineSampling(target: THREE.Texture, texture: MaterialTexture, slot: string) {
  target.wrapS = WRAPPING[texture.wrapS ?? 'Repeat']
  target.wrapT = WRAPPING[texture.wrapT ?? 'Repeat']
  if (texture.flipY !== undefined) target.flipY = texture.flipY
  if (slot === 'aoMap') target.channel = aoChannel(texture)
}

export function assignInlineSurfaceMaps(
  material: SurfaceMapHost,
  texture: MaterialTexture,
  load: (url: string, slot: InlineSurfaceSlot) => THREE.Texture,
) {
  for (const slot of ['roughnessMap', 'metalnessMap', 'aoMap'] as const) {
    const url = texture[slot]
    if (url) material[slot] = load(url, slot)
  }
  if (texture.aoMap) material.aoMapIntensity = texture.aoMapIntensity ?? 1
}
