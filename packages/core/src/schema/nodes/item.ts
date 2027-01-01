import dedent from 'dedent'
import { z } from 'zod'
import { AssetUrl } from '../asset-url'
import { BaseNode, nodeType, objectId } from '../base'
import type { CollectionId } from '../collections'
import {
  GeometryArtifactManifest,
  GeometryScriptSource,
  LightGlow,
  LightSpot,
} from '../geometry-source'
import { SurfaceBinding } from '../intent'
import { TRANSVERSAL_KINDS } from './transversal'

// --- Control descriptors ---

const toggleControlSchema = z.object({
  kind: z.literal('toggle'),
  label: z.string().optional(),
  default: z.boolean().optional(),
})

const sliderControlSchema = z.object({
  kind: z.literal('slider'),
  label: z.string(),
  min: z.number(),
  max: z.number(),
  step: z.number().default(1),
  unit: z.string().optional(),
  displayMode: z.enum(['slider', 'stepper', 'dial']).default('slider'),
  default: z.number().optional(),
})

const temperatureControlSchema = z.object({
  kind: z.literal('temperature'),
  label: z.string().default('Temperature'),
  min: z.number().default(16),
  max: z.number().default(30),
  unit: z.enum(['C', 'F']).default('C'),
  default: z.number().optional(),
})

const controlSchema = z.discriminatedUnion('kind', [
  toggleControlSchema,
  sliderControlSchema,
  temperatureControlSchema,
])

// --- Effect descriptors ---

const animationEffectSchema = z.object({
  kind: z.literal('animation'),
  // ambient (default): the toggle starts/stops looping clips (a fan).
  // open-close: \`on\` plays once and holds, closing plays \`off\` or \`on\`
  // reversed, and \`loop\` runs throughout (authored objects: a door, a hatch).
  mode: z.enum(['ambient', 'open-close']).optional(),
  // The toggle (index into controls) driving this effect; absent = the first
  // toggle, as catalog items have always worked. Authored objects set it so
  // each of their clips has its own control.
  control: z.number().int().nonnegative().optional(),
  clips: z.object({
    on: z.string().optional(),
    off: z.string().optional(),
    loop: z.string().optional(),
  }),
  // The sound an ambient clip makes while it plays, heard in the walkthrough (`hum`: a fan's
  // motor). Opt-in: a clip without it is silent, so a clock or a turntable never hums.
  sound: z.enum(['hum']).optional(),
})

const lightEffectSchema = z.object({
  kind: z.literal('light'),
  color: z.string().default('#ffffff'),
  intensityRange: z.tuple([z.number(), z.number()]),
  distance: z.number().optional(),
  offset: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  // A spotlight instead of a point light; its direction turns with the item.
  spot: LightSpot.optional(),
  shadows: z.boolean().optional(),
  glow: LightGlow.optional(),
})

const effectSchema = z.discriminatedUnion('kind', [animationEffectSchema, lightEffectSchema])

// --- Interactive descriptor ---

const interactiveSchema = z.object({
  controls: z.array(controlSchema).default([]),
  effects: z.array(effectSchema).default([]),
})

export type ToggleControl = z.infer<typeof toggleControlSchema>
export type SliderControl = z.infer<typeof sliderControlSchema>
export type TemperatureControl = z.infer<typeof temperatureControlSchema>
export type Control = z.infer<typeof controlSchema>
export type AnimationEffect = z.infer<typeof animationEffectSchema>
export type AmbientSound = NonNullable<AnimationEffect['sound']>
export type LightEffect = z.infer<typeof lightEffectSchema>
export type Effect = z.infer<typeof effectSchema>
export type Interactive = z.infer<typeof interactiveSchema>

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const visualCost = {
  triangles: z.number().int().positive(),
  geometryBytes: z.number().int().positive().optional(),
}
const catalogTier = z
  .object({
    ...visualCost,
    url: AssetUrl.optional(),
    hash: digest.optional(),
    slotIds: z.array(z.string()).optional(),
    proxy: z.boolean().optional(),
  })
  .refine((tier) => !!tier.url || !!tier.hash, 'A visual tier needs a URL or artifact hash')

