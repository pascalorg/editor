import type { MaterialProperties } from '@pascal-app/core'
import * as THREE from 'three'
import type { MeshPhysicalNodeMaterial } from 'three/webgpu'

export type PhysicalMaterialInput = Pick<
  MaterialProperties,
  | 'clearcoat'
  | 'clearcoatRoughness'
  | 'iridescence'
  | 'iridescenceIOR'
  | 'iridescenceThicknessMinimum'
  | 'iridescenceThicknessMaximum'
  | 'anisotropy'
  | 'anisotropyRotation'
  | 'sheen'
  | 'sheenRoughness'
  | 'sheenColor'
  | 'ior'
  | 'specularIntensity'
  | 'specularColor'
  | 'transmission'
  | 'thickness'
  | 'attenuationColor'
  | 'attenuationDistance'
  | 'dispersion'
>

const PHYSICAL_KEYS = [
  'clearcoat',
  'clearcoatRoughness',
  'iridescence',
  'iridescenceIOR',
  'iridescenceThicknessMinimum',
  'iridescenceThicknessMaximum',
  'anisotropy',
  'anisotropyRotation',
  'sheen',
  'sheenRoughness',
  'sheenColor',
  'ior',
  'specularIntensity',
  'specularColor',
  'transmission',
  'thickness',
  'attenuationColor',
  'attenuationDistance',
  'dispersion',
] as const

const NUMERIC_PHYSICAL_KEYS = [
  'clearcoat',
  'clearcoatRoughness',
  'iridescence',
  'iridescenceIOR',
  'iridescenceThicknessMinimum',
  'iridescenceThicknessMaximum',
  'anisotropy',
  'anisotropyRotation',
  'sheen',
  'sheenRoughness',
  'ior',
  'specularIntensity',
  'transmission',
  'thickness',
  'attenuationDistance',
  'dispersion',
] as const

const COLOR_PHYSICAL_KEYS = ['sheenColor', 'specularColor', 'attenuationColor'] as const

export function hasPhysicalProperties(props: PhysicalMaterialInput): boolean {
  return PHYSICAL_KEYS.some((key) => props[key] !== undefined)
}

export function getPhysicalCacheKey(props: PhysicalMaterialInput): string {
  if (!hasPhysicalProperties(props)) return ''
  return `-phys:${PHYSICAL_KEYS.map((key) => `${key}=${props[key] ?? ''}`).join('|')}`
}

export function applyPhysicalProperties(
  material: MeshPhysicalNodeMaterial | THREE.MeshPhysicalMaterial,
  props: PhysicalMaterialInput,
): void {
  const target = material as unknown as Record<string, unknown>
  for (const key of NUMERIC_PHYSICAL_KEYS) {
    const value = props[key]
    if (value !== undefined) {
      target[key] = value
    }
  }
  for (const key of COLOR_PHYSICAL_KEYS) {
    const value = props[key]
    if (value === undefined) continue
    if (target[key] instanceof THREE.Color) {
      target[key].set(value)
    } else {
      target[key] = new THREE.Color(value)
    }
  }
}
