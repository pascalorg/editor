import { z } from 'zod'
import type { ResolvedSectionProfile } from '../schema/types'
import { jointReach, partMoves, placeParts, usesPartTree, validatePartTree } from './joints'
import { extrusionTriangles, sectionRings, sectionThickness } from './section'
import {
  type Bounds,
  boundsOf,
  boxCorners,
  composePoses,
  eulerPose,
  frame,
  hingePose,
  IDENTITY_POSE,
  matrixEuler,
  type Pose,
  posePoint,
  rotateVector,
  sweptEllipsoidBounds,
  sweptPointsBounds,
  transformPoint,
} from './spatial'

/** An expression; version 2 adds select(i, v0, …, vn-1), which is v_i for an integral i in [0, n). */
export type Expr =
  | number
  | string
  | { op: 'add' | 'sub' | 'mul' | 'div' | 'min' | 'max'; args: Expr[] }
  | { op: 'floor' | 'ceil' | 'round' | 'abs' | 'sin' | 'cos'; args: [Expr] }
  | { op: 'mod'; args: [Expr, Expr] }
  | { op: 'select'; args: Expr[] }
/**
 * Coordinate of a regularly spaced member. Expand at authoring time so even old
 * readers see ordinary arithmetic. Pass an explicit index for a nested pattern.
 */
export function linearRepeat(origin: Expr, pitch: Expr, index: Expr = 'index'): Expr {
  return { op: 'add', args: [origin, { op: 'mul', args: [index, pitch] }] }
}

export type Vec3 = [number, number, number]
const id = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/)
const finite = z.number().finite().min(-1000).max(1000)
const expression: z.ZodType<Expr> = z.lazy(() =>
  z.union([
    finite,
    id,
    z.strictObject({
      op: z.enum(['add', 'sub', 'mul', 'div', 'min', 'max']),
      args: z.array(expression).min(2).max(8),
    }),
    z.strictObject({
      op: z.enum(['floor', 'ceil', 'round', 'abs', 'sin', 'cos']),
      args: z.tuple([expression]),
    }),
    z.strictObject({
      op: z.literal('mod'),
      args: z.tuple([expression, expression]),
    }),
    z.strictObject({
      op: z.literal('select'),
      args: z.array(expression).min(2).max(65),
    }),
  ]),
)
export const ExpressionSchema = expression
const vector = z.tuple([expression, expression, expression])
const sectionRing = z
  .array(z.tuple([expression, expression]))
  .min(3)
  .max(64)
// An F1 section whose numbers may be expressions; it evaluates to a ResolvedSectionProfile.
const section = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('rectangle'),
    width: expression,
    depth: expression,
    corner: expression.optional(),
  }),
  z.strictObject({ kind: z.literal('round'), radius: expression, wall: expression.optional() }),
  z.strictObject({ kind: z.literal('oval'), width: expression, depth: expression }),
  z.strictObject({
    kind: z.literal('section'),
    family: z.enum(['I', 'C', 'L', 'T', 'Z', 'rect-tube']),
    width: expression,
    depth: expression,
    web: expression,
    flange: expression,
  }),
  z.strictObject({
    kind: z.literal('polygon'),
    outer: sectionRing,
    holes: z.array(sectionRing).max(16).optional(),
  }),
])
const timing = {
  delay: expression.optional(),
  duration: expression.optional(),
  easing: z.enum(['linear', 'smooth', 'soft']).optional(),
}
const cutCenter = z.tuple([expression, expression]).optional()
const cut = z.discriminatedUnion('shape', [
  z.strictObject({
    shape: z.literal('rect'),
    size: z.tuple([expression, expression]),
    center: cutCenter,
  }),
  z.strictObject({ shape: z.literal('circle'), diameter: expression, center: cutCenter }),
])
const motion = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('hinge'),
    pivot: vector,
    axis: z.enum(['x', 'y', 'z']),
    angle: expression,
    ...timing,
  }),
  z.strictObject({
    kind: z.literal('slide'),
    axis: z.enum(['x', 'y', 'z']),
    distance: expression,
    ...timing,
  }),
  z.strictObject({
    kind: z.literal('spin'),
    pivot: vector,
    axis: z.enum(['x', 'y', 'z']),
    radiansPerSecond: expression,
  }),
])
// Version 2 lifts the part caps; triangles (counted as three.js builds them), bytes, repeat
// counts, expressions and the structural budget bound the rest.
// Inline v2 designs stay under R7's 24 KiB until pinned definitions (P-05) store larger ones.
export const RECIPE_V2_LIMITS = {
  parts: 64,
  partShapes: 512,
  shapes: 512,
  bytes: 24 * 1024,
} as const
export const RECIPE_LIMITS = {
  bytes: 131072,
  depth: 24,
  expressions: 50000,
  shapes: 256,
  triangles: 100000,
  dimension: 30,
  motionParts: 8,
  motionGroups: 32,
  lights: 12,
} as const
// Shape keys keep v1's order (id, primitive, slot, size, position, …), so parsed v1 recipes
// serialize byte for byte as before.
const shapeTail = {
  support: z.boolean().optional(),
  // v2: the shape is built only where this evaluates to nonzero.
  when: expression.optional(),
}
// Sized primitives keep a required size (R1: v1 consumers narrow on primitive and read it).
const solidShape = z.strictObject({
  id,
  primitive: z.enum(['box', 'roundedBox', 'cylinder', 'ellipsoid']),
  slot: id,
  size: vector,
  position: vector,
  rotation: vector.optional(),
  radius: expression.optional(),
  topScale: expression.optional(),
  // v2 cylinders: side count (absent = 24), no end caps, hollow wall (inner radius as a
  // fraction of the outer), and a partial sweep in radians from local +Z toward +X, closed
  // by flat wedge sides unless open.
  segments: z.number().int().min(3).max(64).optional(),
  open: z.boolean().optional(),
  inner: expression.optional(),
  arc: expression.optional(),
  ...shapeTail,
})
// v2 extrude: a section in local x/y, extruded along local z by length, centred.
const extrudeShape = z.strictObject({
  id,
  primitive: z.literal('extrude'),
  slot: id,
  section,
  length: expression,
  bevel: expression.optional(),
  position: vector,
  rotation: vector.optional(),
  ...shapeTail,
})
// v2 revolve: [radius, height] points turned about local Y (segments and arc as on
// cylinders); the shape is closed where the profile meets the axis at both ends.
const revolveShape = z.strictObject({
  id,
  primitive: z.literal('revolve'),
  slot: id,
  profile: z
    .array(z.tuple([expression, expression]))
    .min(2)
    .max(64),
  segments: z.number().int().min(3).max(64).optional(),
  arc: expression.optional(),
  position: vector,
  rotation: vector.optional(),
  ...shapeTail,
})
type RecipeShape =
  | z.infer<typeof solidShape>
  | z.infer<typeof extrudeShape>
  | z.infer<typeof revolveShape>
/** The sized-primitive fields of a shape (none for an extrude). */
function solidFields(
  shape: RecipeShape,
): Partial<
  Pick<
    z.infer<typeof solidShape>,
    'size' | 'radius' | 'topScale' | 'segments' | 'open' | 'inner' | 'arc'
  >
> {
  if (shape.primitive === 'extrude') return {}
  if (shape.primitive === 'revolve') return { segments: shape.segments, arc: shape.arc }
  return shape
}
const RecipeObject = z.strictObject({
  // Version 2 marks content that older readers cannot evaluate; v2-only fields require it.
  version: z.union([z.literal(1), z.literal(2)]),
  name: z.string().min(1).max(100),
  description: z.string().max(600),
  classification: z
    .strictObject({
      category: id,
      functionTags: z.array(z.string().min(1).max(80)).max(16),
      tags: z.array(z.string().min(1).max(80)).max(16),
    })
    .optional(),
  mounting: z
    .strictObject({ attachTo: z.enum(['wall-side', 'ceiling']), reference: id })
    .optional(),
  // v2, floor designs: the design-space height that rests on the host floor.
  base: expression.optional(),
  // v2, ceiling designs: an opening in the host ceiling, drawn in the mounting reference's x/z
  // plane around it. The design may rise above the reference only inside its cut.
  cuts: z.array(cut).min(1).max(1).optional(),
  surfaces: z
    .array(
      z.strictObject({
        id,
        label: z.string().min(1).max(60),
        part: id.optional(),
        position: vector,
        rotation: vector.optional(),
        size: z.tuple([expression, expression]),
      }),
    )
    .max(24)
    .optional(),
  parameters: z
    .array(
      z.strictObject({
        id,
        label: z.string().min(1).max(60),
        default: finite,
        min: finite,
        max: finite,
        step: z.number().positive().max(100),
        // v2: 'bool' is 0 | 1; 'choice' is an index into `options`.
        unit: z.enum(['m', 'count', 'rad', 's', 'bool', 'choice']),
        options: z.array(z.string().min(1).max(60)).min(2).max(16).optional(),
        part: id.optional(),
        axis: z.enum(['x', 'y', 'z']).optional(),
      }),
    )
    .min(1)
    .max(16),
  slots: z
    .array(
      z.strictObject({
        id,
        label: z.string().min(1).max(60),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
        finish: z.enum(['glass', 'metal', 'wood']).optional(),
      }),
    )
    .min(1)
    .max(8),
  parts: z
    .array(
      z.strictObject({
        id,
        label: z.string().min(1).max(60),
        count: expression,
        // v2 part tree: the part moves with `parent` (repeating once, or exactly as often,
        // bound by index) and its shapes, light and joint are authored in `frame`.
        parent: id.optional(),
        frame: z.strictObject({ position: vector, rotation: vector.optional() }).optional(),
        // v2: a repeat is built only where this evaluates to nonzero.
        when: expression.optional(),
        motion: motion.optional(),
        light: z
          .strictObject({
            position: vector,
            color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
            intensity: z.number().finite().gt(0).max(10).optional(),
            distance: z.number().finite().min(0.1).max(10).optional(),
            emissiveSlot: id.optional(),
          })
          .optional(),
        shapes: z
          .array(z.discriminatedUnion('primitive', [solidShape, extrudeShape, revolveShape]))
          .min(1)
          .max(RECIPE_V2_LIMITS.partShapes),
      }),
    )
    .min(1)
    .max(RECIPE_V2_LIMITS.parts),
  // v2: at most one joint per part, keyed by the child part; origin and axis are in the part's
  // frame. Values are radians (revolute, continuous speed per second) or metres (prismatic).
  joints: z
    .array(
      z.strictObject({
        child: id,
        kind: z.enum(['fixed', 'revolute', 'continuous', 'prismatic']),
        origin: vector,
        axis: vector,
        open: expression.optional(),
        rest: expression.optional(),
        range: z.tuple([expression, expression]).optional(),
        speed: expression.optional(),
        ...timing,
      }),
    )
    .max(64)
    .optional(),
  constraints: z
    .array(
      z.strictObject({
        left: expression,
        relation: z.enum(['lte', 'gte']),
        right: expression,
        message: z.string().max(120),
      }),
    )
    .max(24),
})
export const RecipeSchema = RecipeObject.superRefine((recipe, ctx) => {
  const issue = versionIssue(recipe)
  if (issue) ctx.addIssue({ code: 'custom', message: issue })
})
export type Recipe = z.infer<typeof RecipeSchema>
export type EvaluatedShape = {
  id: string
  partId: string
  primitive: 'box' | 'roundedBox' | 'cylinder' | 'ellipsoid' | 'extrude' | 'revolve'
  slot: string
  size: Vec3
  position: Vec3
  rotation: Vec3
  radius: number
  topScale: number
  segments?: number
  open?: boolean
  inner?: number
  arc?: number
  /** Extrude: the evaluated section, centred on the shape; its length is size[2]. */
  section?: ResolvedSectionProfile
  bevel?: number
  /** Revolve: [radius, height] points, centred vertically on the shape. */
  profile?: [number, number][]
  motionGroup?: string
}
export type EvaluatedMotion = {
  id: string
  partId: string
  kind: 'hinge' | 'slide' | 'spin'
  axis: 'x' | 'y' | 'z'
  pivot: Vec3
  amount: number
  delay: number
  duration: number
  easing: 'linear' | 'smooth' | 'soft'
  /** v2 joints: the unit design-space axis when it is not a principal one (`axis` is nearest). */
  direction?: Vec3
  /** v2 joints: the motion group this one rides in. */
  parent?: string
  /** v2 joints: the joint's range relative to its rest value. */
  range?: [number, number]
}
export type EvaluatedLight = {
  id: string
  partId: string
  index: number
  motionGroup?: string
  position: Vec3
  color: string
  intensity: number
  distance: number
  emissiveSlot?: string
}
export type EvaluatedCut = {
  host: 'ceiling'
  /** Closed ring in design-space [x, z], at the mounting reference. */
  ring: [number, number][]
}
export type Surface = {
  id: string
  label: string
  position: Vec3
  rotation: Vec3
  normal: Vec3
  size: [number, number]
}
export type Evaluation = {
  shapes: EvaluatedShape[]
  motions: EvaluatedMotion[]
  lights: EvaluatedLight[]
  motionGroupByInstance: Record<string, string>
  surfaces: Surface[]
  cuts: EvaluatedCut[]
  min: Vec3
  max: Vec3
  dimensions: Vec3
  parameters: Record<string, number>
  triangles: number
  /** Ceiling and floor designs with motion: the rest bounds grown by every motion sample. */
  reach?: { min: Vec3; max: Vec3 }
}

