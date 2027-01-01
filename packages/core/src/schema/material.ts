import { z } from 'zod'
import { AssetUrl } from './asset-url'

export const MaterialPreset = z.enum([
  'white',
  'brick',
  'concrete',
  'wood',
  'glass',
  'metal',
  'plaster',
  'tile',
  'marble',
  'custom',
])
export type MaterialPreset = z.infer<typeof MaterialPreset>

// Shared by inline paint and library presets. Absence preserves legacy Standard materials.
const physicalProperties = {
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
}

const physicalMaps = {
  clearcoatMap: AssetUrl.optional(),
  clearcoatRoughnessMap: AssetUrl.optional(),
  iridescenceMap: AssetUrl.optional(),
  iridescenceThicknessMap: AssetUrl.optional(),
  anisotropyMap: AssetUrl.optional(),
  sheenColorMap: AssetUrl.optional(),
  sheenRoughnessMap: AssetUrl.optional(),
  thicknessMap: AssetUrl.optional(),
}

export const MaterialProperties = z.object({
  ...physicalProperties,
  color: z.string().default('#ffffff'),
  roughness: z.number().min(0).max(1).default(0.5),
  metalness: z.number().min(0).max(1).default(0),
  opacity: z.number().min(0).max(1).default(1),
  transparent: z.boolean().default(false),
  side: z.enum(['front', 'back', 'double']).default('front'),
})
export type MaterialProperties = z.infer<typeof MaterialProperties>

export const MaterialSchema = z.object({
  id: z.string().optional(),
  // Coerce unknown presets (legacy/AI-generated data) to 'custom' instead of throwing.
  preset: MaterialPreset.catch('custom').optional(),
  properties: MaterialProperties.optional(),
  texture: z
    .object({
      ...physicalMaps,
      url: AssetUrl,
      repeat: z.tuple([z.number(), z.number()]).optional(),
      scale: z.number().optional(),
      /** Shift of the pattern, in texture repeats, applied to every map below. */
      offset: z.tuple([z.number(), z.number()]).optional(),
      wrapS: z.enum(['Repeat', 'ClampToEdge', 'MirroredRepeat']).optional(),
      wrapT: z.enum(['Repeat', 'ClampToEdge', 'MirroredRepeat']).optional(),
      flipY: z.boolean().optional(),
      normalMap: AssetUrl.optional(),
      normalScale: z.number().optional(),
      bumpMap: AssetUrl.optional(),
      bumpScale: z.number().optional(),
      roughnessMap: AssetUrl.optional(),
      metalnessMap: AssetUrl.optional(),
      aoMap: AssetUrl.optional(),
      aoMapIntensity: z.number().optional(),
      aoMapChannel: z.union([z.literal(0), z.literal(2)]).optional(),
      displacementMap: AssetUrl.optional(),
      displacementScale: z.number().optional(),
    })
    .optional(),
})
export type MaterialSchema = z.infer<typeof MaterialSchema>

/** What a finish is made of or made for. `ceiling` and `cladding` are panels, whatever their stuff. */
export const MaterialClass = z.enum([
  'textile',
  'leather',
  'wood',
  'stone',
  'ceramic',
  'masonry',
  'metal',
  'glass',
  'ceiling',
  'cladding',
  'roofing',
  'ground',
  'paint',
])
export type MaterialClass = z.infer<typeof MaterialClass>

export const MaterialTarget = z.enum([
  'wall',
  'roof',
  'roof-segment',
  'stair',
  'stair-segment',
  'fence',
  'column',
  'slab',
  'ceiling',
  'door',
  'window',
  'shelf',
  'cabinet',
  'chimney',
  'skylight',
  'dormer',
  'roof-vent',
  'box-vent',
  'ridge-vent',
  'turbine-vent',
  'cupola',
  'eyebrow-vent',
  'gutter',
  'downspout',
])
export type MaterialTarget = z.infer<typeof MaterialTarget>

export const TextureWrapMode = z.enum(['Repeat', 'ClampToEdge', 'MirroredRepeat'])
export type TextureWrapMode = z.infer<typeof TextureWrapMode>

export const MaterialMapsSchema = z.object({
  ...physicalMaps,
  albedoMap: AssetUrl.optional(),
  metalnessMap: AssetUrl.optional(),
  roughnessMap: AssetUrl.optional(),
  metallicRoughnessMap: AssetUrl.optional(),
  normalMap: AssetUrl.optional(),
  displacementMap: AssetUrl.optional(),
  pomHeightMap: AssetUrl.optional(),
  aoMap: AssetUrl.optional(),
  emissiveMap: AssetUrl.optional(),
  bumpMap: AssetUrl.optional(),
  alphaMap: AssetUrl.optional(),
  lightMap: AssetUrl.optional(),
})
export type MaterialMaps = z.infer<typeof MaterialMapsSchema>

