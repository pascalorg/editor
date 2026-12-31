import dedent from 'dedent'
import { z } from 'zod'
import { BaseNode, nodeType, objectId } from '../base'
import { RoofBuildUp } from '../build-up'
import {
  projectStructuralParent,
  structuralConstruction,
  structuralFields,
} from '../element-construction'
import type { MaterialSchema as MaterialSchemaType } from '../material'
import { MaterialSchema } from '../material'
import { getBarrelRoofProfile } from './barrel-roof'
import { RoofCovering } from './roof-covering'
import { RoofGlazing, RoofSystemType } from './roof-glazing-config'
import { getRoofModuleFaces, getRoofShapeRatios, ROOF_SHAPE_DEFAULTS } from './roof-segment-shape'
import { RoofEaveCut, RoofType } from './roof-types'

export { ROOF_SHAPE_DEFAULTS } from './roof-segment-shape'
export { RoofEaveCut, RoofType } from './roof-types'
export const MIN_ROOF_SEGMENT_TRIM_SPAN = 0.1
export const MIN_ROOF_SEGMENT_DIMENSION = 0.5
export const MAX_ROOF_PITCH = 85
const DEFAULT_ROOF_SEGMENT_WIDTH = 8
const DEFAULT_ROOF_SEGMENT_DEPTH = 6

export const RoofSegmentTrim = z
  .object({
    left: z.number().min(0).default(0),
    right: z.number().min(0).default(0),
    front: z.number().min(0).default(0),
    back: z.number().min(0).default(0),
    frontLeft: z.number().min(0).default(0),
    frontRight: z.number().min(0).default(0),
    backLeft: z.number().min(0).default(0),
    backRight: z.number().min(0).default(0),
    frontLeftX: z.number().min(0).default(0),
    frontLeftZ: z.number().min(0).default(0),
    frontRightX: z.number().min(0).default(0),
    frontRightZ: z.number().min(0).default(0),
    backLeftX: z.number().min(0).default(0),
    backLeftZ: z.number().min(0).default(0),
    backRightX: z.number().min(0).default(0),
    backRightZ: z.number().min(0).default(0),
  })
  .default({
    left: 0,
    right: 0,
    front: 0,
    back: 0,
    frontLeft: 0,
    frontRight: 0,
    backLeft: 0,
    backRight: 0,
    frontLeftX: 0,
    frontLeftZ: 0,
    frontRightX: 0,
    frontRightZ: 0,
    backLeftX: 0,
    backLeftZ: 0,
    backRightX: 0,
    backRightZ: 0,
  })

export type RoofSegmentTrim = z.infer<typeof RoofSegmentTrim>

// Surveyed boundaries, cutouts and layer offsets, in the shed's slope frame.
// Positions are x, height relative to the pitch plane, z in metres. Keeping
// split vertices preserves seams when dimensions or pitch are edited.
// Keep fitted planes bounded through undo, clipboard, autosave and worker snapshots.
// Larger scans belong in a referenced asset, outside the parametric scene.
const MAX_FITTED_VERTICES = 20_000
export const FittedRoofSurface = z
  .object({
    width: z.number().finite().positive(),
    depth: z.number().finite().positive(),
    positions: z
      .array(z.number().finite())
      .min(9)
      .max(MAX_FITTED_VERTICES * 3),
    indices: z
      .array(z.number().int().nonnegative())
      .min(3)
      .max(MAX_FITTED_VERTICES * 6),
    uvs: z
      .array(z.number().finite())
      .max(MAX_FITTED_VERTICES * 2)
      .optional(),
  })
  .refine(
    ({ positions, indices, uvs }) =>
      positions.length % 3 === 0 &&
      indices.length % 3 === 0 &&
      indices.every((i) => i < positions.length / 3) &&
      (!uvs || uvs.length * 3 === positions.length * 2),
    'Invalid fitted roof triangle or texture coordinates',
  )