function guardTree(value: unknown, depth = 0, budget = { count: 0 }) {
  if (++budget.count > 12000 || depth > RECIPE_LIMITS.depth)
    throw new Error('Recipe exceeds structural budget')
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Reserved key')
      guardTree(child, depth + 1, budget)
    }
  }
}
function movingParts(recipe: Recipe) {
  return (
    recipe.parts.filter((part) => part.motion).length +
    (recipe.joints ?? []).filter((joint) => joint.kind !== 'fixed').length
  )
}
function findV2Feature(recipe: Recipe): string | null {
  for (const primitive of ['extrude', 'revolve'] as const)
    if (recipe.parts.some((part) => part.shapes.some((shape) => shape.primitive === primitive)))
      return primitive
  if (
    recipe.parts.some((part) =>
      part.shapes.some((shape) =>
        [
          solidFields(shape).segments,
          solidFields(shape).open,
          solidFields(shape).inner,
          solidFields(shape).arc,
        ].some((v) => v !== undefined),
      ),
    )
  )
    return 'Cylinder segments, open, inner and arc'
  if (usesPartTree(recipe)) return 'Part trees and joints'
  if (recipe.parameters.some((p) => p.unit === 'bool' || p.unit === 'choice' || p.options))
    return 'Bool and choice parameters'
  if (
    recipe.parts.some(
      (part) => part.when !== undefined || part.shapes.some((s) => s.when !== undefined),
    )
  )
    return 'when'
  const selects = (value: unknown): boolean =>
    Array.isArray(value)
      ? value.some(selects)
      : Boolean(value && typeof value === 'object') &&
        ((value as { op?: unknown }).op === 'select' ||
          Object.values(value as object).some(selects))
  return selects(recipe) ? 'select' : null
}
/**
 * Version rules the exported schema, parseRecipe and evaluateRecipe all enforce: content
 * only a v2 reader understands must say `version: 2`.
 */
function versionIssue(recipe: Recipe): string | null {
  if (recipe.base !== undefined) {
    if (recipe.version !== 2) return 'A declared base requires recipe version 2'
    if (recipe.mounting)
      return 'A declared base applies to floor designs; mounted designs use their reference'
  }
  if (recipe.version === 1) {
    const feature = findV2Feature(recipe)
    if (feature) return `${feature} requires recipe version 2`
  }
  if (recipe.version === 1 && recipe.parts.length > 16)
    return 'More than 16 parts requires recipe version 2'
  if (recipe.version === 1 && recipe.parts.some((part) => part.shapes.length > 24))
    return 'More than 24 shapes in a part requires recipe version 2'
  if (recipe.version === 2 && recipeBytes(recipe) > RECIPE_V2_LIMITS.bytes)
    return 'A version 2 recipe above 24 KiB needs a pinned definition (P-05); keep it inline under 24 KiB'
  if (recipe.cuts !== undefined) {
    if (recipe.version !== 2) return 'Cuts require recipe version 2'
    if (recipe.mounting?.attachTo !== 'ceiling') return 'Cuts need a ceiling-mounted design'
  }
  return null
}
/** UTF-8 bytes of a recipe's compact JSON: what every inline size cap measures. */
export function recipeBytes(recipe: unknown): number {
  return new TextEncoder().encode(JSON.stringify(recipe)).length
}
export function parseRecipe(input: unknown): Recipe {
  guardTree(input)
  if ((JSON.stringify(input)?.length ?? 0) > RECIPE_LIMITS.bytes)
    throw new Error('Recipe is too large')
  const recipe = RecipeSchema.parse(input)
  if (usesPartTree(recipe)) validatePartTree(recipe)
  for (const list of [recipe.parameters, recipe.slots, recipe.parts]) {
    if (new Set(list.map((x) => x.id)).size !== list.length)
      throw new Error('IDs must be unique within each section')
  }
  for (const p of recipe.parameters) {
    if (p.id === 'index' || p.min > p.max || p.default < p.min || p.default > p.max)
      throw new Error(`Invalid parameter ${p.id}`)
    if (p.unit === 'count' && ![p.min, p.max, p.default, p.step].every(Number.isInteger))
      throw new Error(`Count ${p.id} must be integral`)
    if (
      (p.unit === 'bool' || p.unit === 'choice') &&
      (p.min !== 0 ||
        p.step !== 1 ||
        p.axis ||
        !Number.isInteger(p.default) ||
        p.max !== (p.unit === 'bool' ? 1 : (p.options?.length ?? 0) - 1))
    )
      throw new Error(
        `${p.unit === 'bool' ? 'Bool' : 'Choice'} ${p.id} must run 0..${p.unit === 'bool' ? 1 : 'options - 1'} in steps of 1 with no handle`,
      )
    if (p.options && p.unit !== 'choice')
      throw new Error(`Only choice parameters have options (${p.id})`)
    if (p.part && !recipe.parts.some((part) => part.id === p.part))
      throw new Error(`Unknown part ${p.part}`)
  }
  for (const part of recipe.parts) {
    if (new Set(part.shapes.map((s) => s.id)).size !== part.shapes.length)
      throw new Error(`Duplicate shape in ${part.id}`)
    for (const shape of part.shapes) {
      if (!recipe.slots.some((s) => s.id === shape.slot))
        throw new Error(`Unknown slot ${shape.slot}`)
      const f = solidFields(shape)
      if (f.topScale !== undefined && shape.primitive !== 'cylinder')
        throw new Error(`topScale is only allowed on cylinders (${part.id}/${shape.id})`)
      if ((shape.primitive === 'extrude' || shape.primitive === 'revolve') && shape.support)
        throw new Error(`${shape.primitive} ${part.id}/${shape.id} cannot be a support surface`)
      const cylinderOptions = [f.segments, f.open, f.inner, f.arc]
      if (cylinderOptions.some((option) => option !== undefined)) {
        if (shape.primitive !== 'cylinder' && shape.primitive !== 'revolve')
          throw new Error(
            `segments, open, inner and arc apply to cylinders (${part.id}/${shape.id})`,
          )
        if (shape.support && (f.inner !== undefined || f.arc !== undefined || f.open))
          throw new Error(`Support shape ${part.id}/${shape.id} cannot be hollow, open or partial`)
      }
      if (shape.support && partMoves(recipe, part.id))
        throw new Error(`Moving part ${part.id} cannot contain support shapes`)
      if (shape.primitive === 'ellipsoid' && shape.support)
        throw new Error(`Ellipsoid ${part.id}/${shape.id} cannot be a support surface`)
    }
  }
  if (movingParts(recipe) > RECIPE_LIMITS.motionParts)
    throw new Error(`Recipe exceeds ${RECIPE_LIMITS.motionParts} moving parts`)
  const surfaceIds = (recipe.surfaces ?? []).map((s) => s.id)
  if (new Set(surfaceIds).size !== surfaceIds.length) throw new Error('Duplicate surface ID')
  for (const surface of recipe.surfaces ?? []) {
    if (surface.part && !recipe.parts.some((p) => p.id === surface.part))
      throw new Error('Unknown surface part')
    if (surface.part && partMoves(recipe, surface.part))
      throw new Error(`Named surface ${surface.id} cannot belong to moving part ${surface.part}`)
  }
  if (
    recipe.mounting &&
    !(recipe.surfaces ?? []).some((s) => s.id === recipe.mounting!.reference && !s.part)
  )
    throw new Error('Mounting requires one named, non-repeated reference surface')
  const axes = recipe.parameters.flatMap((p) => (p.axis ? [`${p.part ?? 'design'}:${p.axis}`] : []))
  if (new Set(axes).size !== axes.length)
    throw new Error('Only one handle binding per axis in each part')
  evaluateRecipe(recipe)
  return recipe
}

function shapeCorners(size: Vec3, position: Vec3, rotation: Vec3): Vec3[] {
  const localMin = size.map((v) => -v / 2) as Vec3
  const localMax = size.map((v) => v / 2) as Vec3
  const shapeFrame = frame(position, rotation)
  return boxCorners(localMin, localMax).map((point) => transformPoint(shapeFrame, point))
}

const ROUNDED_BOX_GRID = [-0.5, -0.3, -0.1, 0.1, 0.3, 0.5] as const

/** Exact unique boundary vertices built by `RoundedBoxGeometry(w, h, d, 2, r)`, transformed to design space. */
function roundedBoxFootprint(
  shape: Pick<EvaluatedShape, 'size' | 'position' | 'rotation'> & { radius?: number },
): Vec3[] {
  const rawRadius = shape.radius ?? 0
  if (!Number.isFinite(rawRadius) || !shape.size.every(Number.isFinite)) {
    return [[Number.NaN, Number.NaN, Number.NaN]]
  }
  const r = Math.min(
    shape.size[0] / 2,
    shape.size[1] / 2,
    shape.size[2] / 2,
    Math.max(0, rawRadius),
  )
  if (!(r > 0)) return shapeCorners(shape.size, shape.position, shape.rotation)
  const bx = shape.size[0] / 2 - r
  const by = shape.size[1] / 2 - r
  const bz = shape.size[2] / 2 - r
  const shapeFrame = frame(shape.position, shape.rotation)
  const points: Vec3[] = []
  for (const gx of ROUNDED_BOX_GRID) {
    for (const gy of ROUNDED_BOX_GRID) {
      for (const gz of ROUNDED_BOX_GRID) {
        if (Math.abs(gx) < 0.5 && Math.abs(gy) < 0.5 && Math.abs(gz) < 0.5) continue
        const nx0 = gx - Math.sign(gx) * 0.1
        const ny0 = gy - Math.sign(gy) * 0.1
        const nz0 = gz - Math.sign(gz) * 0.1
        const len = Math.hypot(nx0, ny0, nz0)
        points.push(
          transformPoint(shapeFrame, [
            bx * Math.sign(gx) + (nx0 / len) * r,
            by * Math.sign(gy) + (ny0 / len) * r,
            bz * Math.sign(gz) + (nz0 / len) * r,
          ]),
        )
      }
    }
  }
  return points
}

/** Exact unique vertices and triangle edges built by `SphereGeometry(0.5, 24, 16)` scaled by `shape.size`. */
function ellipsoidMesh(shape: Pick<EvaluatedShape, 'size' | 'position' | 'rotation'>): {
  points: Vec3[]
  edges: [number, number][]
} {
  const f = frame(shape.position, shape.rotation)
  const [rx, ry, rz] = [shape.size[0] / 2, shape.size[1] / 2, shape.size[2] / 2]
  const stacks = 16
  const slices = 24
  const points: Vec3[] = [transformPoint(f, [0, ry, 0]), transformPoint(f, [0, -ry, 0])]
  const edges: [number, number][] = []
  for (let iy = 1; iy < stacks; iy++) {
    const phi = (Math.PI * iy) / stacks
    const sinPhi = Math.sin(phi)
    const y = ry * Math.cos(phi)
    const ringStart = points.length
    for (let ix = 0; ix < slices; ix++) {
      const theta = (2 * Math.PI * ix) / slices
      points.push(
        transformPoint(f, [-rx * Math.cos(theta) * sinPhi, y, rz * Math.sin(theta) * sinPhi]),
      )
      const nextIx = (ix + 1) % slices
      edges.push([ringStart + ix, ringStart + nextIx])
      if (iy === 1) {
        edges.push([0, ringStart + ix])
      } else {
        const prevRingStart = ringStart - slices
        edges.push([prevRingStart + ix, ringStart + ix])
        edges.push([prevRingStart + ix, ringStart + nextIx])
        edges.push([prevRingStart + nextIx, ringStart + ix])
      }
      if (iy === stacks - 1) {
        edges.push([ringStart + ix, 1])
      }
    }
  }
  return { points, edges }
}

