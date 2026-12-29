import { z } from 'zod'
import { type Recipe, RecipeSchema } from '../../procedural-items/recipe'
import { Assembly } from '../assembly'
import { BaseNode, generateId, nodeType, objectId } from '../base'
import { CommonProperties, NativeShapeSource } from '../construction-properties'
import { CutShape } from '../cut'
import {
  ELEMENT_BASE_KINDS,
  type ElementBaseKinds,
  isNativeConstruction,
  nativeKindFor,
} from '../element-base-kinds'
import { BimClass, FREE_ELEMENT_CLASSES, HeldOrProxyClass } from '../element-classes'
import { GeometryScriptSource } from '../geometry-source'
import { Binding, PlanBinding, ShowOnLevels, SurfaceBinding } from '../intent'
import { MaterialSchema } from '../material'
import { ProfileSet } from '../profile'

export const Vec3 = z.tuple([z.number(), z.number(), z.number()])
export type Vec3 = z.infer<typeof Vec3>
export const Pose6 = z.tuple([
  z.number(),
  z.number(),
  z.number(),
  z.number(),
  z.number(),
  z.number(),
])
export type Pose6 = z.infer<typeof Pose6>
export const ParamValue = z.union([z.number(), z.boolean(), z.string()])
export type ParamValue = z.infer<typeof ParamValue>
const params = z.record(z.string(), ParamValue)
const slots = z.record(z.string(), z.string())
const key = z.string().min(1)
const elementId = key
const typeId = z.templateLiteral(['element-type_', z.string()])
const spatialId = z.union([
  z.templateLiteral(['level_', z.string()]),
  z.templateLiteral(['building_', z.string()]),
  z.templateLiteral(['site_', z.string()]),
])

export const ParamSpec = z.object({
  id: key,
  scope: z.enum(['type', 'instance']).optional().default('instance'),
  label: z.string().optional(),
  kind: z.enum(['number', 'boolean', 'enum', 'string']),
  default: ParamValue,
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().positive().optional(),
  unit: z.string().optional(),
  options: z.array(z.string()).optional(),
  axis: z.enum(['x', 'y', 'z']).optional(),
  anchor: z.enum(['center', 'min', 'max']).optional(),
})
export type ParamSpec = Omit<z.infer<typeof ParamSpec>, 'scope'> & { scope?: 'type' | 'instance' }