export const LegacyRoofSegmentNode = BaseNode.extend({
  id: objectId('rseg'),
  type: nodeType('roof-segment'),
  // Catch-all material — splatted across all 4 slots in the renderer
  // when no role-specific override is set. Kept for back-compat with
  // older scenes; new paint operations should prefer the role fields.
  material: MaterialSchema.optional(),
  materialPreset: z.string().optional(),
  // Role-specific overrides mirror the parent roof's surface roles.
  // When set they win over the segment's catch-all `material` and over
  // the parent roof's role / catch-all materials. Resolution order:
  //   segment role → segment catch-all → roof role → roof catch-all.
  topMaterial: MaterialSchema.optional(),
  topMaterialPreset: z.string().optional(),
  // A segment's own detail overrides the roof's; absent, inherit it without changing old scenes.
  covering: RoofCovering.optional(),
  edgeMaterial: MaterialSchema.optional(),
  edgeMaterialPreset: z.string().optional(),
  wallMaterial: MaterialSchema.optional(),
  wallMaterialPreset: z.string().optional(),
  position: z.tuple([z.number(), z.number(), z.number()]).default([0, 0, 0]),
  // Rotation around Y axis in radians
  rotation: z.number().default(0),
  // Roof shape type
  roofType: RoofType.default('gable'),
  fittedSurface: FittedRoofSurface.optional(),
  barrelRise: z.number().finite().positive().optional(),
  barrelSegments: z.number().int().min(4).max(32).optional(),
  roofSystem: RoofSystemType.optional(),
  glazing: RoofGlazing.optional(),
  slots: z.record(z.string(), z.string()).optional(),
  // Footprint dimensions
  width: z.number().default(8),
  depth: z.number().default(6),
  // Angular extent of a conical roof. A full cone uses 2π. A signed
  // sweep preserves the direction of the curved wall used to create a
  // conical sector; other roof types ignore both fields.
  conicalStartAngle: z.number().optional(),
  conicalSweepAngle: z
    .number()
    .min(-Math.PI * 2)
    .max(Math.PI * 2)
    .optional(),
  // Overrides the stored sector angles without discarding them, allowing
  // the panel to switch back to the original clipped wall sweep.
  conicalFullCircle: z.boolean().optional(),
  // Segment-local distances trimmed from each footprint side. The trim
  // boundary is projected vertically through the roof volume, so the
  // resulting edge follows the actual sloped roof surfaces.
  trim: RoofSegmentTrim,
  // Wall height beneath the roof
  wallHeight: z.number().default(0.5),
  // Roof pitch in degrees — angle of the primary slope face.
  // For gable/hip/shed this is the only slope; for gambrel/mansard/dutch
  // it is the steep (lower) slope. The overall peak height is derived
  // from pitch + footprint + roofType via getActiveRoofHeight().
  pitch: z.number().min(0).max(MAX_ROOF_PITCH).default(40),
  // Structure thicknesses
  wallThickness: z.number().default(0.1),
  deckThickness: z.number().default(0.1),
  overhang: z.number().default(0.3),
  // How far the roof reaches past the gable-end walls' outside faces, in plan (a gable's or
  // gambrel's ends, a shed's sides). Absent, as far as the eaves reach (`overhang` is along the slope).
  gableOverhang: z.number().min(0).optional(),
  shingleThickness: z.number().default(0.05),
  // The plane's layers, outside in. Present, `deckThickness` and `shingleThickness` are derived
  // from it and written with it (`roofBuildUpPatch`); absent, they are the plane's own.
  buildUp: RoofBuildUp.optional(),
  arc: z
    .object({
      centerX: z.number(),
      centerZ: z.number(),
      radius: z.number(),
    })
    .optional()
    .describe(
      'Concentric-arc descriptor for a curved shed deck, in segment-local coordinates (center + true radius). Absent for a straight deck.',
    ),
  shedSideInfillSpan: z.number().positive().optional(),
  shedSideInfillMinX: z.number().optional(),
  shedSideInfillMaxX: z.number().optional(),
  shedFootprintPieces: z.array(z.array(z.tuple([z.number(), z.number()])).min(3)).optional(),
  shedOpenEndSides: z.array(z.enum(['left', 'right'])).optional(),
  // Shared scene-scope data for comparing shed seams that live under separate
  // roof parents. Kind-owned assembly code supplies it; the renderer remains
  // independent of the kind that produced the segment.
  shedJointFrame: z
    .object({
      position: z.tuple([z.number(), z.number(), z.number()]),
      rotation: z.number(),
    })
    .optional(),
  shedJointOwnerId: z.string().optional(),
  shedJointNeighborIds: z.array(z.string()).optional(),
  shedJointScopeId: z.string().optional(),
  managedByParent: z.boolean().default(false),
  wallShell: z.enum(['auto', 'include', 'omit']).default('auto'),
  shedInsetEndPanels: z.boolean().default(false),
  // Fascia and rake boards on the eaves and rakes (gable, hip, shed, flat), built from the segment
  // itself so they follow its pitch, size, overhang, layers and eave cut (core's `roofEaveProfile`).
  fascia: z.boolean().optional(),
  // How the rafter tails are cut at the eaves, the fascia with them (`RoofEaveCut`); absent, plumb.
  eaveCut: RoofEaveCut.optional(),
  // Shed only: the board on the high edge. Off when that edge meets a wall
  // (a porch cover on a ledger); a lean-to never has one.
  fasciaHighEdge: z.boolean().optional(),
  // The boards' height and thickness; absent, a 1x as deep as the tails need (`roofEaveProfile`).
  // With a height set, a flat roof's boards rise to the roof's top: a coping band over the deck and
  // membrane edges.
  fasciaHeight: z.number().positive().optional(),
  fasciaDepth: z.number().positive().optional(),
  // The boards' and rakes' own finish; absent, they take the wall role's, as they always did.
  fasciaMaterial: MaterialSchema.optional(),
  fasciaMaterialPreset: z.string().optional(),
  // The wall band between the top plate and the eaves (a raised heel) is wall, not trim: its own
  // finish; absent, the roof's, then the walls' below it.
  heelMaterial: MaterialSchema.optional(),
  heelMaterialPreset: z.string().optional(),
  // Each gable end's own finish (−x is the left, +x the right, as `getRoofSegmentWallFaces` names
  // them); absent, the edge role's, as every gable took before they could be painted apart.
  gableLeftMaterial: MaterialSchema.optional(),
  gableLeftMaterialPreset: z.string().optional(),
  gableRightMaterial: MaterialSchema.optional(),
  gableRightMaterialPreset: z.string().optional(),
  // Shape-specific ratios. Only the pair matching `roofType` is read; the
  // rest are inert. Defined on every segment so the panel can flip
  // roofType without losing the previous shape's tuning.
  gambrelLowerWidthRatio: z
    .number()
    .min(0.1)
    .max(0.9)
    .default(ROOF_SHAPE_DEFAULTS.gambrelLowerWidthRatio),
  gambrelLowerHeightRatio: z
    .number()
    .min(0.1)
    .max(0.9)
    .default(ROOF_SHAPE_DEFAULTS.gambrelLowerHeightRatio),
  mansardSteepWidthRatio: z
    .number()
    .min(0.05)
    .max(0.45)
    .default(ROOF_SHAPE_DEFAULTS.mansardSteepWidthRatio),
  mansardSteepHeightRatio: z
    .number()
    .min(0.1)
    .max(0.9)
    .default(ROOF_SHAPE_DEFAULTS.mansardSteepHeightRatio),
  dutchHipWidthRatio: z
    .number()
    .min(0.05)
    .max(0.45)
    .default(ROOF_SHAPE_DEFAULTS.dutchHipWidthRatio),
  dutchHipHeightRatio: z
    .number()
    .min(0.1)
    .max(0.9)
    .default(ROOF_SHAPE_DEFAULTS.dutchHipHeightRatio),
  dutchWaistLengthRatio: z
    .number()
    .min(0.1)
    .max(1)
    .default(ROOF_SHAPE_DEFAULTS.dutchWaistLengthRatio),
  dutchGabletRake: z.number().min(0).max(3).default(ROOF_SHAPE_DEFAULTS.dutchGabletRake),
  dutchTopRakeThickness: z
    .number()
    .min(0.01)
    .max(0.5)
    .default(ROOF_SHAPE_DEFAULTS.dutchTopRakeThickness),
  // Hosted accessories — chimney, dormer, skylight, box-vent,
  // ridge-vent, solar-panel, gutter. Each accessory's `parentId` points back
  // here; the segment renderer mounts them recursively via
  // `<NodeRenderer>` so they inherit the segment's transform stack.
  // Required for `createNode(child, segmentId)` to append the child
  // to this array — see
  // `wiki/architecture/node-definitions.md` ("Host kinds need a
  // `children` field on the schema").
  children: z.array(z.string()).default([]),
}).describe(
  dedent`
  Roof segment node - an individual roof module within a roof group.
  Each segment generates a complete architectural volume (walls + roof).
  Multiple segments can be combined to form complex roof shapes.
  - roofType: hip, gable, shed, gambrel, dutch, mansard, flat, conical, barrel
  - barrelRise: arch rise in metres, limited to half the depth/span
  - barrelSegments: 4–32 flat arch bays, default 12
  - width/depth: footprint dimensions
  - conicalStartAngle / conicalSweepAngle: angular extent of a conical sector (radians)
  - conicalFullCircle: temporarily render the complete cone while preserving the sector angles
  - trim: segment-local side cut distances
  - wallHeight: height of walls below the roof
  - pitch: roof slope in degrees (angle of the primary slope face)
  - wallThickness/deckThickness: structural thicknesses
  - overhang: eave overhang distance, along the slope
  - gableOverhang: reach past the gable-end walls in plan (gable, gambrel, shed); absent = the eaves' reach
  - shingleThickness: outer shingle layer thickness
  - buildUp: layers outside in (roofing, underlayment, sheathing, structure, insulation, finish); sets deckThickness and shingleThickness
  - fascia: fascia and rake boards on the eaves and rakes (gable, hip, shed, flat) (off when absent)
  - eaveCut: how the rafter tails are cut at the eaves — plumb, square (to the slope) or plumb-level (a boxed eave with a level soffit); plumb when absent
  - fasciaHighEdge: shed only — a board on the high edge (off when it meets a wall; on when absent)
  - fasciaHeight/fasciaDepth: the boards' size (a 1x as deep as the tails need when absent); with a height, a flat roof's boards reach its top
  - fasciaMaterial/fasciaMaterialPreset: the boards' and rakes' finish (the wall role's when absent)
  - heelMaterial/heelMaterialPreset: the wall band under the eaves (the roof's, then the walls' below, when absent)
  - gableLeftMaterial/gableRightMaterial (+Preset): one gable end's finish (the edge role's when absent)
  - gambrelLowerWidthRatio / gambrelLowerHeightRatio: kink position on gambrel roofs
  - mansardSteepWidthRatio / mansardSteepHeightRatio: waist position on mansard roofs
  - dutchHipWidthRatio / dutchHipHeightRatio: hip-to-gable split on dutch roofs
  - dutchWaistLengthRatio: gable waist span along the ridge axis
  - dutchGabletRake: gablet barge-board overhang past the gablet end-wall (m, 0 = none)
  - dutchTopRakeThickness: thickness of the top gable rake slab
  `,
)