/** Axis-aligned bounds of one evaluated shape in the design frame. */
export function shapeBounds(
  shape: Pick<EvaluatedShape, 'primitive' | 'size' | 'position' | 'rotation'> & { radius?: number },
) {
  if (shape.primitive === 'roundedBox') {
    if (shape.radius !== undefined && !Number.isFinite(shape.radius)) {
      return boundsOf([[Number.NaN, Number.NaN, Number.NaN]])
    }
    if ((shape.radius ?? 0) > 0 && shape.rotation.some((v) => v !== 0)) {
      return boundsOf(roundedBoxFootprint(shape))
    }
  }
  if (shape.primitive !== 'ellipsoid') {
    const { size, position, rotation } = shape
    if (!size.every((n) => Number.isFinite(n) && n >= 0.001))
      return boundsOf(shapeCorners(size, position, rotation))
    // For each world axis the extreme corner takes the sign of each projection.
    // Keep transformPoint's multiply/add order, including halving before rotation.
    const x = size[0] / 2,
      y = size[1] / 2,
      z = size[2] / 2
    const extent: Vec3 = [x, y, z]
    if (rotation.some((angle) => angle !== 0)) {
      const [a, b, c] = frame(position, rotation).axes
      for (let k = 0; k < 3; k++)
        extent[k] = Math.abs(a[k]!) * x + Math.abs(b[k]!) * y + Math.abs(c[k]!) * z
    }
    return boundsOf([
      [position[0] - extent[0], position[1] - extent[1], position[2] - extent[2]],
      [position[0] + extent[0], position[1] + extent[1], position[2] + extent[2]],
    ])
  }
  const axes = [0, 1, 2].map((axis) =>
    rotateVector([0, 1, 2].map((j) => (j === axis ? 1 : 0)) as Vec3, shape.rotation),
  )
  const extent = [0, 1, 2].map((k) =>
    Math.hypot(...axes.map((axis, j) => (axis[k]! * shape.size[j]!) / 2)),
  ) as Vec3
  return boundsOf([
    shape.position.map((v, k) => v - extent[k]!) as Vec3,
    shape.position.map((v, k) => v + extent[k]!) as Vec3,
  ])
}

function shapeCutSliceHull(shape: EvaluatedShape): { points: Vec3[]; edges: [number, number][] } {
  const boxEdges: [number, number][] = [
    [0, 1],
    [1, 3],
    [3, 2],
    [2, 0],
    [4, 5],
    [5, 7],
    [7, 6],
    [6, 4],
    [0, 4],
    [1, 5],
    [2, 6],
    [3, 7],
  ]
  if (shape.primitive === 'roundedBox' && shape.radius > 0) {
    const rawRadius = shape.radius ?? 0
    if (!Number.isFinite(rawRadius) || !shape.size.every(Number.isFinite)) {
      return { points: [[Number.NaN, Number.NaN, Number.NaN]], edges: [] }
    }
    const r = Math.min(
      shape.size[0] / 2,
      shape.size[1] / 2,
      shape.size[2] / 2,
      Math.max(0, rawRadius),
    )
    if (!(r > 0)) {
      return { points: shapeCorners(shape.size, shape.position, shape.rotation), edges: boxEdges }
    }
    const bx = shape.size[0] / 2 - r
    const by = shape.size[1] / 2 - r
    const bz = shape.size[2] / 2 - r
    const shapeFrame = frame(shape.position, shape.rotation)
    const points: Vec3[] = []
    const idxMap = new Map<number, number>()
    for (let ix = 0; ix < 6; ix++) {
      for (let iy = 0; iy < 6; iy++) {
        for (let iz = 0; iz < 6; iz++) {
          const gx = ROUNDED_BOX_GRID[ix]!
          const gy = ROUNDED_BOX_GRID[iy]!
          const gz = ROUNDED_BOX_GRID[iz]!
          if (Math.abs(gx) < 0.5 && Math.abs(gy) < 0.5 && Math.abs(gz) < 0.5) continue
          const nx0 = gx - Math.sign(gx) * 0.1
          const ny0 = gy - Math.sign(gy) * 0.1
          const nz0 = gz - Math.sign(gz) * 0.1
          const len = Math.hypot(nx0, ny0, nz0)
          const idx = points.length
          idxMap.set(ix * 36 + iy * 6 + iz, idx)
          points.push(
            transformPoint(shapeFrame, [
              bx * Math.sign(gx) + (nx0 / len) * r,
              by * Math.sign(gy) + (ny0 / len) * r,
              bz * Math.sign(gz) + (nz0 / len) * r,
            ]),
          )
        }
      }
    }
    const edges: [number, number][] = []
    const pushEdge = (a: number | undefined, b: number | undefined) => {
      if (a !== undefined && b !== undefined) edges.push([a, b])
    }
    for (let ix = 0; ix < 6; ix++) {
      for (let iy = 0; iy < 6; iy++) {
        for (let iz = 0; iz < 6; iz++) {
          const u = idxMap.get(ix * 36 + iy * 6 + iz)
          if (u === undefined) continue
          for (const [nx, ny, nz] of [
            [ix + 1, iy, iz],
            [ix, iy + 1, iz],
            [ix, iy, iz + 1],
          ] as const) {
            if (nx >= 6 || ny >= 6 || nz >= 6) continue
            pushEdge(u, idxMap.get(nx * 36 + ny * 6 + nz))
          }
          // Include both diagonals of each boundary quad so warped spherical corner patches
          // preserve their outward triangulation ridge when clipped against yPlane.
          if ((iz === 0 || iz === 5) && ix < 5 && iy < 5) {
            pushEdge(u, idxMap.get((ix + 1) * 36 + (iy + 1) * 6 + iz))
            pushEdge(
              idxMap.get((ix + 1) * 36 + iy * 6 + iz),
              idxMap.get(ix * 36 + (iy + 1) * 6 + iz),
            )
          }
          if ((iy === 0 || iy === 5) && ix < 5 && iz < 5) {
            pushEdge(u, idxMap.get((ix + 1) * 36 + iy * 6 + (iz + 1)))
            pushEdge(
              idxMap.get((ix + 1) * 36 + iy * 6 + iz),
              idxMap.get(ix * 36 + iy * 6 + (iz + 1)),
            )
          }
          if ((ix === 0 || ix === 5) && iy < 5 && iz < 5) {
            pushEdge(u, idxMap.get(ix * 36 + (iy + 1) * 6 + (iz + 1)))
            pushEdge(
              idxMap.get(ix * 36 + (iy + 1) * 6 + iz),
              idxMap.get(ix * 36 + iy * 6 + (iz + 1)),
            )
          }
        }
      }
    }
    return { points, edges }
  }
  if (shape.primitive === 'extrude' && shape.section) {
    const f = frame(shape.position, shape.rotation)
    const outer = sectionRings(shape.section).outer
    const m = outer.length
    const halfZ = shape.size[2] / 2
    const points = [-halfZ, halfZ].flatMap((z) =>
      outer.map(([x, y]) => transformPoint(f, [x, y, z])),
    )
    const edges: [number, number][] = []
    for (let i = 0; i < m; i++) {
      const next = (i + 1) % m
      edges.push([i, next], [m + i, m + next], [i, m + i])
    }
    return { points, edges }
  }
  if (shape.primitive === 'ellipsoid') {
    return ellipsoidMesh(shape)
  }
  // Revolve and cylinder slice meshes match the exact rendered LatheGeometry / CylinderGeometry
  // n-gon vertices (the same invariant used by shapeFootprint and smoothRoundCaps: false) so
  // equal-diameter circle cuts and low-segment faceted prisms stay exact.
  if (shape.primitive === 'revolve' && shape.profile?.length) {
    const f = frame(shape.position, shape.rotation)
    const n = shape.segments ?? 24
    const arc = shape.arc ?? 2 * Math.PI
    const partial = Math.abs(arc) < 2 * Math.PI - 1e-9
    const steps = partial ? n + 1 : n
    const rows = shape.profile.length
    const points: Vec3[] = []
    const edges: [number, number][] = []
    for (let row = 0; row < rows; row++) {
      const [r, y] = shape.profile[row]!
      const rowStart = points.length
      for (let k = 0; k < steps; k++) {
        const theta = (arc * k) / n
        points.push(transformPoint(f, [r * Math.sin(theta), y, r * Math.cos(theta)]))
        if (!partial || k + 1 < steps) {
          edges.push([rowStart + k, rowStart + ((k + 1) % steps)])
        }
        if (row > 0) {
          edges.push([rowStart - steps + k, rowStart + k])
        }
      }
    }
    return { points, edges }
  }
  if (shape.primitive === 'cylinder') {
    const f = frame(shape.position, shape.rotation)
    const n = shape.segments ?? 24
    const arc = shape.arc ?? 2 * Math.PI
    const topScale = shape.topScale ?? 1
    const partial = Math.abs(arc) < 2 * Math.PI - 1e-9
    const steps = partial ? n + 1 : n
    const rims = shape.inner === undefined ? [1] : [1, shape.inner]
    const includeAxis = partial && shape.inner === undefined && !shape.open
    const points: Vec3[] = []
    const edges: [number, number][] = []
    const layerOffsets: number[] = []
    for (const y of [-0.5, 0.5]) {
      const r = y > 0 ? 0.5 * topScale : 0.5
      const layerStart = points.length
      layerOffsets.push(layerStart)
      for (let rimIdx = 0; rimIdx < rims.length; rimIdx++) {
        const scale = rims[rimIdx]!
        const rimStart = points.length
        for (let k = 0; k < steps; k++) {
          const theta = (arc * k) / n
          points.push(
            transformPoint(f, [
              scale * r * Math.sin(theta) * shape.size[0],
              y * shape.size[1],
              scale * r * Math.cos(theta) * shape.size[2],
            ]),
          )
          if (!partial || k + 1 < steps) {
            edges.push([rimStart + k, rimStart + ((k + 1) % steps)])
          }
          if (rimIdx > 0) {
            edges.push([rimStart - steps + k, rimStart + k])
          }
        }
      }
      if (includeAxis) {
        const axisIdx = points.length
        points.push(transformPoint(f, [0, y * shape.size[1], 0]))
        edges.push([layerStart, axisIdx], [layerStart + steps - 1, axisIdx])
      }
    }
    const perLayer = layerOffsets[1]! - layerOffsets[0]!
    for (let k = 0; k < perLayer; k++) {
      edges.push([k, perLayer + k])
    }
    return { points, edges }
  }
  return { points: shapeCorners(shape.size, shape.position, shape.rotation), edges: boxEdges }
}

function clipMeshHullAboveY(
  points: readonly Vec3[],
  edges: readonly [number, number][],
  yPlane: number,
): Vec3[] {
  const out: Vec3[] = []
  let hasBelow = false
  for (const p of points) {
    if (p[1] > yPlane) out.push(p)
    else hasBelow = true
  }
  if (out.length === 0 || !hasBelow) return out
  for (const [i, j] of edges) {
    const a = points[i]!
    const b = points[j]!
    const aAbove = a[1] > yPlane
    const bAbove = b[1] > yPlane
    if (aAbove === bAbove) continue
    const hi = aAbove ? a : b
    const lo = aAbove ? b : a
    const dy = hi[1] - lo[1]
    if (dy <= 0) continue
    const t = Math.min(1, Math.max(0, (hi[1] - yPlane) / dy))
    out.push([hi[0] + t * (lo[0] - hi[0]), yPlane, hi[2] + t * (lo[2] - hi[2])])
  }
  return out
}

// Points whose hull contains the shape: a cylinder's rim vertices or roundedBox's bevel vertices
// (as rendered), otherwise the corners of its oriented box (exact for boxes, conservative for the rest).
function shapeFootprint(shape: EvaluatedShape): Vec3[] {
  if (shape.primitive === 'roundedBox' && shape.radius > 0) {
    return roundedBoxFootprint(shape)
  }
  if (shape.primitive === 'ellipsoid') {
    return ellipsoidMesh(shape).points
  }
  if (shape.primitive === 'revolve') {
    // Each profile point's ring as rendered, along the arc.
    const f = frame(shape.position, shape.rotation)
    const n = shape.segments ?? 24,
      arc = shape.arc ?? 2 * Math.PI
    const steps = Math.abs(arc) < 2 * Math.PI - 1e-9 ? n + 1 : n
    return shape.profile!.flatMap(([r, y]) =>
      Array.from({ length: steps }, (_, k) => {
        const theta = (arc * k) / n
        return transformPoint(f, [r * Math.sin(theta), y, r * Math.cos(theta)])
      }),
    )
  }
  if (shape.primitive !== 'cylinder')
    return shapeCorners(shape.size, shape.position, shape.rotation)
  const f = frame(shape.position, shape.rotation)
  const n = shape.segments ?? 24,
    arc = shape.arc ?? 2 * Math.PI,
    topScale = shape.topScale ?? 1
  const partial = Math.abs(arc) < 2 * Math.PI - 1e-9
  // Rim vertices as rendered, along the arc; a hollow arc adds its inner rim; a closed
  // partial solid (wedge sides through the axis) adds the axis.
  const rims = shape.inner === undefined ? [1] : [1, shape.inner]
  return [-0.5, 0.5].flatMap((y) => {
    const r = y > 0 ? 0.5 * topScale : 0.5
    const points = rims.flatMap((scale) =>
      Array.from({ length: partial ? n + 1 : n }, (_, k) => {
        const theta = (arc * k) / n
        return transformPoint(f, [
          scale * r * Math.sin(theta) * shape.size[0],
          y * shape.size[1],
          scale * r * Math.cos(theta) * shape.size[2],
        ])
      }),
    )
    return partial && shape.inner === undefined && !shape.open
      ? [...points, transformPoint(f, [0, y * shape.size[1], 0])]
      : points
  })
}