export const MaterialMapPropertiesSchema = z.object({
  ...physicalProperties,
  color: z.string().default('#ffffff'),
  roughness: z.number().min(0).max(1).default(0.5),
  metalness: z.number().min(0).max(1).default(0),
  repeatX: z.number().default(1),
  repeatY: z.number().default(1),
  rotation: z.number().default(0),
  wrapS: TextureWrapMode.default('Repeat'),
  wrapT: TextureWrapMode.default('Repeat'),
  normalScaleX: z.number().default(1),
  normalScaleY: z.number().default(1),
  emissiveIntensity: z.number().default(1),
  displacementScale: z.number().default(0),
  transparent: z.boolean().default(false),
  flipY: z.boolean().default(true),
  bumpScale: z.number().default(1),
  emissiveColor: z.string().default('#000000'),
  aoMapIntensity: z.number().default(1),
  /** UV channel for `aoMap`: 0 for same-UV generated AO, 2 for legacy lightmap/bake UV2. */
  aoMapChannel: z.union([z.literal(0), z.literal(2)]).optional(),
  side: z.number().default(0),
  opacity: z.number().min(0).max(1).default(1),
  lightMapIntensity: z.number().default(1),
})
export type MaterialMapProperties = z.infer<typeof MaterialMapPropertiesSchema>

export const MaterialManifestRegionSchema = z.object({
  name: z.string().min(1).max(80),
  u0: z.number().min(0).max(1),
  v0: z.number().min(0).max(1),
  u1: z.number().min(0).max(1),
  v1: z.number().min(0).max(1),
  gutterPx: z.number().int().min(0).default(0),
  repeatAxis: z.enum(['none', 'x', 'y', 'xy']).default('none'),
  maxSafeLod: z.number().int().min(0).optional(),
})
export type MaterialManifestRegion = z.infer<typeof MaterialManifestRegionSchema>

export const MaterialManifestSchema = z.object({
  version: z.literal(1),
  kind: z.enum(['seamless', 'panel', 'trimSheet']),
  sourceWidth: z.number().int().positive(),
  sourceHeight: z.number().int().positive(),
  physicalWidthM: z.number().positive(),
  physicalHeightM: z.number().positive(),
  uvOrigin: z.enum(['bottom-left', 'top-left']).default('bottom-left'),
  normalConvention: z.literal('opengl').default('opengl'),
  regions: z.array(MaterialManifestRegionSchema).optional(),
  pomRecommendedScale: z.number().min(0).max(0.1).optional(),
  hashes: z
    .object({
      raw: z.record(z.string(), z.string()),
      repaired: z.record(z.string(), z.string()),
    })
    .optional(),
})
export type MaterialManifest = z.infer<typeof MaterialManifestSchema>

export const MaterialPresetPayloadSchema = z.object({
  maps: MaterialMapsSchema,
  mapProperties: MaterialMapPropertiesSchema,
  manifest: MaterialManifestSchema.optional(),
})
export type MaterialPresetPayload = z.infer<typeof MaterialPresetPayloadSchema>

export const DEFAULT_MATERIALS: Record<MaterialPreset, MaterialProperties> = {
  white: {
    color: '#e9e9e9',
    roughness: 0.9,
    metalness: 0,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
  brick: {
    color: '#8b4513',
    roughness: 0.85,
    metalness: 0,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
  concrete: {
    color: '#808080',
    roughness: 0.8,
    metalness: 0,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
  wood: {
    color: '#deb887',
    roughness: 0.7,
    metalness: 0,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
  glass: {
    color: '#87ceeb',
    roughness: 0.1,
    metalness: 0.1,
    opacity: 0.3,
    transparent: true,
    side: 'double',
  },
  metal: {
    color: '#c0c0c0',
    roughness: 0.3,
    metalness: 0.9,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
  plaster: {
    color: '#ebebd3',
    roughness: 0.95,
    metalness: 0,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
  tile: {
    color: '#d3d3d3',
    roughness: 0.4,
    metalness: 0.1,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
  marble: {
    color: '#ebebeb',
    roughness: 0.2,
    metalness: 0.1,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
  custom: {
    color: '#e9e9e9',
    roughness: 0.5,
    metalness: 0,
    opacity: 1,
    transparent: false,
    side: 'front',
  },
}

export function resolveMaterial(material?: MaterialSchema): MaterialProperties {
  if (!material) {
    return DEFAULT_MATERIALS.white
  }

  if (material.preset && material.preset !== 'custom') {
    const presetProps = DEFAULT_MATERIALS[material.preset]
    return {
      ...presetProps,
      ...material.properties,
    }
  }

  return {
    ...DEFAULT_MATERIALS.custom,
    ...material.properties,
  }
}
