import { z } from 'zod'
import { GeometrySourceMeta } from './geometry-metadata'

/** Source code is stored separately from the scene; bound its upload size. */
export const GEOMETRY_SCRIPT_MAX_BYTES = 48 * 1024
/** The manifest rides inline in the node; the compiler keeps it under this. */
export const GEOMETRY_MANIFEST_MAX_BYTES = 24 * 1024

/** A three.js module (`export default function build`) or a Blender `bpy` module (`def build(params)`). */
export const GeometryScriptLanguage = z.enum(['three', 'bpy'])
export type GeometryScriptLanguage = z.infer<typeof GeometryScriptLanguage>

/** The artifact type each language's module text is stored as. */
export const GEOMETRY_SCRIPT_MIME_TYPES = {
  three: 'text/javascript',
  bpy: 'text/x-python',
} as const satisfies Record<GeometryScriptLanguage, string>

export const isGeometryScriptMimeType = (mimeType: string) =>
  Object.values(GEOMETRY_SCRIPT_MIME_TYPES).some((type) => type === mimeType)

const finite = z.number().finite()
const vec3 = z.tuple([finite, finite, finite])

/**
 * A spotlight's beam: where it points (in the object's frame), its full cone in degrees and how
 * soft its edge is (0 a hard edge, 1 fully feathered).
 */
export const LightSpot = z.object({
  direction: vec3.refine((v) => Math.hypot(...v) > 1e-6, 'A spot needs a direction'),
  angle: z.number().min(1).max(179),
  softness: z.number().min(0).max(1),
})
export type LightSpot = z.infer<typeof LightSpot>

/**
 * The soft halo drawn around a lamp itself, in the light's colour: its size across in metres and
 * its strength. It shows more the darker the scene is.
 */
export const LightGlow = z.object({
  size: z.number().positive().max(5),
  strength: z.number().nonnegative().max(10).default(1),
})
export type LightGlow = z.infer<typeof LightGlow>

export const GeometryScriptParamValue = z.union([finite, z.boolean(), z.string()])
export type GeometryScriptParamValue = z.infer<typeof GeometryScriptParamValue>

/** A control the script declares in `export const params`. */
export const GeometryScriptParamSpec = z.object({
  id: z.string(),
  label: z.string().optional(),
  kind: z.enum(['number', 'boolean', 'string']),
  default: GeometryScriptParamValue,
  min: finite.optional(),
  max: finite.optional(),
  step: finite.optional(),
  unit: z.string().optional(),
  options: z.array(z.string()).optional(),
})
export type GeometryScriptParamSpec = z.infer<typeof GeometryScriptParamSpec>

const planPoint = z.tuple([finite, finite])
const planRing = z.array(planPoint).min(3)

/**
 * What a build occupies in plan, height band by height band, for the usage checks (passages,
 * pockets, clashes): `y0`..`y1` in the artifact's frame and the plan outlines (x, z) of
 * everything it has in that band, traced from a conservative raster of its meshes, so an outline
 * is never inside the build and at most `tolerance` metres outside it. Written by the compiler
 * only when usage checks are on, so it is absent from older artifacts.
 */
export const GeometryShape = z.object({
  tolerance: finite,
  bands: z.array(
    z.object({
      y0: finite,
      y1: finite,
      polygons: z.array(z.object({ outer: planRing, holes: z.array(planRing).optional() })),
    }),
  ),
})
export type GeometryShape = z.infer<typeof GeometryShape>

const count = z.number().int().nonnegative()

// The manifest sits in every scripted source of `AnyNode`. Types the compiler can name keep the
// declarations that infer from it short enough to emit (TS7056); `z.infer` would spell them out.
export type TierCost = {
  storedTriangles: number
  drawnTriangles: number
  drawGroups: number
  storedBytes: number
  geometryBytes: number
}
export const TierCost: z.ZodType<TierCost, TierCost> = z.object({
  storedTriangles: count,
  drawnTriangles: count,
  drawGroups: count,
  storedBytes: count,
  geometryBytes: count,
})

/** What a viewer draws at one distance: its own GLB, another level's, or nothing. */
export type VisualTier =
  | { kind: 'mesh'; artifact: string; slotIds: string[]; cost: TierCost }
  | { kind: 'reuse'; level: 0 | 1 }
  | { kind: 'cull' }
export const VisualTier: z.ZodType<VisualTier, VisualTier> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('mesh'),
    artifact: z.string().regex(/^[a-f0-9]{64}$/),
    slotIds: z.array(z.string()),
    cost: TierCost,
  }),
  z.object({ kind: z.literal('reuse'), level: z.union([z.literal(0), z.literal(1)]) }),
  z.object({ kind: z.literal('cull') }),
])

export type ManifestLodsV1 = {
  version: 1
  generatorVersion: number
  lod0: TierCost
  lod1: VisualTier
  lod2: VisualTier
}
export const ManifestLodsV1: z.ZodType<ManifestLodsV1, ManifestLodsV1> = z
  .object({
    version: z.literal(1),
    generatorVersion: count,
    lod0: TierCost,
    lod1: VisualTier,
    lod2: VisualTier,
  })
  .refine((lods) => lods.lod1.kind !== 'reuse' || lods.lod1.level === 0, 'LOD1 cannot reuse itself')