// Keep the recursive recipe parser behind a boundary so per-node AOT parsers can compile.
const proceduralRecipe = z.custom<Recipe>().transform((value, ctx) => {
  const result = RecipeSchema.safeParse(value)
  if (result.success) return result.data
  for (const issue of result.error.issues) ctx.addIssue({ ...issue })
  return z.NEVER
})
const definitionPin = z.union([
  z.object({ id: key, v: z.number().int().nonnegative(), hash: z.never().optional() }),
  z.object({
    hash: z.templateLiteral(['sha256:', z.string().regex(/^[a-f0-9]{64}$/)]),
    id: z.never().optional(),
    v: z.never().optional(),
  }),
])
const materialSlot = z.object({
  slotId: key,
  materialRef: z.string().optional(),
  fallbackRef: z.string().optional(),
  variant: z.string().optional(),
  material: MaterialSchema.optional(),
  presetRef: z.string().optional(),
  defaultRef: z.string().optional(),
  surfaceRole: z.string().optional(),
  shader: z.enum(['standard', 'basic', 'default', 'glass']).optional(),
  mutable: z.boolean().optional(),
  parameters: params.optional(),
  default: z
    .object({
      color: z.string(),
      metalness: z.number(),
      roughness: z.number(),
      opacity: z.number().optional(),
      transparent: z.boolean().optional(),
    })
    .optional(),
})
export const SerializedPlainGeometry = z.object({
  geometryHash: key,
  bounds: Pose6,
  materialSlots: z.array(materialSlot),
  parts: z.array(
    z.object({
      partId: key,
      materialSlot: key,
      positions: z.array(z.number()),
      normals: z.array(z.number()),
      uvs: z.array(z.number()).optional(),
      indices: z.array(z.number().int().nonnegative()).optional(),
      localMatrix: z.array(z.number()).length(16).optional(),
    }),
  ),
})
export type SerializedPlainGeometry = z.infer<typeof SerializedPlainGeometry>
export const ElementShapeSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('recipe'), recipeId: key, version: z.number().int().nonnegative() }),
  z.object({
    kind: z.literal('template'),
    pin: definitionPin,
    payload: proceduralRecipe.optional(),
  }),
  z.object({
    kind: z.literal('script'),
    source: GeometryScriptSource,
    plainGeometry: SerializedPlainGeometry,
  }),
  z.object({ kind: z.literal('mesh'), plainGeometry: SerializedPlainGeometry }),
])
export type ElementShapeSource = z.infer<typeof ElementShapeSource>
export const ElementContracts = z.object({
  hostsOpening: z
    .array(
      z.object({
        surfaceId: key,
        frame: z.object({ origin: Vec3, uAxis: Vec3, normal: Vec3 }),
        polygon: z.array(z.tuple([z.number(), z.number()])).min(3),
        thickness: z.number().nonnegative(),
        cutMode: z.enum(['analytic-2d', 'none']),
      }),
    )
    .optional(),
})
export type ElementContracts = z.infer<typeof ElementContracts>
export const HostedByRef = z.object({
  hostId: elementId,
  hostPlacementId: key.optional(),
  surfaceId: key,
  cutMode: z.enum(['through', 'pocket', 'none']),
  depth: z.number().positive().optional(),
  taper: z
    .number()
    .gt(-Math.PI / 2)
    .lt(Math.PI / 2)
    .optional(),
  partKey: z.templateLiteral([z.string(), '/', z.string(), '/', z.string()]).optional(),
})
export type HostedByRef = z.infer<typeof HostedByRef>
export const AssemblyPartSpec = z.object({
  partId: key,
  bimClass: BimClass,
  namePattern: z.string(),
  typeId: typeId.optional(),
  shape: ElementShapeSource.optional(),
  localPosition: Vec3,
  localRotation: Vec3,
  paramBindings: z.record(z.string(), z.string()).optional(),
})
export type AssemblyPartSpec = z.infer<typeof AssemblyPartSpec>
export const PlacementGenerator = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('linear'),
    count: z.number().int().nonnegative(),
    axis: Vec3,
    pitch: z.number().optional(),
    span: z.number().optional(),
    align: z.enum(['center', 'start', 'end']),
    namePattern: z.string(),
  }),
  z.object({
    kind: z.literal('grid'),
    countX: z.number().int().nonnegative(),
    countZ: z.number().int().nonnegative(),
    pitchX: z.number(),
    pitchZ: z.number(),
    align: z.enum(['center', 'start']),
    namePattern: z.string(),
  }),
  z.object({
    kind: z.literal('ellipse'),
    count: z.number().int().nonnegative(),
    rx: z.number().positive(),
    rz: z.number().positive(),
    startAngle: z.number(),
    sweep: z.number(),
    faceOutward: z.boolean(),
    namePattern: z.string(),
  }),
  z.object({ kind: z.literal('explicit') }),
])
export type PlacementGenerator = z.infer<typeof PlacementGenerator>
export const PlacementRow = z.object({
  placementId: key,
  slotKey: key.optional(),
  name: z.string().optional(),
  nameMode: z.enum(['generated', 'custom']).optional(),
  pose: Pose6,
  poseMode: z.enum(['generated', 'offset']).optional(),
  poseDelta: Pose6.optional(),
  paramOverrides: params.optional(),
  slotOverrides: slots.optional(),
  partOverrides: z
    .record(
      key,
      z.object({
        paramOverrides: params.optional(),
        slotOverrides: slots.optional(),
        poseDelta: Pose6.optional(),
      }),
    )
    .optional(),
  detachedParts: z.array(key).optional(),
  suppressed: z.boolean().optional(),
})
export type PlacementRow = z.infer<typeof PlacementRow>
export const PlacementTable = z
  .object({
    generator: PlacementGenerator,
    rows: z.array(PlacementRow),
    retainedOverrides: z.record(key, PlacementRow).optional(),
  })
  .superRefine((table, ctx) => {
    const ids = new Set<string>(),
      keys = new Set<string>()
    for (const row of table.rows) {
      if (ids.has(row.placementId) || (row.slotKey !== undefined && keys.has(row.slotKey)))
        ctx.addIssue({ code: 'custom', message: 'Duplicate placementId or slotKey' })
      ids.add(row.placementId)
      if (row.slotKey !== undefined) keys.add(row.slotKey)
    }
    for (const [slotKey, row] of Object.entries(table.retainedOverrides ?? {})) {
      if (row.slotKey !== slotKey || keys.has(slotKey) || ids.has(row.placementId))
        ctx.addIssue({ code: 'custom', message: 'Conflicting retained placement' })
      ids.add(row.placementId)
    }
  })