export const RoofSegmentNode = BaseNode.extend({
  ...structuralFields('roof-segment'),
  ...LegacyRoofSegmentNode.shape,
})
  .overwrite((node) => {
    if (node.parentId?.startsWith('roof_') && !node.partOf)
      node.partOf = { assemblyId: node.parentId as `roof_${string}`, partId: node.id }
    return projectStructuralParent(node)
  })
  .describe(LegacyRoofSegmentNode.description!)
export const RoofSegmentConstruction = structuralConstruction('roof-segment', RoofSegmentNode)
  .branches.native
export type RoofSegmentNode = z.infer<typeof RoofSegmentNode>

export function getConicalRoofCoverage(
  node: Pick<RoofSegmentNode, 'conicalFullCircle' | 'conicalStartAngle' | 'conicalSweepAngle'>,
): {
  fullCircle: boolean
  startAngle: number
  sweepAngle: number
} {
  const storedSweep = node.conicalSweepAngle
  const inferredFullCircle =
    storedSweep === undefined || Math.abs(storedSweep) >= Math.PI * 2 - 1e-4
  const fullCircle = node.conicalFullCircle ?? inferredFullCircle
  if (fullCircle) {
    return { fullCircle: true, startAngle: 0, sweepAngle: -Math.PI * 2 }
  }
  const hasClippedSweep = storedSweep !== undefined && Math.abs(storedSweep) < Math.PI * 2 - 1e-4
  return {
    fullCircle: false,
    startAngle: node.conicalStartAngle ?? 0,
    sweepAngle: hasClippedSweep ? storedSweep : -Math.PI,
  }
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
}

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function normalizeTrimAxis(start: unknown, end: unknown, span: number): readonly [number, number] {
  const maxTotal = Math.max(0, finiteNonNegative(span) - MIN_ROOF_SEGMENT_TRIM_SPAN)
  let a = Math.min(finiteNonNegative(start), maxTotal)
  let b = Math.min(finiteNonNegative(end), maxTotal)
  const total = a + b

  if (total > maxTotal && total > 0) {
    const scale = maxTotal / total
    a *= scale
    b *= scale
  }

  return [a, b] as const
}

export function normalizeRoofSegmentTrim(
  node: Pick<RoofSegmentNode, 'width' | 'depth'> & { trim?: Partial<RoofSegmentTrim> },
): RoofSegmentTrim {
  const trim = node.trim ?? {}
  const [left, right] = normalizeTrimAxis(trim.left, trim.right, node.width)
  const [back, front] = normalizeTrimAxis(trim.back, trim.front, node.depth)
  const maxWidthDiagonal = Math.max(0, finiteNonNegative(node.width) - left - right)
  const maxDepthDiagonal = Math.max(0, finiteNonNegative(node.depth) - front - back)
  const maxWidthPair = Math.max(0, maxWidthDiagonal - MIN_ROOF_SEGMENT_TRIM_SPAN)
  const maxDepthPair = Math.max(0, maxDepthDiagonal - MIN_ROOF_SEGMENT_TRIM_SPAN)
  let [frontLeftX, frontLeftZ] = normalizeCornerAxisTrim(
    trim.frontLeft,
    trim.frontLeftX,
    trim.frontLeftZ,
    maxWidthPair,
    maxDepthPair,
  )
  let [frontRightX, frontRightZ] = normalizeCornerAxisTrim(
    trim.frontRight,
    trim.frontRightX,
    trim.frontRightZ,
    maxWidthPair,
    maxDepthPair,
  )
  let [backLeftX, backLeftZ] = normalizeCornerAxisTrim(
    trim.backLeft,
    trim.backLeftX,
    trim.backLeftZ,
    maxWidthPair,
    maxDepthPair,
  )
  let [backRightX, backRightZ] = normalizeCornerAxisTrim(
    trim.backRight,
    trim.backRightX,
    trim.backRightZ,
    maxWidthPair,
    maxDepthPair,
  )

  for (let i = 0; i < 3; i += 1) {
    ;[frontLeftX, frontRightX] = normalizeTrimPair(frontLeftX, frontRightX, maxWidthPair)
    ;[backLeftX, backRightX] = normalizeTrimPair(backLeftX, backRightX, maxWidthPair)
    ;[frontLeftZ, backLeftZ] = normalizeTrimPair(frontLeftZ, backLeftZ, maxDepthPair)
    ;[frontRightZ, backRightZ] = normalizeTrimPair(frontRightZ, backRightZ, maxDepthPair)
  }

  const frontLeft = Math.min(frontLeftX, frontLeftZ)
  const frontRight = Math.min(frontRightX, frontRightZ)
  const backLeft = Math.min(backLeftX, backLeftZ)
  const backRight = Math.min(backRightX, backRightZ)

  return {
    left,
    right,
    front,
    back,
    frontLeft,
    frontRight,
    backLeft,
    backRight,
    frontLeftX,
    frontLeftZ,
    frontRightX,
    frontRightZ,
    backLeftX,
    backLeftZ,
    backRightX,
    backRightZ,
  }
}