/** Apply the bytes the host actually stored, including any lossless GLB recompression. */
export function storedVisualCosts(
  manifest: GeometryArtifactManifest,
  base: string,
  size?: (hash: string) => number | undefined,
): GeometryArtifactManifest {
  const lods = manifest.lods
  if (!lods || !size) return manifest
  const lod0 = { ...lods.lod0, storedBytes: size(base) ?? lods.lod0.storedBytes }
  const tier = (visual: VisualTier, level: 1 | 2): VisualTier => {
    if (visual.kind !== 'mesh') return visual
    const storedBytes = size(visual.artifact) ?? visual.cost.storedBytes
    const budget =
      level === 1 ? Math.min(524288, lod0.storedBytes / 2) : Math.min(16384, lod0.storedBytes)
    if (storedBytes > budget) return { kind: 'reuse', level: level === 1 ? 0 : 1 }
    return { ...visual, cost: { ...visual.cost, storedBytes } }
  }
  return {
    ...manifest,
    lods: { ...lods, lod0, lod1: tier(lods.lod1, 1), lod2: tier(lods.lod2, 2) },
  }
}

/** Publish every referenced payload before the node, adopting the store's post-compression hash. */
export async function publishVisualLods<T>(
  manifest: GeometryArtifactManifest,
  bytes: Record<string, T> | undefined,
  put: (hash: string, data: T) => Promise<string>,
) {
  const lods = manifest.lods
  if (!lods) return manifest
  const uploads = new Map<string, Promise<string>>()
  const publish = async (tier: VisualTier): Promise<VisualTier> => {
    if (tier.kind !== 'mesh') return tier
    const data = bytes?.[tier.artifact]
    if (data === undefined) throw new Error('Missing visual tier payload')
    let hash = uploads.get(tier.artifact)
    if (!hash) {
      hash = put(tier.artifact, data)
      uploads.set(tier.artifact, hash)
    }
    return { ...tier, artifact: await hash }
  }
  const [lod1, lod2] = await Promise.all([publish(lods.lod1), publish(lods.lod2)])
  return { ...manifest, lods: { ...lods, lod1, lod2 } }
}

export type GeometryUvReport = {
  primitiveCount: number
  missingTexcoord0: number
  missingAoTexcoord: number
  missingUv2Slots: string[]
}
type GeometryUvReportInput = Omit<GeometryUvReport, 'missingUv2Slots'> & {
  missingUv2Slots?: string[]
}
export const GeometryUvReport: z.ZodType<GeometryUvReport, GeometryUvReportInput> = z.object({
  primitiveCount: count,
  missingTexcoord0: count,
  missingAoTexcoord: count,
  missingUv2Slots: z.array(z.string()).default([]),
})

/**
 * What the textures packed in a GLB cost, each image counted once however many materials use it.
 * An image whose header gives no size is counted but adds nothing to the GPU bytes or maxima.
 */
export type GeometryEmbeddedTextureStats = {
  count: number
  /** Images decoded to RGBA8 on the GPU: everything but KTX2. */
  uncompressedCount: number
  /** Image bytes stored in the GLB. Absent when read from a live scene, which has no encoded form. */
  totalEncodedBytes?: number
  /** RGBA8 with its mipmaps (w * h * 4 * 4/3), or one byte per pixel for KTX2. */
  estimatedGpuBytes: number
  maxWidth: number
  maxHeight: number
}
export const GeometryEmbeddedTextureStats: z.ZodType<
  GeometryEmbeddedTextureStats,
  GeometryEmbeddedTextureStats
> = z.object({
  count,
  uncompressedCount: count,
  totalEncodedBytes: count.optional(),
  estimatedGpuBytes: count,
  maxWidth: count,
  maxHeight: count,
})

/**
 * What the compiler read from the script's output, by naming convention:
 * `part:<id>` objects, `slot_<id>` materials, `anchor:<id>` empties, lights
 * (`light:<id>` empties or three.js lights), a `cutout` mesh and a `collider`
 * mesh. Positions are in the artifact's frame (bottom-centre origin).
 */