function circumscribedArcDirections(arc: number, segments = 24): [number, number][] {
  if (!Number.isFinite(arc)) return [[Number.NaN, Number.NaN]]
  if (arc === 0) return [[0, 1]]
  const m = Number.isFinite(segments) ? Math.max(24, Math.trunc(segments)) : 24
  if (Math.abs(arc) >= 2 * Math.PI - 1e-9) {
    const sec = 1 / Math.cos(Math.PI / m)
    return Array.from({ length: m }, (_, k) => {
      const theta = (2 * Math.PI * k) / m
      return [sec * Math.sin(theta), sec * Math.cos(theta)]
    })
  }
  const sec = 1 / Math.cos(Math.abs(arc) / (2 * m))
  const dirs: [number, number][] = [[0, 1]]
  for (let k = 0; k < m; k++) {
    const thetaMid = (arc * (k + 0.5)) / m
    dirs.push([sec * Math.sin(thetaMid), sec * Math.cos(thetaMid)])
  }
  dirs.push([Math.sin(arc), Math.cos(arc)])
  return dirs
}

/** Conservative outer hull points of one evaluated shape in the design frame (circumscribed tangent vertices for cylinder/revolve, oriented bounding-box corners otherwise). */
export function shapeReachPoints(shape: EvaluatedShape): Vec3[] {
  if (shape.primitive === 'roundedBox') {
    const rawRadius = shape.radius ?? 0
    if (!Number.isFinite(rawRadius)) return [[Number.NaN, Number.NaN, Number.NaN]]
    if (rawRadius > 0) return roundedBoxFootprint(shape)
  }
  if (shape.primitive === 'revolve') {
    if (!shape.profile?.length) {
      return shapeCorners(shape.size, shape.position, shape.rotation)
    }
    const f = frame(shape.position, shape.rotation)
    const arc = shape.arc ?? 2 * Math.PI
    const dirs = circumscribedArcDirections(arc, shape.segments ?? 24)
    return shape.profile.flatMap(([rawR, y]) => {
      const r = Math.abs(rawR)
      return dirs.map(([sx, cz]) => transformPoint(f, [r * sx, y, r * cz]))
    })
  }
  if (shape.primitive !== 'cylinder') {
    return shapeCorners(shape.size, shape.position, shape.rotation)
  }
  const f = frame(shape.position, shape.rotation)
  const n = shape.segments ?? 24
  const arc = shape.arc ?? 2 * Math.PI
  const topScale = shape.topScale ?? 1
  if (!Number.isFinite(topScale)) return [[Number.NaN, Number.NaN, Number.NaN]]
  const partial = Math.abs(arc) < 2 * Math.PI - 1e-9
  const outerDirs = circumscribedArcDirections(arc, n)
  return [-0.5, 0.5].flatMap((y) => {
    const r = y > 0 ? 0.5 * topScale : 0.5
    const points = outerDirs.map(([sx, cz]) =>
      transformPoint(f, [r * sx * shape.size[0], y * shape.size[1], r * cz * shape.size[2]]),
    )
    if (partial && shape.inner !== undefined) {
      if (!Number.isFinite(shape.inner)) {
        points.push([Number.NaN, Number.NaN, Number.NaN])
      } else if (shape.inner !== 0) {
        const innerR = shape.inner * r
        for (const [sx, cz] of outerDirs) {
          points.push(
            transformPoint(f, [
              innerR * sx * shape.size[0],
              y * shape.size[1],
              innerR * cz * shape.size[2],
            ]),
          )
        }
      } else {
        points.push(transformPoint(f, [0, y * shape.size[1], 0]))
      }
    } else if (partial && !shape.open) {
      points.push(transformPoint(f, [0, y * shape.size[1], 0]))
    }
    return points
  })
}

/** Axis-aligned bounds of one evaluated shape after rotating the design around Y by `yaw` radians. */
export function shapeBoundsAtYaw(shape: EvaluatedShape, yaw = 0): Bounds {
  if (yaw === 0 && shape.primitive !== 'cylinder' && shape.primitive !== 'revolve') {
    return shapeBounds(shape)
  }
  const yawVec = (v: Vec3): Vec3 => (yaw === 0 ? v : rotateVector(v, [0, yaw, 0]))
  if (shape.primitive === 'ellipsoid') {
    const center = yawVec(shape.position)
    const axes = [0, 1, 2].map((axis) =>
      yawVec(rotateVector([0, 1, 2].map((j) => (j === axis ? 1 : 0)) as Vec3, shape.rotation)),
    )
    const extent = [0, 1, 2].map((k) =>
      Math.hypot(...axes.map((axis, j) => (axis[k]! * shape.size[j]!) / 2)),
    ) as Vec3
    return boundsOf([
      center.map((v, k) => v - extent[k]!) as Vec3,
      center.map((v, k) => v + extent[k]!) as Vec3,
    ])
  }
  if (shape.primitive === 'cylinder' && Math.abs(shape.arc ?? 2 * Math.PI) >= 2 * Math.PI - 1e-9) {
    const topScale = shape.topScale ?? 1
    if (!Number.isFinite(topScale)) return boundsOf([[Number.NaN, Number.NaN, Number.NaN]])
    const f = frame(shape.position, shape.rotation)
    const uX = yawVec(f.axes[0])
    const uZ = yawVec(f.axes[2])
    const diskPoints: Vec3[] = []
    for (const [ySign, scale] of [
      [-0.5, 0.5],
      [0.5, 0.5 * topScale],
    ] as const) {
      const c = yawVec(transformPoint(f, [0, ySign * shape.size[1], 0]))
      const rx = Math.abs(scale * shape.size[0])
      const rz = Math.abs(scale * shape.size[2])
      const ext: Vec3 = [
        Math.hypot(rx * uX[0], rz * uZ[0]),
        Math.hypot(rx * uX[1], rz * uZ[1]),
        Math.hypot(rx * uX[2], rz * uZ[2]),
      ]
      diskPoints.push(
        [c[0] - ext[0], c[1] - ext[1], c[2] - ext[2]],
        [c[0] + ext[0], c[1] + ext[1], c[2] + ext[2]],
      )
    }
    return boundsOf(diskPoints)
  }
  if (
    shape.primitive === 'revolve' &&
    shape.profile?.length &&
    Math.abs(shape.arc ?? 2 * Math.PI) >= 2 * Math.PI - 1e-9
  ) {
    const f = frame(shape.position, shape.rotation)
    const uX = yawVec(f.axes[0])
    const uZ = yawVec(f.axes[2])
    const unitExt: Vec3 = [
      Math.hypot(uX[0], uZ[0]),
      Math.hypot(uX[1], uZ[1]),
      Math.hypot(uX[2], uZ[2]),
    ]
    const ringPoints: Vec3[] = []
    for (const [rawR, y] of shape.profile!) {
      const c = yawVec(transformPoint(f, [0, y, 0]))
      const r = Math.abs(rawR)
      ringPoints.push(
        [c[0] - r * unitExt[0], c[1] - r * unitExt[1], c[2] - r * unitExt[2]],
        [c[0] + r * unitExt[0], c[1] + r * unitExt[1], c[2] + r * unitExt[2]],
      )
    }
    return boundsOf(ringPoints)
  }
  return boundsOf(shapeReachPoints(shape).map(yawVec))
}

const sweptBoundsByYawCache = new WeakMap<object, Map<number, { min: Vec3; max: Vec3 } | null>>()
const MAX_SWEPT_BOUNDS_YAW_CACHE_ENTRIES = 64

/**
 * Axis-aligned bounds of an evaluated procedural item (including full motion travel) after
 * rotating the item around Y by `yaw` radians, avoiding √2 box-of-box inflation on spins/arcs.
 */
export function sweptEvaluationBoundsAtYaw(
  evaluated: Pick<Evaluation, 'min' | 'max' | 'dimensions' | 'reach' | 'shapes' | 'motions'>,
  yaw = 0,
): { min: Vec3; max: Vec3 } | null {
  if (!Number.isFinite(yaw)) return null
  const normalizedYaw = yaw === 0 ? 0 : yaw
  let perEvalCache = sweptBoundsByYawCache.get(evaluated)
  if (perEvalCache?.has(normalizedYaw)) {
    const cached = perEvalCache.get(normalizedYaw) ?? null
    return cached ? { min: [...cached.min] as Vec3, max: [...cached.max] as Vec3 } : null
  }
  const store = (result: { min: Vec3; max: Vec3 } | null) => {
    if (!perEvalCache) {
      perEvalCache = new Map()
      sweptBoundsByYawCache.set(evaluated, perEvalCache)
    }
    if (perEvalCache.size >= MAX_SWEPT_BOUNDS_YAW_CACHE_ENTRIES) {
      const oldestKey = perEvalCache.keys().next().value
      if (oldestKey !== undefined) perEvalCache.delete(oldestKey)
    }
    perEvalCache.set(
      normalizedYaw,
      result ? { min: [...result.min] as Vec3, max: [...result.max] as Vec3 } : null,
    )
    return result
  }
  const isFiniteVec3 = (v: unknown): v is Vec3 =>
    Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
  if (
    !isFiniteVec3(evaluated.min) ||
    !isFiniteVec3(evaluated.max) ||
    !isFiniteVec3(evaluated.dimensions) ||
    evaluated.dimensions.some((size) => !(size > 0))
  ) {
    return store(null)
  }
  if (
    evaluated.reach &&
    (!isFiniteVec3(evaluated.reach.min) || !isFiniteVec3(evaluated.reach.max))
  ) {
    return store(null)
  }
  const min: Vec3 = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
  const max: Vec3 = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
  const absorb = (b: { min: Vec3; max: Vec3 }): boolean => {
    if (!isFiniteVec3(b.min) || !isFiniteVec3(b.max)) return false
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k]!, b.min[k]!)
      max[k] = Math.max(max[k]!, b.max[k]!)
    }
    return true
  }

  if (evaluated.shapes.length === 0) {
    const fallback = evaluated.reach ?? evaluated
    const rotated = boundsOf(
      boxCorners(fallback.min, fallback.max).map((p) =>
        normalizedYaw === 0 ? p : rotateVector(p, [0, normalizedYaw, 0]),
      ),
    )
    return store(absorb(rotated) && min.every((lo, axis) => lo <= max[axis]!) ? { min, max } : null)
  }

  for (const shape of evaluated.shapes) {
    try {
      if (!absorb(shapeBoundsAtYaw(shape, normalizedYaw))) return store(null)
    } catch {
      return store(null)
    }
  }

  const hasMovingShape = evaluated.shapes.some((shape) => Boolean(shape.motionGroup))
  if (hasMovingShape) {
    let swept: ReturnType<typeof jointReach>
    try {
      swept = jointReach(evaluated.motions, evaluated.shapes, shapeBounds, {
        yaw: normalizedYaw,
        shapePoints: shapeReachPoints,
      })
    } catch {
      return store(null)
    }
    const motionById = new Map(evaluated.motions.map((motion) => [motion.id, motion]))
    const reachedRoots = new Set(swept.map((entry) => entry.motion.id))
    const coveredGroups = new Set<string>()
    for (const motion of evaluated.motions) {
      let current: (typeof evaluated.motions)[number] | undefined = motion
      const seen = new Set<string>()
      while (current?.parent) {
        if (seen.has(current.id)) {
          current = undefined
          break
        }
        seen.add(current.id)
        current = motionById.get(current.parent)
      }
      if (current && reachedRoots.has(current.id)) {
        coveredGroups.add(motion.id)
      }
    }
    if (
      evaluated.shapes.some(
        (shape) => Boolean(shape.motionGroup) && !coveredGroups.has(shape.motionGroup!),
      )
    ) {
      return store(null)
    }
    for (const { bounds } of swept) {
      if (!absorb(bounds)) return store(null)
    }
  } else if (evaluated.reach) {
    const rotatedReach = boundsOf(
      boxCorners(evaluated.reach.min, evaluated.reach.max).map((p) =>
        normalizedYaw === 0 ? p : rotateVector(p, [0, normalizedYaw, 0]),
      ),
    )
    if (!absorb(rotatedReach)) return store(null)
  }

  if (
    min.some((lo, axis) => !Number.isFinite(lo) || !Number.isFinite(max[axis]!) || lo > max[axis]!)
  ) {
    return store(null)
  }
  return store({ min, max })
}