function normalizeTrimPair(a: number, b: number, maxTotal: number): [number, number] {
  const total = a + b
  if (total <= maxTotal || total <= 0) return [a, b]
  const scale = maxTotal / total
  return [a * scale, b * scale]
}

function normalizeCornerAxisTrim(
  scalar: unknown,
  axisX: unknown,
  axisZ: unknown,
  maxX: number,
  maxZ: number,
): [number, number] {
  const x = finiteNonNegative(axisX)
  const z = finiteNonNegative(axisZ)
  const fallback = finiteNonNegative(scalar)
  if (x > 0 || z > 0) {
    return [Math.min(x, maxX), Math.min(z, maxZ)]
  }
  return [Math.min(fallback, maxX), Math.min(fallback, maxZ)]
}

// ----------------------------------------------------------------------------
// Pitch ↔ roof-peak height
//
// Pitch is the angle of the primary slope face. For each roof type the
// "primary slope" maps to a specific (rise, run) pair on the constructed
// geometry — gambrel/mansard/dutch have a multi-face slope and we standardise
// on the lower / steep face. These helpers are the single conversion point;
// all geometry consumers should call `getActiveRoofHeight` instead of reading
// a stored roofHeight field.
// ----------------------------------------------------------------------------

/** Shape of the per-type ratios consumed by the slope helpers. */
type ShapeRatios = {
  gambrelLowerWidthRatio: number
  gambrelLowerHeightRatio: number
  mansardSteepWidthRatio: number
  mansardSteepHeightRatio: number
  dutchHipWidthRatio: number
  dutchHipHeightRatio: number
  dutchWaistLengthRatio: number
}

type PitchInputs = {
  roofType: RoofType
  width: number
  depth: number
} & Partial<ShapeRatios>

export type DutchRoofMetrics = {
  axis: 'x' | 'z'
  inset: number
  waistHalfX: number
  waistHalfZ: number
  ridgeStart: readonly [number, number]
  ridgeEnd: readonly [number, number]
  shoulderInsetAlongDepth: number
  shoulderInsetAlongWidth: number
}

function getDutchUpperShellBounds(
  node: Pick<RoofSegmentNode, 'width' | 'depth'> &
    Partial<
      Pick<RoofSegmentNode, 'dutchHipWidthRatio' | 'dutchWaistLengthRatio' | 'dutchGabletRake'>
    >,
) {
  const metrics = getDutchRoofMetrics(node)
  const width = finitePositive(node.width, DEFAULT_ROOF_SEGMENT_WIDTH)
  const depth = finitePositive(node.depth, DEFAULT_ROOF_SEGMENT_DEPTH)
  const rake = node.dutchGabletRake ?? ROOF_SHAPE_DEFAULTS.dutchGabletRake
  const rakeReach =
    metrics.axis === 'x'
      ? Math.min(Math.max(0, rake), Math.max(0, width / 2 - metrics.waistHalfX) * 0.98)
      : Math.min(Math.max(0, rake), Math.max(0, depth / 2 - metrics.waistHalfZ) * 0.98)

  return {
    ...metrics,
    upperHalfX: metrics.axis === 'x' ? metrics.waistHalfX + rakeReach : metrics.waistHalfX,
    upperHalfZ: metrics.axis === 'x' ? metrics.waistHalfZ : metrics.waistHalfZ + rakeReach,
  }
}

function withRatioDefaults(input: PitchInputs): PitchInputs & ShapeRatios {
  return {
    ...input,
    width: finitePositive(input.width, DEFAULT_ROOF_SEGMENT_WIDTH),
    depth: finitePositive(input.depth, DEFAULT_ROOF_SEGMENT_DEPTH),
    gambrelLowerWidthRatio:
      input.gambrelLowerWidthRatio ?? ROOF_SHAPE_DEFAULTS.gambrelLowerWidthRatio,
    gambrelLowerHeightRatio:
      input.gambrelLowerHeightRatio ?? ROOF_SHAPE_DEFAULTS.gambrelLowerHeightRatio,
    mansardSteepWidthRatio:
      input.mansardSteepWidthRatio ?? ROOF_SHAPE_DEFAULTS.mansardSteepWidthRatio,
    mansardSteepHeightRatio:
      input.mansardSteepHeightRatio ?? ROOF_SHAPE_DEFAULTS.mansardSteepHeightRatio,
    dutchHipWidthRatio: input.dutchHipWidthRatio ?? ROOF_SHAPE_DEFAULTS.dutchHipWidthRatio,
    dutchHipHeightRatio: input.dutchHipHeightRatio ?? ROOF_SHAPE_DEFAULTS.dutchHipHeightRatio,
    dutchWaistLengthRatio: input.dutchWaistLengthRatio ?? ROOF_SHAPE_DEFAULTS.dutchWaistLengthRatio,
  }
}