export type PlacementTable = z.infer<typeof PlacementTable>
export const ElementAddress = z.object({
  nodeId: elementId,
  placementId: key.optional(),
  partId: key.optional(),
})
export type ElementAddress = z.infer<typeof ElementAddress>

const BuildUpFields = {
  layerSet: Assembly.refine(
    (set) => set.layers.some((layer) => layer.thickness > 0),
    'A layer set needs a positive body thickness',
  ).optional(),
  profileSet: ProfileSet.optional(),
}

const TypeFields = BaseNode.extend({
  id: objectId('element-type'),
  type: nodeType('element-type'),
  scale: z.never().optional(),
  bimClass: BimClass,
  predefinedType: z.string().optional(),
  ...CommonProperties.shape,
  ...BuildUpFields,
  shapeSource: z.union([ElementShapeSource, NativeShapeSource]),
  paramSchema: z.array(ParamSpec).default([]),
  params: params.default({}),
  slots: slots.default({}),
  contracts: ElementContracts.optional(),
  aperture: CutShape.optional(),
  parts: z.array(AssemblyPartSpec).optional(),
}).superRefine(checkTypeInvariants)

export function constructionTypeSchema(kinds: ElementBaseKinds) {
  return TypeFields.superRefine((node, ctx) => {
    if (!isNativeConstruction(node)) return
    try {
      nativeKindFor(node.bimClass, node.shapeSource.recipeId, kinds)
    } catch {
      ctx.addIssue({
        code: 'custom',
        path: ['shapeSource'],
        message: 'Native type recipe does not match its class',
      })
    }
  }).meta({ dirtyTracking: false })
}
export const ElementTypeNode = constructionTypeSchema(ELEMENT_BASE_KINDS)
export type ElementTypeNode = z.infer<typeof ElementTypeNode>
export type ElementTypeId = ElementTypeNode['id']
export const ElementBaseShape = {
  ...CommonProperties.shape,
  // Missing inherits. Null explicitly uses the native dimensions without a set.
  layerSet: BuildUpFields.layerSet.nullable(),
  profileSet: BuildUpFields.profileSet.nullable(),
  // When a previously empty type first supplies a body, its inverse is
  // just the empty type. The former dimensions belong to this occurrence.
  untypedBody: z
    .strictObject({
      assembly: Assembly.optional(),
      section: ProfileSet.optional(),
      width: z.number().finite().optional(),
      depth: z.number().finite().optional(),
      thickness: z.number().finite().optional(),
      deckThickness: z.number().finite().optional(),
      shingleThickness: z.number().finite().optional(),
    })
    .optional(),
  surfaceBinding: SurfaceBinding.optional(),
  /** Authored turn about the normal; the binding derives the remaining pose. */
  surfaceRotation: z.number().finite().optional(),
  base: Binding.optional(),
  top: Binding.optional(),
  showOnLevels: ShowOnLevels.optional(),
  planBinding: PlanBinding.optional(),
  scale: z.never().optional(),
  predefinedType: z.string().optional(),
  containedIn: spatialId.nullable(),
  partOf: z.object({ assemblyId: elementId, partId: key }).optional(),
  hostedBy: HostedByRef.optional(),
  supportedBy: z
    .object({ nodeId: key, surfaceId: key.optional(), offset: z.number().optional() })
    .optional(),
  typeId: typeId.optional(),
  shapeSource: ElementShapeSource.optional(),
  position: Vec3.default([0, 0, 0]),
  rotation: Vec3.default([0, 0, 0]),
  params: params.default({}),
  slots: slots.default({}),
  contracts: ElementContracts.optional(),
  aperture: CutShape.optional(),
  placements: PlacementTable.optional(),
  children: z.array(z.string()).default([]),
}

