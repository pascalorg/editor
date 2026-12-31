import { z } from 'zod'
import { linearColor } from './lib/color-rgb'
import { MaterialProperties } from './schema/material'

/**
 * Three.js physical inputs a compiled GLB can carry. They extend the stored `MaterialProperties`
 * here, not in the schema: a scene material and the paint tool keep the fields the viewer draws.
 */
export const OpticalMaterialProperties = MaterialProperties.extend({
  clearcoat: z.number().min(0).max(1).optional(),
  clearcoatRoughness: z.number().min(0).max(1).optional(),
  iridescence: z.number().min(0).max(1).optional(),
  iridescenceIOR: z.number().min(1).max(2.333).optional(),
  iridescenceThicknessMinimum: z.number().min(0).max(1400).optional(),
  iridescenceThicknessMaximum: z.number().min(0).max(1400).optional(),
  anisotropy: z.number().min(0).max(1).optional(),
  anisotropyRotation: z.number().optional(),
  sheen: z.number().min(0).max(1).optional(),
  sheenRoughness: z.number().min(0).max(1).optional(),
  sheenColor: z.string().optional(),
  ior: z.number().min(1).max(2.333).optional(),
  specularIntensity: z.number().min(0).max(1).optional(),
  specularColor: z.string().optional(),
  transmission: z.number().min(0).max(1).optional(),
  thickness: z.number().min(0).max(10).optional(),
  attenuationColor: z.string().optional(),
  attenuationDistance: z.number().optional(),
  dispersion: z.number().min(0).max(5).optional(),
})
export type OpticalMaterialProperties = z.infer<typeof OpticalMaterialProperties>

export const OPTICAL_PBR_PRESET_IDS = [
  'velvet',
  'brushed_metal',
  'polished_marble',
  'nacre',
] as const
export type OpticalPbrPresetId = (typeof OPTICAL_PBR_PRESET_IDS)[number]

export type OpticalPbrPreset = {
  readonly id: OpticalPbrPresetId
  readonly properties: Readonly<OpticalMaterialProperties>
}

function preset(
  id: OpticalPbrPresetId,
  properties: Partial<OpticalMaterialProperties>,
): OpticalPbrPreset {
  return Object.freeze({
    id,
    properties: Object.freeze(OpticalMaterialProperties.parse(properties)),
  })
}

// A neutral fibre reflection keeps even black pile visible. Apply one gain in linear
// RGB so bright dyes keep their hue instead of clipping the channels independently.
function velvetSheen(color: string): string {
  const hex = color.trim().toLowerCase()
  const full = hex.replace(/^#([\da-f])([\da-f])([\da-f])$/, '#$1$1$2$2$3$3')
  if (!/^#[\da-f]{6}$/.test(full) && full !== 'black') {
    throw new TypeError(
      'Automatic velvet sheen needs a #rgb or #rrggbb colour, or supply sheenColor',
    )
  }
  const rgb = linearColor(full === 'black' ? '#000000' : full)
  const floor = 0.07
  const gain = Math.min(3.05, (1 - floor) / (Math.max(...rgb) || 1))
  const channels = rgb.map((value) => {
    const srgb = 1.055 * (floor + value * gain) ** (1 / 2.4) - 0.055
    return Math.round(255 * srgb)
      .toString(16)
      .padStart(2, '0')
  })
  return `#${channels.join('')}`
}

const velvetColor = '#5b2c36'

export const OPTICAL_PBR_PRESETS: Readonly<Record<OpticalPbrPresetId, OpticalPbrPreset>> =
  Object.freeze({
    velvet: preset('velvet', {
      color: velvetColor,
      metalness: 0,
      roughness: 0.85,
      sheen: 0.9,
      sheenRoughness: 0.45,
      sheenColor: velvetSheen(velvetColor),
      ior: 1.5,
      specularIntensity: 0.25,
    }),
    brushed_metal: preset('brushed_metal', {
      color: '#b8bcc0',
      metalness: 0.95,
      roughness: 0.28,
      anisotropy: 0.75,
      anisotropyRotation: 0,
      ior: 1.5,
    }),
    polished_marble: preset('polished_marble', {
      color: '#dcd7ce',
      metalness: 0,
      roughness: 0.16,
      clearcoat: 0.65,
      clearcoatRoughness: 0.08,
      ior: 1.54,
      specularIntensity: 0.6,
    }),
    nacre: preset('nacre', {
      color: '#e4dfd6',
      metalness: 0,
      roughness: 0.22,
      iridescence: 0.88,
      iridescenceIOR: 1.38,
      iridescenceThicknessMinimum: 240,
      iridescenceThicknessMaximum: 520,
      clearcoat: 0.45,
      clearcoatRoughness: 0.12,
      ior: 1.53,
    }),
  })

export function isOpticalPbrPresetId(value: string): value is OpticalPbrPresetId {
  return Object.hasOwn(OPTICAL_PBR_PRESETS, value)
}

export function getOpticalPbrPreset(id: OpticalPbrPresetId): OpticalPbrPreset {
  if (!isOpticalPbrPresetId(id)) throw new RangeError(`Unknown optical preset "${id}"`)
  return OPTICAL_PBR_PRESETS[id]
}

/** Resolve a fresh inline finish. Supply a hex velvet dye for automatic sheen or set sheenColor. */
export function resolveOpticalMaterialProperties(
  id: OpticalPbrPresetId,
  overrides: Partial<OpticalMaterialProperties> = {},
): OpticalMaterialProperties {
  const properties = OpticalMaterialProperties.parse({
    ...getOpticalPbrPreset(id).properties,
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
  })
  if (id === 'velvet' && overrides.color !== undefined && overrides.sheenColor === undefined) {
    properties.sheenColor = velvetSheen(properties.color)
  }
  const { iridescenceThicknessMinimum: min, iridescenceThicknessMaximum: max } = properties
  if (min !== undefined && max !== undefined && min > max) {
    throw new RangeError('Iridescence thickness minimum exceeds maximum')
  }
  return properties
}