export function getDutchRoofMetrics(
  input: Pick<RoofSegmentNode, 'width' | 'depth'> &
    Partial<Pick<RoofSegmentNode, 'dutchHipWidthRatio' | 'dutchWaistLengthRatio'>>,
): DutchRoofMetrics {
  const width = finitePositive(input.width, DEFAULT_ROOF_SEGMENT_WIDTH)
  const depth = finitePositive(input.depth, DEFAULT_ROOF_SEGMENT_DEPTH)
  const inset =
    Math.min(width, depth) * (input.dutchHipWidthRatio ?? ROOF_SHAPE_DEFAULTS.dutchHipWidthRatio)
  const waistLengthRatio = input.dutchWaistLengthRatio ?? ROOF_SHAPE_DEFAULTS.dutchWaistLengthRatio

  if (width >= depth) {
    const waistHalfX = Math.max(0, (width / 2 - inset) * waistLengthRatio)
    const waistHalfZ = Math.max(0, depth / 2 - inset)
    return {
      axis: 'x',
      inset,
      waistHalfX,
      waistHalfZ,
      ridgeStart: [-waistHalfX, 0],
      ridgeEnd: [waistHalfX, 0],
      shoulderInsetAlongDepth: Math.max(0, depth / 2 - waistHalfZ),
      shoulderInsetAlongWidth: Math.max(0, width / 2 - waistHalfX),
    }
  }

  const waistHalfX = Math.max(0, width / 2 - inset)
  const waistHalfZ = Math.max(0, (depth / 2 - inset) * waistLengthRatio)
  return {
    axis: 'z',
    inset,
    waistHalfX,
    waistHalfZ,
    ridgeStart: [0, waistHalfZ],
    ridgeEnd: [0, -waistHalfZ],
    shoulderInsetAlongDepth: Math.max(0, depth / 2 - waistHalfZ),
    shoulderInsetAlongWidth: Math.max(0, width / 2 - waistHalfX),
  }
}

function getPrimarySlopeRun(input: PitchInputs & ShapeRatios): number {
  const min = Math.min(input.width, input.depth)
  switch (input.roofType) {
    case 'conical':
      return input.width / 2
    case 'shed':
      return input.depth
    case 'gable':
      return input.depth / 2
    case 'gambrel':
      return (input.depth / 2) * input.gambrelLowerWidthRatio
    case 'mansard':
      return min * input.mansardSteepWidthRatio
    case 'dutch':
      return min * input.dutchHipWidthRatio
    default:
      return min / 2
  }
}

// Fraction of the overall peak height that is taken up by the primary slope.
function getPrimarySlopeRiseFraction(input: PitchInputs & ShapeRatios): number {
  switch (input.roofType) {
    case 'gambrel':
      return input.gambrelLowerHeightRatio
    case 'mansard':
      return input.mansardSteepHeightRatio
    case 'dutch':
      return input.dutchHipHeightRatio
    default:
      return 1
  }
}

export type SegmentSlopeFrame = {
  /** Horizontal half-span of the primary slope face (eave-to-ridge). */
  run: number
  /** Vertical height of the primary slope face. */
  rise: number
  /** tan(pitch). 0 for flat or zero-pitch segments. */
  tanTheta: number
  /** cos(pitch). 1 for flat or zero-pitch segments. */
  cosTheta: number
  /** sin(pitch). 0 for flat or zero-pitch segments. */
  sinTheta: number
  /** Overall eave-to-peak height of the assembled roof. */
  activeRh: number
}

/**
 * One stop for the slope math every roof-segment consumer needs. Builds
 * `run`, `rise`, the trig triple, and the overall peak height from the
 * segment's pitch + footprint + roofType. Before this helper existed,
 * the table was duplicated in three places (the brush builder, the
 * skylight surface-frame routine, and the segment-hit raycaster) and
 * silently drifted when a new roof type was added.
 */
export function getSegmentSlopeFrame(
  node: Pick<RoofSegmentNode, 'roofType' | 'pitch' | 'width' | 'depth'> &
    Partial<ShapeRatios> &
    Pick<Partial<RoofSegmentNode>, 'barrelRise' | 'barrelSegments'>,
): SegmentSlopeFrame {
  if (node.roofType === 'barrel') {
    const run = Math.max(0.005, node.depth / 2)
    const rise = Math.min(run, node.barrelRise ?? run / 2)
    const tanTheta = rise / run
    const cosTheta = 1 / Math.sqrt(1 + tanTheta * tanTheta)
    return { run, rise, tanTheta, cosTheta, sinTheta: tanTheta * cosTheta, activeRh: rise }
  }
  const ratios = withRatioDefaults(node)
  const run = getPrimarySlopeRun(ratios)
  // `!(pitch > 0)` (not `pitch <= 0`) so a missing/NaN pitch — e.g. a segment
  // from an older migration that only set `roofHeight`, or stale persisted data —
  // resolves to a flat frame instead of computing `Math.tan(NaN)` → NaN geometry,
  // which poisons the merged-roof CSG ("Coplanar clip not handled" + NaN positions).
  if (node.roofType === 'flat' || !(node.pitch > 0)) {
    return { run, rise: 0, tanTheta: 0, cosTheta: 1, sinTheta: 0, activeRh: 0 }
  }
  const pitchRad = (node.pitch * Math.PI) / 180
  const tanTheta = Math.tan(pitchRad)
  const cosTheta = Math.cos(pitchRad) || 1
  const sinTheta = Math.sin(pitchRad)
  const rise = run * tanTheta
  const activeRh = rise / getPrimarySlopeRiseFraction(ratios)
  return { run, rise, tanTheta, cosTheta, sinTheta, activeRh }
}

/**
 * The eave-to-peak height of the assembled segment, derived from pitch +
 * footprint + roofType. Replaces the legacy `roofHeight` field on the node.
 */
export function getActiveRoofHeight(node: Parameters<typeof getSegmentSlopeFrame>[0]): number {
  return getSegmentSlopeFrame(node).activeRh
}

export type RoofSegmentVisibleTopBounds = {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  width: number
  depth: number
}

/** Whether a form's ends along the segment's width are rakes, not eaves: they take `gableOverhang`. */
export function roofTypeHasRakes(roofType: RoofType): boolean {
  return roofType === 'gable' || roofType === 'gambrel' || roofType === 'shed'
}

/**
 * How far a segment's deck reaches past its wall centre lines in plan, along its own x (the ridge,
 * where a gable, gambrel or shed has its rakes) and z (the eaves): half the wall's thickness, then
 * the eaves' overhang, which the node stores along the slope, or at the rakes its `gableOverhang`.
 */