// Pin sidecars to both the catalog URL and the exact bytes used for generation.
// Bounds stay in the original GLB frame, before asset and placement transforms.
const catalogVisualLods = z.object({
  version: z.literal(1),
  base: z
    .object({ ...visualCost, url: AssetUrl, hash: digest })
    .refine(
      ({ url, hash }) => !url.startsWith('artifact://') || url === `artifact://${hash}`,
      'Artifact URL must match the pinned base hash',
    ),
  bounds: GeometryArtifactManifest.shape.bounds.refine(({ min, max }) =>
    min.every((value, axis) => value <= max[axis]!),
  ),
  mid: catalogTier.optional(),
  far: catalogTier.optional(),
  cullFar: z.boolean().optional(),
})

const assetSchema = z.object({
  id: z.string(),
  category: z.string(),
  name: z.string(),
  // Empty when the asset has no thumbnail. This and `floorPlanUrl` drop a URL
  // outside the allowlist instead of failing the node, so scenes saved before
  // the allowlist covered them still load and save.
  thumbnail: z.union([z.literal(''), AssetUrl]).catch(''),
  // Optional top-down 2D image shown inside the item's footprint on the
  // floor plan. When present, replaces the default diagonal-cross marker.
  floorPlanUrl: AssetUrl.optional().catch(undefined),
  // Where the item came from in the catalog. Used by the editor's items
  // panel to filter Library / Community / Mine. The server populates it
  // from `items.userId`: null → 'library', current user → 'mine',
  // other user → 'community'. Defaults to 'library' when absent (e.g.
  // the seeded built-in catalog).
  source: z.enum(['library', 'community', 'mine']).default('library'),
  // True when the item belongs to the caller and is still in draft status.
  // The catalog only loads my drafts (other users' drafts are never
  // published to the catalog). Used so the Community filter can include
  // *my* published items alongside other users', while leaving drafts
  // visible only under Mine.
  isDraft: z.boolean().optional(),
  src: AssetUrl,
  visualLods: catalogVisualLods.optional(),
  dimensions: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]), // [w, h, d]
  attachTo: z.enum(['wall', 'wall-side', 'ceiling']).optional(),
  // Ceiling fixtures (e.g. recessed downlights) that embed *into* the ceiling
  // rather than hang below it: the item seats flush with the ceiling plane
  // (its body rising into the void above) and the ceiling is cut out around
  // the item's footprint. Ignored unless `attachTo === 'ceiling'`.
  recessed: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  // Function-axis tag slugs from the taxonomy. Drives the hierarchical
  // Items-tab browse: a tree node matches when any of its descendant slugs
  // appears here. Absent for the seeded built-in catalog.
  functionTags: z.array(z.string()).optional(),
  // These are "Corrective" transforms to normalize the GLB
  offset: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  rotation: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  scale: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]),
  surface: z
    .object({
      height: z.number(), // where things rest
    })
    .optional(), // undefined = can't place things on it
  interactive: interactiveSchema.optional(),
})

export type AssetInput = z.input<typeof assetSchema>
export type Asset = z.infer<typeof assetSchema>

export {
  TRANSVERSAL_HOSTS,
  TRANSVERSAL_KINDS,
  type TransversalHost,
  type TransversalKind,
} from './transversal'