/** Where a flat motion has carried its group at `fraction` of its travel. */
function motionPose(motion: EvaluatedMotion, fraction: number): Pose {
  const axis = [0, 1, 2].map((k) => (['x', 'y', 'z'][k] === motion.axis ? 1 : 0)) as Vec3
  if (motion.kind === 'slide')
    return { r: IDENTITY_POSE.r, t: axis.map((v) => v * motion.amount * fraction) as Vec3 }
  const angle = motion.kind === 'spin' ? 2 * Math.PI * fraction : motion.amount * fraction
  return hingePose(motion.pivot, axis, angle)
}

const LEGACY_TRIANGLE_CHARGE = { box: 12, roundedBox: 588, cylinder: 96, ellipsoid: 720 } as const
/** A revolve that meets the axis at both ends over a full turn encloses a solid. */
export function revolveIsClosed(shape: Pick<EvaluatedShape, 'profile' | 'arc'>): boolean {
  const profile = shape.profile!
  return (
    profile[0]![0] <= 1e-9 &&
    profile.at(-1)![0] <= 1e-9 &&
    (shape.arc === undefined || shape.arc >= 2 * Math.PI - 1e-9)
  )
}
type RecipeSection = z.infer<typeof section>
/** Triangles of the geometry the renderer builds for an evaluated shape (non-indexed). */
export function shapeTriangles(
  shape: Pick<
    EvaluatedShape,
    | 'primitive'
    | 'topScale'
    | 'segments'
    | 'open'
    | 'inner'
    | 'arc'
    | 'section'
    | 'bevel'
    | 'profile'
  >,
): number {
  switch (shape.primitive) {
    case 'box':
      return 12
    case 'roundedBox':
      return 300 // RoundedBoxGeometry(…, 2): a 5 × 5 grid on each face
    case 'cylinder': {
      // Per side: one torso triangle per nonzero radius, one cap triangle per nonzero radius
      // (two for a tube's ring), plus two triangles per wedge side of a closed partial sweep.
      const n = shape.segments ?? 24,
        ends = shape.topScale > 0 ? 2 : 1
      const wedges = shape.arc !== undefined && shape.arc < 2 * Math.PI - 1e-9 && !shape.open
      // A hollow wall draws its inner face; an open solid draws its back face instead, since
      // materials are front-sided.
      const walls = shape.inner !== undefined || shape.open ? 2 : 1
      const caps = shape.open ? 0 : (shape.inner === undefined ? 1 : 2) * n * ends
      return walls * n * ends + caps + (wedges ? 4 : 0)
    }
    case 'ellipsoid':
      return 720 // SphereGeometry(…, 24, 16) without the degenerate pole triangles
    case 'extrude':
      return extrusionTriangles(sectionRings(shape.section!), shape.bevel ? 2 : 0)
    case 'revolve': {
      // LatheGeometry: two per segment per profile edge; an open surface also draws its back.
      const n = shape.segments ?? 24,
        profile = shape.profile!
      return 2 * n * (profile.length - 1) * (revolveIsClosed(shape) ? 1 : 2)
    }
  }
}
/**
 * Triangles a shape charges against the recipe budget: v1 keeps its original, conservative
 * charges so its acceptance never changes; v2 charges what the renderer builds.
 */