export function getRoofSegmentDeckReach(
  segment: Pick<RoofSegmentNode, 'roofType' | 'pitch' | 'width' | 'depth'> &
    Partial<Pick<RoofSegmentNode, 'wallThickness' | 'overhang' | 'gableOverhang'>>,
): { x: number; z: number } {
  const half = finiteNonNegative(segment.wallThickness) / 2
  // A barrel's arch springs from its eaves, and its ends reach out by the overhang, unsloped.
  if (segment.roofType === 'barrel') return { x: half + finiteNonNegative(segment.overhang), z: 0 }
  const z = half + finiteNonNegative(segment.overhang) * getSegmentSlopeFrame(segment).cosTheta
  const gable = segment.gableOverhang
  const raked = roofTypeHasRakes(segment.roofType) && Number.isFinite(gable)
  return { x: raked ? half + finiteNonNegative(gable) : z, z }
}

/**
 * The body of a segment's shape reaching `xExt` past its walls at the rakes and `zExt` at the eaves,
 * `lift` higher: its size, its eaves' height, its rise, and where a mansard breaks.
 */
export function getRoofSegmentVolume(
  segment: RoofSegmentNode,
  xExt: number,
  zExt: number,
  lift = 0,
  onPlate = false,
): { w: number; d: number; wh: number; rh: number; mansardI: number } {
  const { roofType, width, depth, wallHeight } = segment
  const { activeRh, tanTheta } = getSegmentSlopeFrame(segment)
  const drop = zExt * tanTheta
  const eave = wallHeight - drop + lift
  const hangs = wallHeight <= 0 && !onPlate && drop !== 0
  const breaks = Math.min(width, depth) * getRoofShapeRatios(segment).mansardSteepWidthRatio
  return {
    w: Math.max(0.01, width + 2 * xExt),
    d: Math.max(0.01, depth + 2 * zExt),
    wh: hangs ? eave : Math.max(0.05, eave),
    rh: activeRh > 0 ? activeRh + (roofType === 'shed' ? 2 : 1) * drop : activeRh,
    mansardI: Math.max(0.005, breaks - (getRoofSegmentDeckReach(segment).z - zExt)),
  }
}

/**
 * How far a segment's ends along its width reach past its wall centre lines in plan, for the readers
 * that measure its eaves by the stored `overhang` (gutters, lean-to attachments, the sheets): a
 * gable's, gambrel's or shed's ends are rakes, at the deck's edge (`getRoofSegmentDeckReach`); the
 * other forms' ends are eaves like their sides, at `overhang`.
 */
export function getRoofSegmentEndReach(
  segment: Pick<RoofSegmentNode, 'roofType' | 'pitch' | 'width' | 'depth'> &
    Partial<Pick<RoofSegmentNode, 'wallThickness' | 'overhang' | 'gableOverhang'>>,
): number {
  return roofTypeHasRakes(segment.roofType)
    ? getRoofSegmentDeckReach(segment).x
    : finiteNonNegative(segment.overhang)
}

export function getRoofSegmentVisibleTopBounds(
  segment: RoofSegmentNode,
): RoofSegmentVisibleTopBounds {
  const { activeRh, sinTheta } = getSegmentSlopeFrame(segment)
  const width = finitePositive(segment.width, DEFAULT_ROOF_SEGMENT_WIDTH)
  const depth = finitePositive(segment.depth, DEFAULT_ROOF_SEGMENT_DEPTH)
  const trim = normalizeRoofSegmentTrim({ ...segment, width, depth })
  // A fitted surface already includes its overhang and finish within its
  // measured dimensions. Synthetic offsets would put handles past its eaves.
  const fitted =
    segment.roofType === 'shed' && !!segment.fittedSurface && segment.roofSystem !== 'glazed'
  const reach = fitted ? { x: 0, z: 0 } : getRoofSegmentDeckReach(segment)
  const shingleOverhang =
    fitted || segment.roofSystem === 'glazed'
      ? 0
      : finiteNonNegative(segment.shingleThickness) * sinTheta

  let xExt = reach.x
  let frontExt = reach.z
  let backExt = reach.z

  if (
    segment.roofType === 'hip' ||
    segment.roofType === 'conical' ||
    segment.roofType === 'mansard' ||
    segment.roofType === 'dutch'
  ) {
    xExt += shingleOverhang
    frontExt += shingleOverhang
    backExt += shingleOverhang
  } else if (segment.roofType === 'gable' || segment.roofType === 'gambrel') {
    frontExt += shingleOverhang
    backExt += shingleOverhang
  } else if (segment.roofType === 'shed' && activeRh > 0) {
    frontExt += shingleOverhang
  }

  let minX = trim.left > 0 ? -width / 2 + trim.left : -width / 2 - xExt
  let maxX = trim.right > 0 ? width / 2 - trim.right : width / 2 + xExt
  let minZ = trim.back > 0 ? -depth / 2 + trim.back : -depth / 2 - backExt
  let maxZ = trim.front > 0 ? depth / 2 - trim.front : depth / 2 + frontExt

  if (trim.frontLeftX > 0 && trim.frontLeftZ > 0 && maxZ - trim.frontLeftZ < 0) {
    minX = Math.max(minX, minX + (trim.frontLeftX * (trim.frontLeftZ - maxZ)) / trim.frontLeftZ)
  }
  if (trim.backLeftX > 0 && trim.backLeftZ > 0 && minZ + trim.backLeftZ > 0) {
    minX = Math.max(minX, minX + (trim.backLeftX * (trim.backLeftZ + minZ)) / trim.backLeftZ)
  }
  if (trim.frontRightX > 0 && trim.frontRightZ > 0 && maxZ - trim.frontRightZ < 0) {
    maxX = Math.min(maxX, maxX - (trim.frontRightX * (trim.frontRightZ - maxZ)) / trim.frontRightZ)
  }
  if (trim.backRightX > 0 && trim.backRightZ > 0 && minZ + trim.backRightZ > 0) {
    maxX = Math.min(maxX, maxX - (trim.backRightX * (trim.backRightZ + minZ)) / trim.backRightZ)
  }

  if (trim.frontLeftX > 0 && trim.frontLeftZ > 0 && minX + trim.frontLeftX > 0) {
    maxZ = Math.min(maxZ, maxZ - (trim.frontLeftZ * (trim.frontLeftX + minX)) / trim.frontLeftX)
  }
  if (trim.frontRightX > 0 && trim.frontRightZ > 0 && maxX - trim.frontRightX < 0) {
    maxZ = Math.min(maxZ, maxZ - (trim.frontRightZ * (trim.frontRightX - maxX)) / trim.frontRightX)
  }
  if (trim.backLeftX > 0 && trim.backLeftZ > 0 && minX + trim.backLeftX > 0) {
    minZ = Math.max(minZ, minZ + (trim.backLeftZ * (trim.backLeftX + minX)) / trim.backLeftX)
  }
  if (trim.backRightX > 0 && trim.backRightZ > 0 && maxX - trim.backRightX < 0) {
    minZ = Math.max(minZ, minZ + (trim.backRightZ * (trim.backRightX - maxX)) / trim.backRightX)
  }

  return {
    minX,
    maxX,
    minZ,
    maxZ,
    width: Math.max(0.01, maxX - minX),
    depth: Math.max(0.01, maxZ - minZ),
  }
}