export function checkElementInvariants(
  node: {
    parentId: string | null
    containedIn: string | null
    hostedBy?: HostedByRef
    partOf?: { assemblyId: string }
  },
  ctx: z.RefinementCtx,
) {
  if (node.parentId !== (node.hostedBy?.hostId ?? node.partOf?.assemblyId ?? node.containedIn))
    ctx.addIssue({
      code: 'custom',
      path: ['parentId'],
      message: 'Element parentId contradicts its relationships',
    })
}
export const ElementNode = BaseNode.extend({
  // A ramp keeps the id it had while its class was a kind of its own.
  id: z
    .templateLiteral([z.enum(['element_', 'ramp_']), z.string()])
    .default(() => generateId('element')),
  type: nodeType('element'),
  bimClass: HeldOrProxyClass,
  ...ElementBaseShape,
}).superRefine(checkElementInvariants)
export type ElementNode = z.infer<typeof ElementNode>
export const ClassElementNode = BaseNode.extend({
  id: z.string().min(1),
  type: z.enum(FREE_ELEMENT_CLASSES),
  bimClass: z.never().optional(),
  ...ElementBaseShape,
}).superRefine(checkElementInvariants)
export type ClassElementNode = z.infer<typeof ClassElementNode>
type GeneralStructure = Extract<
  import('../types').AnyNode,
  {
    type:
      | 'slab'
      | 'column'
      | 'beam'
      | 'wall'
      | 'door'
      | 'window'
      | 'chimney'
      | 'roof'
      | 'stair'
      | 'pipe-segment'
      | 'duct-segment'
      | 'pipe-fitting'
      | 'duct-fitting'
    shapeSource?: ElementShapeSource
  }
>
export type ElementLike = ElementNode | ClassElementNode | GeneralStructure
export type StructuralNode =
  | import('./stair').StairNode
  | import('./stair-segment').StairSegmentNode
  | import('./elevator').ElevatorNode
  | import('./wall').WallNode
  | import('./door').DoorNode
  | import('./window').WindowNode
  | import('./roof-vent').RoofVentNode
  | import('./cupola').CupolaNode
  | import('./chimney').ChimneyNode
  | import('./solar-panel').SolarPanelNode
  | import('./skylight').SkylightNode
  | import('./downspout').DownspoutNode
  | import('./gutter').GutterNode
  | import('./roof-segment').RoofSegmentNode
  | import('./roof').RoofNode
  | import('./slab').SlabNode
  | import('./column').ColumnNode
  | import('./beam').BeamNode
  | import('./pipe-segment').PipeSegmentNode
  | import('./duct-segment').DuctSegmentNode
  | import('./pipe-fitting').PipeFittingNode
  | import('./duct-fitting').DuctFittingNode
  | import('./pipe-trap').PipeTrapNode
  | import('./duct-terminal').DuctTerminalNode
  | import('./hvac-equipment').HvacEquipmentNode
  | import('./lineset').LinesetNode
  | import('./liquid-line').LiquidLineNode
export type ElementNodeId = ElementLike['id']

export function checkTypeInvariants(
  node: { parentId: string | null; parts?: AssemblyPartSpec[] },
  ctx: z.RefinementCtx,
) {
  if (node.parentId !== null)
    ctx.addIssue({ code: 'custom', path: ['parentId'], message: 'Element types must be roots' })
  if (new Set(node.parts?.map((part) => part.partId)).size !== (node.parts?.length ?? 0))
    ctx.addIssue({ code: 'custom', message: 'Duplicate assembly partId' })
}