export function triangleCharge(
  recipe: Pick<Recipe, 'version'>,
  shape: Parameters<typeof shapeTriangles>[0],
  built = shapeTriangles(shape),
): number {
  return recipe.version === 1
    ? LEGACY_TRIANGLE_CHARGE[shape.primitive as keyof typeof LEGACY_TRIANGLE_CHARGE]
    : built
}
function resolveSection(
  section: RecipeSection,
  value: (e: Expr) => number,
): ResolvedSectionProfile {
  const length = (e: Expr, what: string) => {
    const v = value(e)
    if (!(v >= 0.001 && v <= RECIPE_LIMITS.dimension)) throw new Error(`Invalid section ${what}`)
    return v
  }
  switch (section.kind) {
    case 'rectangle': {
      const width = length(section.width, 'width'),
        depth = length(section.depth, 'depth')
      const corner = section.corner === undefined ? 0 : value(section.corner)
      if (!(corner >= 0 && corner <= Math.min(width, depth) / 2))
        throw new Error('A section corner must be within 0..half its smaller side')
      return corner
        ? { kind: 'rectangle', width, depth, corner }
        : { kind: 'rectangle', width, depth }
    }
    case 'round': {
      const radius = length(section.radius, 'radius')
      const wall = section.wall === undefined ? undefined : value(section.wall)
      if (wall !== undefined && !(wall > 0 && wall < radius))
        throw new Error('A round section wall must be within (0, radius)')
      return wall === undefined ? { kind: 'round', radius } : { kind: 'round', radius, wall }
    }
    case 'oval':
      return {
        kind: 'oval',
        width: length(section.width, 'width'),
        depth: length(section.depth, 'depth'),
      }
    case 'section':
      return {
        kind: 'section',
        family: section.family,
        width: length(section.width, 'width'),
        depth: length(section.depth, 'depth'),
        web: length(section.web, 'web'),
        flange: length(section.flange, 'flange'),
      }
    case 'polygon': {
      const point = ([x, y]: [Expr, Expr]) => {
        const p = [value(x), value(y)] as const
        if (p.some((v) => Math.abs(v) > RECIPE_LIMITS.dimension))
          throw new Error('Invalid section point')
        return p
      }
      return {
        kind: 'polygon',
        outer: section.outer.map(point),
        ...(section.holes && { holes: section.holes.map((hole) => hole.map(point)) }),
      }
    }
  }
}
export function evaluateRecipe(recipe: Recipe, values: Record<string, number> = {}): Evaluation {
  const issue = versionIssue(recipe)
  if (issue) throw new Error(issue)
  const slotColors = new Map<string, string>()
  for (const part of recipe.parts) {
    const light = part.light
    if (!light) continue
    if (
      !/^#[0-9a-fA-F]{6}$/.test(light.color) ||
      (light.intensity !== undefined &&
        (!Number.isFinite(light.intensity) || light.intensity <= 0 || light.intensity > 10)) ||
      (light.distance !== undefined &&
        (!Number.isFinite(light.distance) || light.distance < 0.1 || light.distance > 10))
    )
      throw new Error(`Invalid light for ${part.id}`)
    if (!light.emissiveSlot) continue
    if (!recipe.slots.some((slot) => slot.id === light.emissiveSlot))
      throw new Error(`Unknown emissive slot ${light.emissiveSlot}`)
    const previous = slotColors.get(light.emissiveSlot)
    // v2 checks the lights it actually builds (below), so exclusive variants may differ.
    if (recipe.version === 1 && previous && previous !== light.color.toLowerCase())
      throw new Error(`Conflicting light colors on ${light.emissiveSlot}`)
    slotColors.set(light.emissiveSlot, light.color.toLowerCase())
  }
  if (movingParts(recipe) > RECIPE_LIMITS.motionParts)
    throw new Error(`Recipe exceeds ${RECIPE_LIMITS.motionParts} moving parts`)
  for (const surface of recipe.surfaces ?? [])
    if (surface.part && partMoves(recipe, surface.part))
      throw new Error(`Named surface ${surface.id} cannot belong to moving part ${surface.part}`)
  const parameters: Record<string, number> = Object.create(null)
  for (const key of Object.keys(values))
    if (!recipe.parameters.some((p) => p.id === key)) throw new Error(`Unknown parameter ${key}`)
  for (const p of recipe.parameters) {
    const v = (Object.hasOwn(values, p.id) ? values[p.id] : undefined) ?? p.default
    if (
      !Number.isFinite(v) ||
      v < p.min ||
      v > p.max ||
      ((p.unit === 'count' || p.unit === 'bool' || p.unit === 'choice') && !Number.isInteger(v))
    )
      throw new Error(`${p.label} must be between ${p.min} and ${p.max}`)
    parameters[p.id] = v
  }
  let work = 0
  // Parameters are bound for just this evaluation. A successfully evaluated term
  // that never read the repeat index is constant for the remaining members.
  // Track reads dynamically so unchosen select arms stay completely lazy.
  let indexReads = 0
  type Term = Exclude<Expr, number | string>
  let constants: Map<Term, { depth: number; cost: number; value: number }> | undefined
  const expr = (e: Expr, index = 0, depth = 0): number => {
    if (++work > RECIPE_LIMITS.expressions || depth > 16)
      throw new Error('Expression budget exceeded')
    if (typeof e === 'number') {
      if (!Number.isFinite(e) || Math.abs(e) > 10000) throw new Error('Invalid expression result')
      return e
    }
    if (typeof e === 'string') {
      if (e === 'index') {
        indexReads++
        if (!Number.isFinite(index) || Math.abs(index) > 10000)
          throw new Error('Invalid expression result')
        return index
      }
      if (!Object.hasOwn(parameters, e)) throw new Error(`Unknown expression reference ${e}`)
      const paramValue = parameters[e]!
      if (!Number.isFinite(paramValue) || Math.abs(paramValue) > 10000)
        throw new Error('Invalid expression result')
      return paramValue
    }
    if (!constants) return operator(e, index, depth)
    const cached = constants.get(e)
    if (cached?.depth === depth) {
      // The root was already charged. Preserve the full cost of its expansion.
      work += cached.cost
      if (work > RECIPE_LIMITS.expressions) throw new Error('Expression budget exceeded')
      return cached.value
    }
    const before = work,
      reads = indexReads
    const value = operator(e, index, depth)
    if (reads === indexReads) constants.set(e, { depth, cost: work - before, value })
    return value
  }
  const operator = (e: Term, index: number, depth: number): number => {
    if (e.op === 'select') {
      const i = expr(e.args[0]!, index, depth + 1)
      if (!Number.isInteger(i) || i < 0 || i >= e.args.length - 1)
        throw new Error(`select index ${i} is outside 0..${e.args.length - 2}`)
      return expr(e.args[i + 1]!, index, depth + 1)
    }
    const a = e.args.map((x) => expr(x, index, depth + 1))
    let result: number
    switch (e.op) {
      case 'add':
        result = a.reduce((x, y) => x + y)
        break
      case 'sub':
        result = a.reduce((x, y) => x - y)
        break
      case 'mul':
        result = a.reduce((x, y) => x * y)
        break
      case 'div':
        result = a.reduce((x, y) => x / y)
        break
      case 'floor':
        result = Math.floor(a[0]!)
        break
      case 'ceil':
        result = Math.ceil(a[0]!)
        break
      case 'round':
        result = Math.round(a[0]!)
        break
      case 'abs':
        result = Math.abs(a[0]!)
        break
      case 'sin':
        result = Math.sin(a[0]!)
        break
      case 'cos':
        result = Math.cos(a[0]!)
        break
      case 'mod': {
        const divisor = a[1]!
        if (divisor <= 0) throw new Error('Modulo divisor must be positive')
        const remainder = a[0]! % divisor
        result = remainder < 0 ? remainder + divisor : remainder === 0 ? 0 : remainder
        break
      }
      case 'min':
        result = Math.min(...a)
        break
      case 'max':
        result = Math.max(...a)
        break
      default:
        throw new Error('Unsupported operation')
    }
    if (!Number.isFinite(result) || Math.abs(result) > 10000)
      throw new Error('Invalid expression result')
    return result
  }
  for (const c of recipe.constraints) {
    const a = expr(c.left),
      b = expr(c.right)
    if (c.relation === 'lte' ? a > b + 1e-8 : a < b - 1e-8) throw new Error(c.message)
  }
  // The datum that rests on the host: design y = 0, or a v2 floor design's declared base.
  // v2 ceiling designs hang from their top reference; their host bounds them against the floor.
  const base = recipe.version === 2 && recipe.base !== undefined ? expr(recipe.base) : 0
  const hangsFromCeiling = recipe.version === 2 && recipe.mounting?.attachTo === 'ceiling'
  const shapes: EvaluatedShape[] = [],
    motions: EvaluatedMotion[] = [],
    lights: EvaluatedLight[] = [],
    surfaces: Surface[] = []
  const motionGroupByInstance: Record<string, string> = Object.create(null)
  const motionSignatures = new Map<string, string>()
  const min: Vec3 = [Infinity, Infinity, Infinity],
    max: Vec3 = [-Infinity, -Infinity, -Infinity]
  let legacyMaxY = -Infinity
  let triangles = 0,
    charged = 0
  const shapeLimit = recipe.version === 2 ? RECIPE_V2_LIMITS.shapes : RECIPE_LIMITS.shapes
  // Counts are settled before anything is expanded, so a huge count costs one expression.
  const counts = new Map<string, number>()
  for (const part of recipe.parts) {
    const count = expr(part.count)
    if (!Number.isInteger(count) || count < 0 || count > 64)
      throw new Error(`Invalid repeat count for ${part.label}`)
    counts.set(part.id, count)
  }
  const placements =
    recipe.version === 2 && usesPartTree(recipe) ? placeParts(recipe, expr, counts) : null
  const jointGroups = new Set<string>()
  // Part repeats that built geometry; only these carry the part's named surfaces.
  const builtRepeats = new Set<string>()
  for (const part of recipe.parts) {
    const count = counts.get(part.id)!
    constants = count > 1 ? new Map() : undefined
    for (let i = 0; i < count; i++) {
      if (part.when !== undefined && expr(part.when, i) === 0) continue
      const placement = placements?.get(`${part.id}:${i}`)
      if (placements && !placement) continue
      // A joint is kept even where `when` skips all its part's shapes, since its children
      // still ride it; joints that end up carrying nothing are dropped after the loop.
      if (placement?.motion) {
        if (motions.length >= RECIPE_LIMITS.motionGroups)
          throw new Error(`Recipe exceeds ${RECIPE_LIMITS.motionGroups} evaluated motion groups`)
        motions.push(placement.motion)
        jointGroups.add(placement.motion.id)
        motionGroupByInstance[`${part.id}:${i}`] = placement.motion.id
      }
      const kept = part.shapes.filter((s) => s.when === undefined || expr(s.when, i) !== 0)
      if (!kept.length) continue
      builtRepeats.add(`${part.id}:${i}`)
      // A part-tree pose re-expresses the part's frame in design space.
      const pose = placement?.pose ?? IDENTITY_POSE
      const place = (position: Vec3, rotation: Vec3) => {
        if (pose === IDENTITY_POSE) return { position, rotation }
        const placed = composePoses(pose, eulerPose(position, rotation))
        return { position: placed.t, rotation: matrixEuler(placed.r) }
      }
      const vec = (v: Expr[]): Vec3 => v.map((x) => expr(x, i)) as Vec3
      const instanceMin: Vec3 = [Infinity, Infinity, Infinity]
      const instanceMax: Vec3 = [-Infinity, -Infinity, -Infinity]
      let motionGroup: string | undefined = placement?.group
      if (part.motion) {
        const motion = part.motion
        const pivot: Vec3 = motion.kind === 'slide' ? [0, 0, 0] : vec(motion.pivot)
        const amount = expr(
          motion.kind === 'hinge'
            ? motion.angle
            : motion.kind === 'slide'
              ? motion.distance
              : motion.radiansPerSecond,
          i,
        )
        const limit = motion.kind === 'hinge' ? Math.PI : motion.kind === 'slide' ? 5 : 20
        if (Math.abs(amount) <= 0 || Math.abs(amount) > limit)
          throw new Error(
            `Invalid ${motion.kind} amount for ${part.id}: expected 0 < absolute value <= ${limit}`,
          )
        const rounded = (n: number) => Math.round(n * 1e6) / 1e6
        const delay = motion.kind === 'spin' ? 0 : expr(motion.delay ?? 0, i)
        const duration = motion.kind === 'spin' ? 0 : expr(motion.duration ?? 0.45, i)
        const easing = motion.kind === 'spin' ? 'linear' : (motion.easing ?? 'smooth')
        if (
          !Number.isFinite(delay) ||
          !Number.isFinite(duration) ||
          delay < 0 ||
          delay > 1 ||
          !['linear', 'smooth', 'soft'].includes(easing) ||
          (motion.kind !== 'spin' && (duration < 0.1 || duration > 2))
        )
          throw new Error(`Invalid timing for ${part.id}`)
        const signature = JSON.stringify([
          part.id,
          motion.kind,
          motion.axis,
          ...pivot.map(rounded),
          rounded(amount),
          delay,
          duration,
          easing,
        ])
        // A part gated by `when` names groups by repeat index, so skipped repeats never
        // renumber the survivors.
        const gated =
          part.when !== undefined || part.shapes.some((shape) => shape.when !== undefined)
        motionGroup = gated ? undefined : motionSignatures.get(signature)
        if (!motionGroup) {
          if (motions.length >= RECIPE_LIMITS.motionGroups)
            throw new Error(`Recipe exceeds ${RECIPE_LIMITS.motionGroups} evaluated motion groups`)
          const ordinal = gated ? i : motions.filter((m) => m.partId === part.id).length
          motionGroup = ordinal ? `${part.id}~${ordinal}` : part.id
          motionSignatures.set(signature, motionGroup)
          motions.push({
            id: motionGroup,
            partId: part.id,
            kind: motion.kind,
            axis: motion.axis,
            pivot,
            amount,
            delay,
            duration,
            easing,
          })
        }
        motionGroupByInstance[`${part.id}:${i}`] = motionGroup
      }
      for (const s of kept) {
        if (shapes.length >= shapeLimit) throw new Error('Expanded shape budget exceeded')
        let position = vec(s.position)
        let rotation = vec(s.rotation ?? [0, 0, 0])
        let size: Vec3
        let extrusion: Pick<EvaluatedShape, 'section' | 'bevel' | 'profile'> = {}
        if (s.primitive === 'revolve') {
          // Points that coincide with the previous one (a feature collapsed to zero) are dropped.
          const points: [number, number][] = []
          for (const [re, ye] of s.profile) {
            const [r, y] = [expr(re, i), expr(ye, i)]
            if (
              !(
                r >= 0 &&
                r <= RECIPE_LIMITS.dimension / 2 &&
                Math.abs(y) <= RECIPE_LIMITS.dimension
              )
            )
              throw new Error(`Invalid revolve profile for ${part.id}/${s.id}`)
            const last = points.at(-1)
            if (!last || Math.hypot(r - last[0], y - last[1]) > 1e-6) points.push([r, y])
          }
          if (points.length < 2) throw new Error(`Invalid revolve profile for ${part.id}/${s.id}`)
          const radius = Math.max(...points.map(([r]) => r))
          const low = Math.min(...points.map(([, y]) => y)),
            high = Math.max(...points.map(([, y]) => y))
          size = [2 * radius, high - low, 2 * radius]
          const middle = (low + high) / 2
          position = position.map((v, k) => v + rotateVector([0, middle, 0], rotation)[k]!) as Vec3
          extrusion = { profile: points.map(([r, y]) => [r, y - middle]) }
          if (!(size[0] >= 0.001))
            throw new Error(`Revolve profile for ${part.id}/${s.id} needs a radius`)
        } else if (s.primitive === 'extrude') {
          const resolved = resolveSection(s.section, (e) => expr(e, i))
          const rings = sectionRings(resolved)
          const b = boundsOf(rings.outer.map(([x, y]) => [x, y, 0] as Vec3))
          const center = b.min.map((v, k) => (v + b.max[k]!) / 2) as Vec3
          const length = expr(s.length, i)
          const bevel = s.bevel === undefined ? 0 : expr(s.bevel, i)
          // The bevel insets every contour, so it must stay under the section's thinnest wall.
          if (
            !(
              bevel >= 0 &&
              bevel <= Math.min(length / 4, 0.05) &&
              (bevel === 0 || bevel <= sectionThickness(rings) / 2.5 + 1e-9)
            )
          )
            throw new Error(
              `bevel for ${part.id}/${s.id} must be within 0..min(length / 4, 5 cm, thinnest wall / 2.5)`,
            )
          size = [b.dimensions[0], b.dimensions[1], length]
          // Evaluated shapes are centred in their box, so bounds and handles read them as boxes.
          position = position.map((v, k) => v + rotateVector(center, rotation)[k]!) as Vec3
          extrusion = {
            section:
              resolved.kind === 'polygon'
                ? {
                    kind: 'polygon',
                    outer: resolved.outer.map(([x, y]) => [x - center[0], y - center[1]] as const),
                    ...(resolved.holes && {
                      holes: resolved.holes.map((hole) =>
                        hole.map(([x, y]) => [x - center[0], y - center[1]] as const),
                      ),
                    }),
                  }
                : resolved,
            ...(bevel > 0 && { bevel }),
          }
        } else size = vec(s.size)
        const f = solidFields(s)
        if (size.some((x) => x < 0.001 || x > RECIPE_LIMITS.dimension))
          throw new Error(`Invalid dimensions for ${part.id}/${s.id}`)
        const radius = s.primitive === 'roundedBox' ? expr(f.radius ?? 0.02, i) : 0
        if (radius < 0 || radius > Math.min(...size) / 2)
          throw new Error(`Invalid rounding for ${s.id}`)
        if (f.topScale !== undefined && s.primitive !== 'cylinder')
          throw new Error(`topScale is only allowed on cylinders (${part.id}/${s.id})`)
        const topScale = f.topScale === undefined ? 1 : expr(f.topScale, i)
        if (topScale < 0 || topScale > 1)
          throw new Error(`topScale for ${part.id}/${s.id} must be within [0, 1]`)
        if (s.support && (s.primitive === 'ellipsoid' || topScale < 1))
          throw new Error(
            `Support surface ${part.id}/${s.id} cannot be ellipsoid or tapered cylinder`,
          )
        if (s.support && motionGroup)
          throw new Error(`Moving part ${part.id} cannot contain support shapes`)
        const inner = f.inner === undefined ? undefined : expr(f.inner, i)
        if (inner !== undefined && !(inner > 0 && inner < 1))
          throw new Error(`inner for ${part.id}/${s.id} must be within (0, 1)`)
        const arc = f.arc === undefined ? undefined : expr(f.arc, i)
        if (arc !== undefined && !(arc > 0 && arc <= 2 * Math.PI + 1e-9))
          throw new Error(`arc for ${part.id}/${s.id} must be within (0, 2π]`)
        ;({ position, rotation } = place(position, rotation))
        const shapeId = `${part.id}:${i}:${s.id}`
        shapes.push({
          id: shapeId,
          partId: part.id,
          primitive: s.primitive,
          slot: s.slot,
          size,
          position,
          rotation,
          radius,
          topScale,
          ...(f.segments === undefined ? {} : { segments: f.segments }),
          ...(f.open ? { open: true } : {}),
          ...(inner === undefined ? {} : { inner }),
          ...(arc === undefined ? {} : { arc }),
          ...extrusion,
          motionGroup,
        })
        const built = shapeTriangles(shapes.at(-1)!)
        triangles += built
        charged += triangleCharge(recipe, shapes.at(-1)!, built)
        if (charged > RECIPE_LIMITS.triangles) throw new Error('Triangle budget exceeded')
        const bounds = shapeBounds({ primitive: s.primitive, size, position, rotation, radius })
        const legacyBoundsMaxY =
          s.primitive === 'roundedBox' && radius > 0 && rotation.some((v) => v !== 0)
            ? boundsOf(shapeCorners(size, position, rotation)).max[1]
            : bounds.max[1]
        legacyMaxY = Math.max(legacyMaxY, legacyBoundsMaxY)
        for (let k = 0; k < 3; k++) {
          min[k] = Math.min(min[k]!, bounds.min[k]!)
          max[k] = Math.max(max[k]!, bounds.max[k]!)
          instanceMin[k] = Math.min(instanceMin[k]!, bounds.min[k]!)
          instanceMax[k] = Math.max(instanceMax[k]!, bounds.max[k]!)
        }
        if (s.support) {
          if (surfaces.length >= 256) throw new Error('Surface budget exceeded')
          if (rotation.some((v) => v !== 0))
            throw new Error('Support surfaces must be horizontal and unrotated in v1')
          surfaces.push({
            id: `${shapeId}:top`,
            label: part.label,
            rotation: [0, 0, 0],
            normal: [0, 1, 0],
            position: [position[0], position[1] + size[1] / 2, position[2]],
            size: [size[0], size[2]],
          })
        }
      }
      // A repeat whose shapes `when` all skipped builds no light either.
      if (part.light && instanceMin[0] !== Infinity) {
        if (lights.length >= RECIPE_LIMITS.lights)
          throw new Error('Evaluated light budget exceeded')
        const position =
          pose === IDENTITY_POSE
            ? vec(part.light.position)
            : posePoint(pose, vec(part.light.position))
        if (position.some((value) => !Number.isFinite(value)))
          throw new Error(`Invalid light position for ${part.id}`)
        if (
          position.some(
            (value, axis) => value < instanceMin[axis]! - 0.02 || value > instanceMax[axis]! + 0.02,
          )
        )
          throw new Error(`Light for ${part.id}:${i} is outside its resting bounds`)
        lights.push({
          id: `${part.id}:${i}`,
          partId: part.id,
          index: i,
          motionGroup,
          position,
          color: part.light.color,
          intensity: part.light.intensity ?? 2,
          distance: part.light.distance ?? 5,
          emissiveSlot: part.light.emissiveSlot,
        })
      }
    }
  }
  constants = undefined
  if (jointGroups.size) {
    const carrying = new Set<string>()
    for (let group of shapes.map((shape) => shape.motionGroup))
      while (group && !carrying.has(group)) {
        carrying.add(group)
        group = motions.find((motion) => motion.id === group)?.parent
      }
    for (let k = motions.length - 1; k >= 0; k--) {
      const id = motions[k]!.id
      if (carrying.has(id)) continue
      motions.splice(k, 1)
      jointGroups.delete(id)
      for (const [instance, group] of Object.entries(motionGroupByInstance))
        if (group === id) delete motionGroupByInstance[instance]
    }
  }
  for (const surface of recipe.surfaces ?? []) {
    const part = recipe.parts.find((p) => p.id === surface.part)
    const count = part ? counts.get(part.id)! : 1
    for (let i = 0; i < count; i++) {
      if (part && !builtRepeats.has(`${part.id}:${i}`)) continue
      if (surfaces.length >= 256) throw new Error('Surface budget exceeded')
      const rotation = (surface.rotation ?? [0, 0, 0]).map((e) => expr(e, i)) as Vec3
      const size = surface.size.map((e) => expr(e, i)) as [number, number]
      const position = surface.position.map((e) => expr(e, i)) as Vec3
      // Bounded where consumers read it: design space with the resting datum at y = 0.
      if (
        size.some((v) => v < 0.001 || v > 30) ||
        position.some((v, k) => Math.abs(k === 1 ? v - base : v) > 30)
      )
        throw new Error('Invalid surface region')
      surfaces.push({
        id: part ? `${surface.id}:${i}` : surface.id,
        label: part ? `${surface.label} ${i + 1}` : surface.label,
        position,
        rotation,
        normal: rotateVector([0, 1, 0], rotation),
        size,
      })
    }
  }
  const cuts: EvaluatedCut[] = []
  // Recessed designs: per-cut predicates testing whether design-space [x, z] lies inside each cut.
  let insideCuts: ((x: number, z: number) => boolean)[] | null = null
  if (recipe.mounting) {
    const reference = surfaces.find((s) => s.id === recipe.mounting!.reference)
    if (!reference || reference.id.includes(':')) throw new Error('Missing mounting reference')
    if (recipe.mounting.attachTo === 'ceiling') {
      if (Math.abs(reference.normal[1] - 1) > 1e-6)
        throw new Error('Ceiling mounting reference must face local +Y')
      const recessed = recipe.version === 2 && recipe.cuts !== undefined
      if (
        recessed
          ? reference.position[1] > legacyMaxY + 1e-6
          : Math.abs(reference.position[1] - max[1]) > 1e-6 &&
            !(reference.position[1] >= max[1] - 1e-6 && reference.position[1] <= legacyMaxY + 1e-6)
      )
        throw new Error('Ceiling mounting reference must lie at the top of the design')
      if (recessed) {
        const u = rotateVector([1, 0, 0], reference.rotation),
          v = rotateVector([0, 0, 1], reference.rotation)
        const inside: ((x: number, z: number) => boolean)[] = []
        for (const c of recipe.cuts!) {
          const [cu, cv] = (c.center ?? [0, 0]).map((e) => expr(e)) as [number, number]
          const cx = reference.position[0] + u[0] * cu + v[0] * cv,
            cz = reference.position[2] + u[2] * cu + v[2] * cv
          const half: [number, number] =
            c.shape === 'rect'
              ? (c.size.map((e) => expr(e) / 2) as [number, number])
              : (() => {
                  const r = expr(c.diameter) / 2
                  return [r, r]
                })()
          if (half.some((h) => !(h >= 0.005 && h <= 15))) throw new Error('Invalid cut size')
          const local: [number, number][] =
            c.shape === 'rect'
              ? [
                  [-half[0], -half[1]],
                  [half[0], -half[1]],
                  [half[0], half[1]],
                  [-half[0], half[1]],
                ]
              : Array.from({ length: 32 }, (_, k) => [
                  half[0] * Math.cos((k * Math.PI) / 16),
                  half[0] * Math.sin((k * Math.PI) / 16),
                ])
          cuts.push({
            host: 'ceiling',
            ring: local.map(([a, b]) => [cx + u[0] * a + v[0] * b, cz + u[2] * a + v[2] * b]),
          })
          inside.push((x, z) => {
            const a = (x - cx) * u[0] + (z - cz) * u[2],
              b = (x - cx) * v[0] + (z - cz) * v[2]
            return c.shape === 'rect'
              ? Math.abs(a) <= half[0] + 1e-6 && Math.abs(b) <= half[1] + 1e-6
              : Math.hypot(a, b) <= half[0] + 1e-6
          })
        }
        for (const shape of shapes) {
          if (shapeBounds(shape).max[1] <= reference.position[1] + 1e-6) continue
          const footprint = shapeFootprint(shape)
          if (!inside.some((test) => footprint.every(([x, , z]) => test(x, z))))
            throw new Error(`${shape.partId} rises above the ceiling reference outside its cut`)
        }
        insideCuts = inside
      }
    } else if (Math.abs(reference.normal[2] + 1) > 1e-6)
      throw new Error('Wall-side mounting reference must face local -Z')
  }
  const reference = recipe.mounting && surfaces.find((s) => s.id === recipe.mounting!.reference)
  const reach =
    recipe.mounting?.attachTo === 'ceiling' || shapes.some((shape) => Boolean(shape.motionGroup))
      ? { min: [...min] as Vec3, max: [...max] as Vec3 }
      : undefined
  const renderedShapePoints = (shape: EvaluatedShape): Vec3[] =>
    shape.primitive === 'revolve' && !shape.profile?.length
      ? shapeCorners(shape.size, shape.position, shape.rotation)
      : shapeFootprint(shape)
  for (const { motion, bounds } of jointReach(motions, shapes, shapeBounds, {
    shapePoints: renderedShapePoints,
    smoothRoundCaps: false,
  })) {
    if (reach)
      for (let k = 0; k < 3; k++) {
        reach.min[k] = Math.min(reach.min[k]!, bounds.min[k]!)
        reach.max[k] = Math.max(reach.max[k]!, bounds.max[k]!)
      }
    // Flat motions join this sweep only to widen the conservative collision reach. Their
    // swept box can dip below the floor, cross a wall reference, or poke square corners past
    // a round ceiling cut at points the part never occupies, so hard rejection for flat
    // motions stays on the oriented-corner and footprint samples below.
    if (jointGroups.has(motion.id)) {
      if (!recipe.mounting && bounds.min[1] < base - 0.001)
        throw new Error(`Motion envelope for ${motion.partId} extends below the floor`)
      if (
        recipe.mounting?.attachTo === 'wall-side' &&
        reference &&
        bounds.min[2] < reference.position[2] - 0.001
      )
        throw new Error(`Motion envelope for ${motion.partId} crosses behind the wall reference`)
      if (
        recipe.mounting?.attachTo === 'ceiling' &&
        reference &&
        bounds.max[1] > reference.position[1] + 0.001 &&
        !insideCuts?.some((test) =>
          boxCorners(bounds.min, bounds.max).every(([x, , z]) => test(x, z)),
        )
      )
        throw new Error(`Motion envelope for ${motion.partId} rises above the ceiling reference`)
    }
  }
  for (const motion of motions) {
    if (jointGroups.has(motion.id)) continue
    const axis: Vec3 = [0, 1, 2].map((k) => (['x', 'y', 'z'][k] === motion.axis ? 1 : 0)) as Vec3
    const endAngle = motion.kind === 'spin' ? 2 * Math.PI : motion.amount
    const loAngle = Math.min(0, endAngle)
    const hiAngle = Math.max(0, endAngle)
    const steps = motion.kind === 'slide' ? (insideCuts ? 32 : 1) : 32
    const fractions = Array.from({ length: steps + 1 }, (_, step) => step / steps)
    for (const shape of shapes) {
      if (shape.motionGroup !== motion.id) continue
      const ellipsoidSemiAxes: [Vec3, Vec3, Vec3] | null =
        shape.primitive === 'ellipsoid'
          ? [
              rotateVector([shape.size[0] / 2, 0, 0], shape.rotation),
              rotateVector([0, shape.size[1] / 2, 0], shape.rotation),
              rotateVector([0, 0, shape.size[2] / 2], shape.rotation),
            ]
          : null
      // Inside a cut or on a roundedBox, sample the rendered footprint so round parts keep their real bevel/rim.
      const points =
        insideCuts || (shape.primitive === 'roundedBox' && shape.radius > 0)
          ? shapeFootprint(shape)
          : shapeCorners(shape.size, shape.position, shape.rotation)
      const sliceHull = insideCuts ? shapeCutSliceHull(shape) : null
      const checkPoints = sliceHull ? sliceHull.points : points
      let ellipsoidPoints: Vec3[] | null = sliceHull && ellipsoidSemiAxes ? sliceHull.points : null
      const getEllipsoidPoints = (): Vec3[] => {
        if (!ellipsoidPoints) ellipsoidPoints = ellipsoidMesh(shape).points
        return ellipsoidPoints
      }
      let sweptAboveCeiling = false
      let sweptFitsSingleCut = false
      if (motion.kind !== 'slide' || insideCuts) {
        const swept = ellipsoidSemiAxes
          ? sweptEllipsoidBounds(
              shape.position,
              ellipsoidSemiAxes,
              motion.kind,
              motion.pivot,
              axis,
              motion.kind === 'slide' ? Math.min(0, motion.amount) : loAngle,
              motion.kind === 'slide' ? Math.max(0, motion.amount) : hiAngle,
            )
          : motion.kind === 'slide'
            ? boundsOf(
                [0, motion.amount].flatMap((d) =>
                  checkPoints.map(
                    (p) => [p[0] + axis[0] * d, p[1] + axis[1] * d, p[2] + axis[2] * d] as Vec3,
                  ),
                ),
              )
            : sweptPointsBounds(checkPoints, motion.pivot, axis, loAngle, hiAngle)
        if (!recipe.mounting && swept.min[1] < base - 0.001)
          throw new Error(`Motion envelope for ${shape.partId} extends below the floor`)
        if (
          recipe.mounting?.attachTo === 'wall-side' &&
          reference &&
          swept.min[2] < reference.position[2] - 0.001
        )
          throw new Error(`Motion envelope for ${shape.partId} crosses behind the wall reference`)
        if (
          recipe.mounting?.attachTo === 'ceiling' &&
          reference &&
          swept.max[1] > reference.position[1] + 0.001
        ) {
          const ceilingSwept = ellipsoidSemiAxes
            ? motion.kind === 'slide'
              ? boundsOf(
                  [0, motion.amount].flatMap((d) =>
                    getEllipsoidPoints().map(
                      (p) => [p[0] + axis[0] * d, p[1] + axis[1] * d, p[2] + axis[2] * d] as Vec3,
                    ),
                  ),
                )
              : sweptPointsBounds(getEllipsoidPoints(), motion.pivot, axis, loAngle, hiAngle)
            : swept
          if (ceilingSwept.max[1] > reference.position[1] + 0.001) {
            if (!insideCuts) {
              throw new Error(
                `Motion envelope for ${shape.partId} rises above the ceiling reference`,
              )
            }
            sweptAboveCeiling = true
            sweptFitsSingleCut = insideCuts.some((test) =>
              boxCorners(ceilingSwept.min, ceilingSwept.max).every(([x, , z]) => test(x, z)),
            )
          }
        }
      }
      const evalPoseAboveCuts = ({ r, t }: Pose): number[] | null => {
        const posedCheck: Vec3[] = []
        let poseRisesAbove = false
        if (ellipsoidSemiAxes) {
          const [px, py, pz] = shape.position
          const cx = r[0]! * px + r[1]! * py + r[2]! * pz + t[0]
          const cy = r[3]! * px + r[4]! * py + r[5]! * pz + t[1]
          const cz = r[6]! * px + r[7]! * py + r[8]! * pz + t[2]
          const [a0, a1, a2] = ellipsoidSemiAxes
          const w0: Vec3 = [
            r[0]! * a0[0] + r[1]! * a0[1] + r[2]! * a0[2],
            r[3]! * a0[0] + r[4]! * a0[1] + r[5]! * a0[2],
            r[6]! * a0[0] + r[7]! * a0[1] + r[8]! * a0[2],
          ]
          const w1: Vec3 = [
            r[0]! * a1[0] + r[1]! * a1[1] + r[2]! * a1[2],
            r[3]! * a1[0] + r[4]! * a1[1] + r[5]! * a1[2],
            r[6]! * a1[0] + r[7]! * a1[1] + r[8]! * a1[2],
          ]
          const w2: Vec3 = [
            r[0]! * a2[0] + r[1]! * a2[1] + r[2]! * a2[2],
            r[3]! * a2[0] + r[4]! * a2[1] + r[5]! * a2[2],
            r[6]! * a2[0] + r[7]! * a2[1] + r[8]! * a2[2],
          ]
          const extY = Math.hypot(w0[1], w1[1], w2[1])
          const extZ = Math.hypot(w0[2], w1[2], w2[2])
          if (!recipe.mounting && cy - extY < base - 0.001)
            throw new Error(`Motion envelope for ${shape.partId} extends below the floor`)
          if (
            recipe.mounting?.attachTo === 'wall-side' &&
            reference &&
            cz - extZ < reference.position[2] - 0.001
          )
            throw new Error(`Motion envelope for ${shape.partId} crosses behind the wall reference`)
          if (
            recipe.mounting?.attachTo === 'ceiling' &&
            reference &&
            cy + extY > reference.position[1] + 0.001
          ) {
            if (sliceHull) {
              for (const [x, y, z] of checkPoints) {
                const pt: Vec3 = [
                  r[0]! * x + r[1]! * y + r[2]! * z + t[0],
                  r[3]! * x + r[4]! * y + r[5]! * z + t[1],
                  r[6]! * x + r[7]! * y + r[8]! * z + t[2],
                ]
                if (pt[1] > reference.position[1] + 0.001) poseRisesAbove = true
                posedCheck.push(pt)
              }
            } else {
              for (const [x, y, z] of getEllipsoidPoints()) {
                if (r[3]! * x + r[4]! * y + r[5]! * z + t[1] > reference.position[1] + 0.001) {
                  poseRisesAbove = true
                  break
                }
              }
            }
          }
        } else {
          for (const [x, y, z] of checkPoints) {
            const point: Vec3 = [
              r[0]! * x + r[1]! * y + r[2]! * z + t[0],
              r[3]! * x + r[4]! * y + r[5]! * z + t[1],
              r[6]! * x + r[7]! * y + r[8]! * z + t[2],
            ]
            if (!recipe.mounting && point[1] < base - 0.001)
              throw new Error(`Motion envelope for ${shape.partId} extends below the floor`)
            if (
              recipe.mounting?.attachTo === 'wall-side' &&
              reference &&
              point[2] < reference.position[2] - 0.001
            )
              throw new Error(
                `Motion envelope for ${shape.partId} crosses behind the wall reference`,
              )
            if (
              recipe.mounting?.attachTo === 'ceiling' &&
              reference &&
              point[1] > reference.position[1] + 0.001
            ) {
              poseRisesAbove = true
            }
            if (sliceHull) posedCheck.push(point)
          }
        }
        if (!poseRisesAbove) return null
        if (!insideCuts || !sliceHull || !reference) {
          throw new Error(`Motion envelope for ${shape.partId} rises above the ceiling reference`)
        }
        const aboveHull = clipMeshHullAboveY(
          posedCheck,
          sliceHull.edges,
          reference.position[1] + 0.001,
        )
        if (aboveHull.length === 0) return null
        const validCuts: number[] = []
        for (let idx = 0; idx < insideCuts.length; idx++) {
          if (aboveHull.every(([x, , z]) => insideCuts[idx]!(x, z))) {
            validCuts.push(idx)
          }
        }
        if (validCuts.length === 0) {
          throw new Error(`Motion envelope for ${shape.partId} rises above the ceiling reference`)
        }
        return validCuts
      }
      const sharesCut = (a: readonly number[], b: readonly number[]) =>
        a.some((idx) => b.includes(idx))
      const checkFractions = (sampleFractions: readonly number[]): boolean => {
        let sawAbove = false
        let prevU: number | null = null
        let prevCuts: number[] | null = null
        let handoffChecks = 0
        const bisectPlaneBoundary = (
          uAboveInit: number,
          cutsAboveInit: readonly number[],
          uBelowInit: number,
          depth: number,
        ) => {
          if (depth >= 30) return
          let uAbove = uAboveInit
          let cutsAbove = cutsAboveInit
          let uBelow = uBelowInit
          for (let step = 0; step < 12; step++) {
            if (++handoffChecks > 512) {
              throw new Error(
                `Motion envelope for ${shape.partId} rises above the ceiling reference`,
              )
            }
            const uMid = 0.5 * (uAbove + uBelow)
            const cutsMid = evalPoseAboveCuts(motionPose(motion, uMid))
            if (cutsMid === null) {
              uBelow = uMid
            } else {
              if (!sharesCut(cutsAbove, cutsMid)) {
                verifyCutHandoff(uAbove, cutsAbove, uMid, cutsMid, depth + 1)
              }
              uAbove = uMid
              cutsAbove = cutsMid
            }
          }
        }
        const verifyCutHandoff = (
          uA: number,
          cutsA: readonly number[],
          uB: number,
          cutsB: readonly number[],
          depth: number,
        ) => {
          if (++handoffChecks > 512) {
            throw new Error(`Motion envelope for ${shape.partId} rises above the ceiling reference`)
          }
          const uMid = 0.5 * (uA + uB)
          const cutsMid = evalPoseAboveCuts(motionPose(motion, uMid))
          if (cutsMid === null) {
            bisectPlaneBoundary(uA, cutsA, uMid, depth + 1)
            bisectPlaneBoundary(uB, cutsB, uMid, depth + 1)
            return
          }
          if (!sharesCut(cutsA, cutsMid)) {
            if (depth >= 30) {
              throw new Error(
                `Motion envelope for ${shape.partId} rises above the ceiling reference`,
              )
            }
            verifyCutHandoff(uA, cutsA, uMid, cutsMid, depth + 1)
          }
          if (!sharesCut(cutsMid, cutsB)) {
            if (depth >= 30) {
              throw new Error(
                `Motion envelope for ${shape.partId} rises above the ceiling reference`,
              )
            }
            verifyCutHandoff(uMid, cutsMid, uB, cutsB, depth + 1)
          }
        }
        for (const u of sampleFractions) {
          const validCuts = evalPoseAboveCuts(motionPose(motion, u))
          if (validCuts !== null) {
            sawAbove = true
            if (prevU !== null) {
              handoffChecks = 0
              if (prevCuts !== null) {
                if (!sharesCut(prevCuts, validCuts)) {
                  verifyCutHandoff(prevU, prevCuts, u, validCuts, 0)
                }
              } else {
                bisectPlaneBoundary(u, validCuts, prevU, 0)
              }
            }
          } else if (prevU !== null && prevCuts !== null) {
            handoffChecks = 0
            bisectPlaneBoundary(prevU, prevCuts, u, 0)
          }
          prevU = u
          prevCuts = validCuts
        }
        return sawAbove
      }
      const sawAbove = checkFractions(fractions)
      if (sweptAboveCeiling && (!sawAbove || !sweptFitsSingleCut)) {
        const denseSteps = 256
        const denseFractions = Array.from(
          { length: denseSteps + 1 },
          (_, step) => step / denseSteps,
        )
        const span = endAngle
        if (motion.kind !== 'slide' && Math.abs(span) > 1e-12) {
          for (const pt of checkPoints) {
            const d: Vec3 = [
              pt[0] - motion.pivot[0],
              pt[1] - motion.pivot[1],
              pt[2] - motion.pivot[2],
            ]
            const along = d[0] * axis[0] + d[1] * axis[1] + d[2] * axis[2]
            const uY = d[1] - axis[1] * along
            const wY = axis[2] * (d[0] - axis[0] * along) - axis[0] * (d[2] - axis[2] * along)
            if (Math.hypot(uY, wY) <= 1e-12) continue
            const baseAngle = Math.atan2(wY, uY)
            const startTurn = Math.ceil((loAngle - baseAngle) / (2 * Math.PI))
            const endTurn = Math.floor((hiAngle - baseAngle) / (2 * Math.PI))
            for (let turn = startTurn; turn <= endTurn; turn++) {
              const theta = baseAngle + turn * 2 * Math.PI
              if (theta >= loAngle && theta <= hiAngle) {
                denseFractions.push(Math.min(1, Math.max(0, theta / span)))
              }
            }
          }
          denseFractions.sort((a, b) => a - b)
        }
        const sawDenseAbove = checkFractions(denseFractions)
        if (!sawAbove && !sawDenseAbove) {
          throw new Error(`Motion envelope for ${shape.partId} rises above the ceiling reference`)
        }
      }
    }
  }
  if (!shapes.length) throw new Error('The item must contain geometry')
  const emitted = new Map<string, string>()
  for (const light of lights) {
    if (!light.emissiveSlot) continue
    const previous = emitted.get(light.emissiveSlot)
    if (previous && previous !== light.color.toLowerCase())
      throw new Error(`Conflicting light colors on ${light.emissiveSlot}`)
    emitted.set(light.emissiveSlot, light.color.toLowerCase())
  }
  if (base !== 0) {
    // Consumers keep reading design space with the resting datum at y = 0.
    const lower = (point: Vec3): Vec3 => [point[0], point[1] - base, point[2]]
    for (const shape of shapes) shape.position = lower(shape.position)
    for (const light of lights) light.position = lower(light.position)
    for (const surface of surfaces) surface.position = lower(surface.position)
    // A slide's pivot is the origin of its group, not a point of the design.
    for (const motion of motions) if (motion.kind !== 'slide') motion.pivot = lower(motion.pivot)
    min[1] -= base
    max[1] -= base
    if (reach) {
      reach.min[1] -= base
      reach.max[1] -= base
    }
  }
  const dimensions = max.map((x, i) => x - min[i]!) as Vec3
  if (dimensions.some((x) => x > 30) || [...min, ...max].some((x) => Math.abs(x) > 30))
    throw new Error('Item exceeds 30 m bounds')
  if (!hangsFromCeiling && min[1] < -0.001)
    throw new Error(
      recipe.base === undefined
        ? 'Geometry extends below the ground; base must be at y=0'
        : 'Geometry extends below the declared base',
    )
  return {
    shapes,
    motions,
    lights,
    motionGroupByInstance,
    surfaces,
    cuts,
    min,
    max,
    dimensions,
    parameters,
    triangles,
    ...(reach && motions.length > 0 && { reach }),
  }
}