/** Segment-local surface height used by roof accessory placement and hit disambiguation. */
export function getRoofSegmentSurfaceY(
  node: Pick<RoofSegmentNode, 'roofType' | 'width' | 'depth' | 'wallHeight'> &
    Parameters<typeof getSegmentSlopeFrame>[0],
  localX: number,
  localZ: number,
): number {
  const slopeFrame = getSegmentSlopeFrame(node)
  const activeRh = slopeFrame.activeRh
  if (node.roofType === 'barrel') {
    const profile = getBarrelRoofProfile(node.depth, activeRh, node.barrelSegments ?? 12)
    const z = Math.max(-node.depth / 2, Math.min(node.depth / 2, localZ))
    for (let i = 1; i < profile.length; i++) {
      const a = profile[i - 1]!,
        b = profile[i]!
      if (z <= b[0] + 1e-8)
        return node.wallHeight + a[1] + ((b[1] - a[1]) * (z - a[0])) / (b[0] - a[0])
    }
    return node.wallHeight
  }
  const peakY = node.wallHeight + activeRh
  if (activeRh === 0) return node.wallHeight

  if (node.roofType === 'gambrel' || node.roofType === 'mansard' || node.roofType === 'hip') {
    const faces = getRoofModuleFaces({
      type: node.roofType,
      w: node.width,
      d: node.depth,
      wh: node.wallHeight,
      rh: activeRh,
      baseY: node.wallHeight - 1,
      baseW: node.width,
      baseD: node.depth,
      tanTheta: slopeFrame.tanTheta,
      insets: {},
      shapeRatios: getRoofShapeRatios(node),
    })
    let top: number | undefined
    for (const face of faces) {
      const a = face[0]
      if (!a) continue
      for (let i = 1; i + 1 < face.length; i++) {
        const b = face[i]!,
          c = face[i + 1]!
        const determinant = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z)
        if (Math.abs(determinant) < 1e-10) continue
        const u = ((b.z - c.z) * (localX - c.x) + (c.x - b.x) * (localZ - c.z)) / determinant
        const v = ((c.z - a.z) * (localX - c.x) + (a.x - c.x) * (localZ - c.z)) / determinant
        if (u < -1e-8 || v < -1e-8 || u + v > 1 + 1e-8) continue
        const y = u * a.y + v * b.y + (1 - u - v) * c.y
        top = top === undefined ? y : Math.max(top, y)
      }
    }
    if (top !== undefined) return top
  }

  if (node.roofType === 'gable') {
    const t = node.depth > 0 ? Math.abs(localZ) / (node.depth / 2) : 0
    return peakY - t * activeRh
  }

  if (node.roofType === 'dutch') {
    const hipHeightRatio = node.dutchHipHeightRatio ?? ROOF_SHAPE_DEFAULTS.dutchHipHeightRatio
    const metrics = getDutchUpperShellBounds(node)
    const lowerRise = activeRh * hipHeightRatio
    if (metrics.axis === 'x') {
      const waistHalfZ = Math.max(0.0001, metrics.waistHalfZ)
      if (Math.abs(localX) <= metrics.upperHalfX && Math.abs(localZ) <= waistHalfZ) {
        const upperRise = activeRh * (1 - hipHeightRatio)
        const upperTan = upperRise / waistHalfZ
        return peakY - Math.abs(localZ) * upperTan
      }

      const xProgressDenom = Math.max(0.0001, node.width / 2 - metrics.waistHalfX)
      const zProgressDenom = Math.max(0.0001, node.depth / 2 - waistHalfZ)
      const xProgress = Math.max(0, Math.abs(localX) - metrics.waistHalfX) / xProgressDenom
      const zProgress = Math.max(0, Math.abs(localZ) - waistHalfZ) / zProgressDenom
      return node.wallHeight + lowerRise * (1 - Math.min(1, Math.max(xProgress, zProgress)))
    }

    const waistHalfX = Math.max(0.0001, metrics.waistHalfX)
    if (Math.abs(localX) <= waistHalfX && Math.abs(localZ) <= metrics.upperHalfZ) {
      const upperRise = activeRh * (1 - hipHeightRatio)
      const upperRun = waistHalfX
      const upperTan = upperRise / upperRun
      return peakY - Math.abs(localX) * upperTan
    }
    const xProgressDenom = Math.max(0.0001, node.width / 2 - waistHalfX)
    const zProgressDenom = Math.max(0.0001, node.depth / 2 - metrics.waistHalfZ)
    const xProgress = Math.max(0, Math.abs(localX) - waistHalfX) / xProgressDenom
    const zProgress = Math.max(0, Math.abs(localZ) - metrics.waistHalfZ) / zProgressDenom
    return node.wallHeight + lowerRise * (1 - Math.min(1, Math.max(xProgress, zProgress)))
  }

  if (node.roofType === 'shed') {
    const t = (localZ + node.depth / 2) / (node.depth || 1)
    return peakY - t * activeRh
  }

  if (node.roofType === 'hip') {
    const fx = node.width > 0 ? Math.abs(localX) / (node.width / 2) : 0
    const fz = node.depth > 0 ? Math.abs(localZ) / (node.depth / 2) : 0
    return peakY - Math.max(fx, fz) * activeRh
  }

  if (node.roofType === 'conical') {
    const radius = Math.max(0.0001, node.width / 2)
    const radialProgress = Math.min(1, Math.hypot(localX, localZ) / radius)
    return peakY - radialProgress * activeRh
  }

  const t = node.depth > 0 ? Math.abs(localZ) / (node.depth / 2) : 0
  return peakY - t * activeRh
}

// A shed segment whose deck follows a concentric arc.
export function isBandedShedSegment(node: Pick<RoofSegmentNode, 'roofType' | 'arc'>): node is Pick<
  RoofSegmentNode,
  'roofType' | 'arc'