export const GeometryArtifactManifest = z.object({
  lods: ManifestLodsV1.optional(),
  bounds: z.object({ min: vec3, max: vec3 }),
  params: z.array(GeometryScriptParamSpec).default([]),
  parts: z
    .array(
      z.object({
        id: z.string(),
        label: z.string().optional(),
        /** What the part is, for queries ("column", "beam", "slab"); from `userData.type`. */
        type: z.string().optional(),
        bounds: z.object({ min: vec3, max: vec3 }).optional(),
      }),
    )
    .default([]),
  /** Upward-facing flat areas things can rest on, e.g. a porch landing: height and XZ outline. */
  surfaces: z
    .array(
      z.object({
        part: z.string().optional(),
        y: finite,
        polygon: z.array(z.tuple([finite, finite])),
      }),
    )
    .default([]),
  slots: z
    .array(
      z.object({
        id: z.string(),
        label: z.string().optional(),
        color: z.string().optional(),
        roughness: finite.optional(),
        metalness: finite.optional(),
        transparent: z.boolean().optional(),
        emissive: z.boolean().optional(),
      }),
    )
    .default([]),
  anchors: z
    .array(z.object({ id: z.string(), position: vec3, normal: vec3.optional() }))
    .default([]),
  lights: z
    .array(
      z.object({
        id: z.string(),
        position: vec3,
        color: z.string(),
        intensity: finite,
        distance: finite.optional(),
        spot: LightSpot.optional(),
        shadows: z.boolean().optional(),
        glow: LightGlow.optional(),
      }),
    )
    .default([]),
  /**
   * Downward-facing areas ceiling items hang from (a vault plane, a soffit, a
   * beam): XZ outline and the plane a·x + b·y + c·z + d = 0, so a sloped
   * underside gives its height anywhere inside the outline.
   */
  undersides: z
    .array(
      z.object({
        part: z.string().optional(),
        polygon: z.array(z.tuple([finite, finite])),
        plane: z.tuple([finite, finite, finite, finite]),
      }),
    )
    .default([]),
  /** The module's AnimationClips; `open`, `close` and `loop` drive the object's controls. */
  animations: z.array(z.object({ name: z.string(), duration: finite })).default([]),
  /** Vertical cutter footprints in the normalized artifact frame. Absent in older artifacts. */
  cutters: z
    .array(
      z.object({
        host: z.enum(['mounted', 'wall', 'ceiling', 'slab']),
        polygon: z.array(z.array(finite).length(2)).min(3),
        minY: finite,
        maxY: finite,
      }),
    )
    .optional(),
  cutout: z.boolean().default(false),
  collider: z.boolean().default(false),
  shape: GeometryShape.optional(),
  uv: GeometryUvReport.optional(),
  /** Visible mesh instances after compiler merging. Older artifacts have no mesh counts. */
  stats: z
    .object({
      meshes: z.number().int().nonnegative(),
      emissiveMeshes: z.number().int().nonnegative(),
      transparentMeshes: z.number().int().nonnegative(),
      animatedMeshes: z.number().int().nonnegative(),
      distinctMaterials: z.number().int().nonnegative(),
      instancedCopies: z.number().int().nonnegative().optional(),
      /** Textures packed in the full-detail GLB. Absent when it has none, and in older artifacts. */
      embeddedTextures: GeometryEmbeddedTextureStats.optional(),
    })
    .optional(),
  triangles: z.number().int().nonnegative(),
  /**
   * Built for a room's floor or a wall face: the share of it (less its holes) the build covers,
   * seen square-on, two decimals. Joints count as bare.
   */
  coverage: finite.min(0).max(1).optional(),
  /**
   * With `coverage`, up to four rectangles bounding its largest bare patches, largest first, in
   * the host's frame: a floor's plan (x, z), a face's (x along the wall from its start, y up).
   * Gaps a joint's width (under 2 cm) are not patches.
   */
  uncovered: z
    .array(z.object({ min: z.tuple([finite, finite]), max: z.tuple([finite, finite]) }))
    .max(4)
    .optional(),
})
export type GeometryArtifactManifest = z.infer<typeof GeometryArtifactManifest>

export const GeometryScriptMount = z.enum(['floor', 'wall', 'wall-side', 'ceiling'])
export type GeometryScriptMount = z.infer<typeof GeometryScriptMount>

/** What a compile hands the scene: the artifact's hash, how it mounts, the resolved params and the manifest. */
export type CompiledGeometryScript = {
  /** The destination identity reserved before artifact uploads. */
  nodeId?: string
  /** sha256 of the GLB. */
  sha256: string
  /** sha256 of the module text that produced it. */
  script: string
  language: GeometryScriptLanguage
  mount: GeometryScriptMount
  params: Record<string, GeometryScriptParamValue>
  manifest: GeometryArtifactManifest
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/)

/**
 * Geometry authored as a plain three.js module (`export const params`,
 * `export default function build({ params, inputs, THREE, lib })`) or a Blender
 * `bpy` module (`PARAMS`, `def build(params)`). The compiled artifact is what
 * renders; the code only re-runs on an edit.
 */
export const GeometryScriptSource = z.object({
  kind: z.literal('script'),
  meta: GeometrySourceMeta.optional(),
  language: GeometryScriptLanguage.default('three'),
  /** sha256 of the module's UTF-8 text, stored as its language's artifact type: the code never rides in the scene. */
  script: sha256,
  params: z.record(z.string(), GeometryScriptParamValue).default({}),
  /** sha256 of the GLB the current code + params compiled to. */
  artifact: sha256,
  manifest: GeometryArtifactManifest,
  /**
   * The thumbnail and the top-down floor-plan image an editor took of a GLB,
   * as image artifacts. They describe the node only while `artifact` is still
   * the GLB they were taken of.
   */
  images: z.object({ artifact: sha256, thumbnail: sha256, floorPlan: sha256 }).optional(),
})
export type GeometryScriptSource = z.infer<typeof GeometryScriptSource>