export const ItemNode = BaseNode.extend({
  id: objectId('item'),
  surfaceBinding: SurfaceBinding.optional(),
  surfaceRotation: z.number().finite().optional(),
  type: nodeType('item'),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  rotation: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  scale: z.tuple([z.number(), z.number(), z.number()]).default([1, 1, 1]),
  side: z.enum(['front', 'back']).optional(),
  /** Present only on building- or site-hosted transversal scripted assemblies (never floor items). */
  transversal: z.enum(TRANSVERSAL_KINDS).optional(),
  children: z.array(z.string()).default([]),

  // Wall attachment properties (only used when asset.attachTo is "wall" or "wall-side")
  wallId: z.string().optional(),
  wallT: z.number().optional(), // 0-1 parametric position along wall
  // Alternative wall host: a roof-segment's generated wall face. When
  // set, `position` is FACE-LOCAL — [u along the face, v = bottom edge,
  // z from the wall mid-plane] — exactly the wall-child convention
  // (ItemSystem's wall-side push applies the same way); the renderer
  // mounts the node inside the face frame (`getRoofWallFaceFrame`).
  roofSegmentId: z.string().optional(),
  roofFace: z.enum(['front', 'back', 'right', 'left']).optional(),
  // Alternative wall-like host: a planar block face. Position is
  // FACE-LOCAL [u, v, normal offset], relative to the live face centroid.
  // The renderer rebuilds the frame from the face normal so the item follows
  // later edits that translate or slope the face.
  blockFaceId: z.string().optional(),

  // Persisted floor-support host (canonical doc — the same field on other
  // floor-placed kinds and walls follows these rules). Written at
  // placement/commit ONLY when overlapping slabs disagree on elevation
  // (ambiguity); absent/null means "elect the support fresh on every
  // read", which is the historical behavior. Read paths PREFER this slab
  // while it still exists and still overlaps the node's footprint, and
  // silently fall back to election otherwise. Deleting the host slab
  // strips the field (deleteNodesAction); a host merely reshaped away is
  // deliberately kept so hosting resumes if the slab's polygon returns.
  // The sentinel value 'ground' (GROUND_SUPPORT_ID) pins the node to the
  // level base — written when a pointer-capped commit elected the ground
  // while a slab (e.g. an elevated deck) still overlapped the footprint.
  supportSlabId: z.string().optional(),

  // Denormalized references to collections this node belongs to
  collectionIds: z.array(z.custom<CollectionId>()).optional(),

  // Per-slot material overrides. Key = slot id (see deriveSlotId), value = a
  // MaterialRef string ('library:<id>' or 'scene:<id>'). Absent = authored /
  // registry default. A dangling ref renders the default (never blocks).
  slots: z.record(z.string(), z.string()).optional(),

  // Geometry authored as a script. When present, `asset.src` is its compiled
  // artifact and `asset.dimensions` its bounds; absent = a catalog GLB.
  source: GeometryScriptSource.optional(),

  asset: assetSchema,
}).describe(dedent`Item node - used to represent a item in the building
  - position: position in level coordinate system (or parent coordinate system if attached)
  - rotation: rotation in level coordinate system (or parent coordinate system if attached)
  - asset: asset data
    - category: category of the item
    - dimensions: size in level coordinate system
    - src: url of the model
    - attachTo: where to attach the item (wall, wall-side, ceiling)
    - offset: corrective position offset for the model
    - rotation: corrective rotation for the model
    - scale: corrective scale for the model
    - tags: tags associated with the item
  - source: optional three.js script the asset was compiled from (script hash, params, artifact hash, manifest)
`)

export type ItemNode = z.infer<typeof ItemNode>

export const LOW_PROFILE_ITEM_SURFACE_MAX_HEIGHT = 0.1

/**
 * Low, floor-resting items like rugs and parking mats can receive items visually,
 * but should not become item parents or block normal floor placement.
 */
export function isLowProfileItemSurface(item: ItemNode): boolean {
  if (item.asset.attachTo) return false
  const surfaceHeight = item.asset.surface
    ? item.asset.surface.height * Math.abs(item.scale[1])
    : getScaledDimensions(item)[1]
  return surfaceHeight <= LOW_PROFILE_ITEM_SURFACE_MAX_HEIGHT
}

/**
 * Returns the effective world-space dimensions of an item after applying its scale
 * (using magnitude so mirrored negative scale keeps positive bounding extents).
 * Use this everywhere item.asset.dimensions is used for spatial calculations.
 */
export function getScaledDimensions(item: ItemNode): [number, number, number] {
  const [w, h, d] = item.asset.dimensions
  const [sx, sy, sz] = item.scale
  return [w * Math.abs(sx), h * Math.abs(sy), d * Math.abs(sz)]
}

/** Let into the ceiling it hangs from, with no cutter of its own. */
export const isRecessed = ({ asset }: ItemNode) => !!asset?.recessed && asset.attachTo === 'ceiling'