export const EASINGS = {
  linear: (u: number) => u,
  smooth: (u: number) => 3 * u * u - 2 * u * u * u,
  soft: (u: number) => 6 * u ** 5 - 15 * u ** 4 + 10 * u ** 3,
}

export function finitePoseFraction(motion: EvaluatedMotion, time: number): number {
  const u = Math.max(0, Math.min(1, (time - motion.delay) / motion.duration))
  return EASINGS[motion.easing](u)
}

export function motionTimeline(evaluation: Pick<Evaluation, 'motions'>): {
  T: number
  perPart: Record<string, { A: number; B: number }>
} {
  const perPart: Record<string, { A: number; B: number }> = Object.create(null)
  let T = 0
  for (const motion of evaluation.motions) {
    if (motion.kind === 'spin') continue
    const end = motion.delay + motion.duration
    T = Math.max(T, end)
    const part = perPart[motion.partId]
    perPart[motion.partId] = {
      A: Math.min(part?.A ?? Infinity, motion.delay),
      B: Math.max(part?.B ?? 0, end),
    }
  }
  return { T, perPart }
}

export function sweepRecipe(recipe: Recipe) {
  const cases: Record<string, number>[] = [{}]
  for (const p of recipe.parameters) cases.push({ [p.id]: p.min }, { [p.id]: p.max })
  let seed = 731
  for (let i = 0; i < 20; i++) {
    const values: Record<string, number> = {}
    for (const p of recipe.parameters) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const n = p.step > 0 ? Math.floor((p.max - p.min) / p.step) : 0
      values[p.id] = Math.min(p.max, p.min + Math.floor((seed / 4294967296) * (n + 1)) * p.step)
    }
    cases.push(values)
  }
  return cases.map((values, index) => {
    try {
      evaluateRecipe(recipe, values)
      return { index, values, valid: true, error: null }
    } catch (error) {
      return {
        index,
        values,
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })
}