> & {
  arc: NonNullable<RoofSegmentNode['arc']>
} {
  return node.roofType === 'shed' && node.arc != null && Number.isFinite(node.arc.radius)
}

/**
 * Inverse of `getActiveRoofHeight` — recover the pitch a legacy
 * `roofHeight` value would correspond to. Used by the scene migration.
 * Ratio overrides are optional and default to the shape defaults.
 */
export function getPitchFromActiveRoofHeight(input: PitchInputs & { roofHeight: number }): number {
  if (input.roofType === 'flat' || input.roofHeight <= 0) return 0
  const ratios = withRatioDefaults(input)
  const run = getPrimarySlopeRun(ratios)
  if (run <= 0) return 0
  const rise = input.roofHeight * getPrimarySlopeRiseFraction(ratios)
  return (Math.atan2(rise, run) * 180) / Math.PI
}

// ----------------------------------------------------------------------------
// Per-segment surface materials
// ----------------------------------------------------------------------------

export type RoofSegmentSurfaceMaterialRole = 'top' | 'edge' | 'wall'
export type RoofSegmentSurfaceMaterialSpec = {
  material?: MaterialSchemaType
  materialPreset?: string
}

function getLegacyRoofSegmentSurfaceMaterial(
  node: RoofSegmentNode,
): RoofSegmentSurfaceMaterialSpec {
  return {
    material: node.material,
    materialPreset: typeof node.materialPreset === 'string' ? node.materialPreset : undefined,
  }
}

/**
 * Resolve the segment-level material for one of the three surface roles.
 * Falls back through: role-specific field → catch-all `material`. Pass the
 * parent roof to `parentFallback` when you want the roof's role material
 * to fill in for an unset segment slot — typical from the renderer.
 */
export function getEffectiveSegmentSurfaceMaterial(
  node: RoofSegmentNode,
  role: RoofSegmentSurfaceMaterialRole,
  parentFallback?: RoofSegmentSurfaceMaterialSpec,
): RoofSegmentSurfaceMaterialSpec {
  if (role === 'top') {
    if (node.topMaterial !== undefined || typeof node.topMaterialPreset === 'string') {
      return {
        material: node.topMaterial,
        materialPreset:
          typeof node.topMaterialPreset === 'string' ? node.topMaterialPreset : undefined,
      }
    }
  } else if (role === 'edge') {
    if (node.edgeMaterial !== undefined || typeof node.edgeMaterialPreset === 'string') {
      return {
        material: node.edgeMaterial,
        materialPreset:
          typeof node.edgeMaterialPreset === 'string' ? node.edgeMaterialPreset : undefined,
      }
    }
  } else if (role === 'wall') {
    if (node.wallMaterial !== undefined || typeof node.wallMaterialPreset === 'string') {
      return {
        material: node.wallMaterial,
        materialPreset:
          typeof node.wallMaterialPreset === 'string' ? node.wallMaterialPreset : undefined,
      }
    }
  }

  const legacy = getLegacyRoofSegmentSurfaceMaterial(node)
  if (legacy.material !== undefined || legacy.materialPreset !== undefined) return legacy

  return parentFallback ?? { material: undefined, materialPreset: undefined }
}

/** A segment's wall-band surfaces painted apart from the edge role: the heel band and each gable. */
export type RoofWallBand = 'heel' | 'gable-left' | 'gable-right'

export const ROOF_WALL_BANDS: readonly RoofWallBand[] = ['heel', 'gable-left', 'gable-right']

const WALL_BAND_FIELDS = {
  heel: ['heelMaterial', 'heelMaterialPreset'],
  'gable-left': ['gableLeftMaterial', 'gableLeftMaterialPreset'],
  'gable-right': ['gableRightMaterial', 'gableRightMaterialPreset'],
} as const

/** The node fields one wall band's finish is stored in. */
export function roofWallBandFields(band: RoofWallBand) {
  const [material, materialPreset] = WALL_BAND_FIELDS[band]
  return { material, materialPreset }
}

/**
 * A wall band's own finish on a segment (or, for the heel, a roof), or null when it has none and
 * the band follows its fallback: the heel the roof's, then the walls' below; a gable the edge role.
 */
export function getRoofWallBandMaterial(
  node: Partial<
    Pick<
      RoofSegmentNode,
      | 'heelMaterial'
      | 'heelMaterialPreset'
      | 'gableLeftMaterial'
      | 'gableLeftMaterialPreset'
      | 'gableRightMaterial'
      | 'gableRightMaterialPreset'
    >
  >,
  band: RoofWallBand,
): RoofSegmentSurfaceMaterialSpec | null {
  const fields = roofWallBandFields(band)
  const material = node[fields.material]
  const materialPreset = node[fields.materialPreset]
  if (material === undefined && typeof materialPreset !== 'string') return null
  return {
    material,
    materialPreset: typeof materialPreset === 'string' ? materialPreset : undefined,
  }
}

/** The fascia and rake boards' own finish, or null when they take the wall role's. */
export function getSegmentFasciaMaterial(
  node: RoofSegmentNode,
): RoofSegmentSurfaceMaterialSpec | null {
  if (node.fasciaMaterial === undefined && typeof node.fasciaMaterialPreset !== 'string')
    return null
  return {
    material: node.fasciaMaterial,
    materialPreset:
      typeof node.fasciaMaterialPreset === 'string' ? node.fasciaMaterialPreset : undefined,
  }
}

/**
 * Returns true when the segment has any segment-level material override —
 * either the legacy catch-all or any of the three role-specific fields.
 * Used by `RoofRenderer` and `updateMergedRoofGeometry` to decide whether
 * the segment should be drawn as its own mesh or folded into the merged
 * shell.
 */
export function hasSegmentMaterialOverride(node: RoofSegmentNode): boolean {
  return (
    node.covering !== undefined ||
    node.material !== undefined ||
    typeof node.materialPreset === 'string' ||
    node.topMaterial !== undefined ||
    typeof node.topMaterialPreset === 'string' ||
    node.edgeMaterial !== undefined ||
    typeof node.edgeMaterialPreset === 'string' ||
    node.wallMaterial !== undefined ||
    typeof node.wallMaterialPreset === 'string' ||
    node.fasciaMaterial !== undefined ||
    typeof node.fasciaMaterialPreset === 'string' ||
    ROOF_WALL_BANDS.some((band) => getRoofWallBandMaterial(node, band) !== null)
  )
}
