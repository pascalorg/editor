import type { BimClass, ElementLike } from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  axisDatum,
  type BeamNode,
  type BuildingNode,
  beamPlan,
  beamSection,
  beamTopElevation,
  bimClassOf,
  CEILING_DRAW_OFFSET,
  type CeilingNode,
  type Collection,
  type ColumnNode,
  calculateWallMiters,
  computeRoomVolume,
  DEFAULT_LEVEL_HEIGHT,
  DEFAULT_WALL_THICKNESS,
  type DoorNode,
  difference,
  doorOperator,
  downspoutMount,
  ELEMENT_BASE_KINDS,
  ELEMENT_CLASSES,
  type ElementAddress,
  type ElementBaseKinds,
  type ElementTypeNode,
  type ElevatorNode,
  formatNamePattern,
  getBlockFaceFrame,
  getDoorOpeningSize,
  getDormerWallFaceFrame,
  getLevelElevations,
  getMaterialPresetByRef,
  getOpeningWallCut,
  getOpeningWallPlacement,
  getRenderableSlabPolygon,
  getRoofWallFaceFrame,
  getWallAssemblyPreset,
  getWallBodyCenterOffset,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallFaceOffsets,
  getWallPlanFootprint,
  getWallTopLine,
  hasNativeTrait,
  hidesDescendants,
  highestWallTop,
  hostedCutterHoles,
  type ImportedMeshNode,
  intersection,
  isCurvedWall,
  isDrain,
  isElementIn,
  isNativeConstruction,
  isNativeDoor,
  isNativeRoof,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
  isOutboardSlidingStyle,
  isPortNode,
  isScriptedNode,
  isShaft,
  type LevelNode,
  liftedManualSlab,
  measureStair,
  openingHostFacing,
  prepareSlabPolygonContext,
  readOnlyNodeRecord,
  resolveCeilingHeight,
  resolveElevatorServiceLevelIds,
  resolveMaterial,
  resolveWallExteriorSide,
  resolveWallTopLine,
  roofVentType,
  roomCeilingSuppressed,
  type SceneMaterial,
  type SlabNode,
  type StairNode,
  type StairSegmentNode,
  type StructuralGridNode,
  sampleWallCenterline,
  scriptedSize,
  type UnitNode,
  union,
  varsFromSlotKey,
  verticalLevelIndexes,
  type WallNode,
  type WindowNode,
  wallSupportForNodes,
  wallThroughCuts,
  type ZoneNode,
} from '@pascal-app/core'
import {
  createElementTransformResolver,
  resolveElementHost,
} from '@pascal-app/core/element-transform'
import {
  geometryBufferHash,
  type MaterialSlotDescriptor,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import {
  type Evaluation,
  evaluateRecipe,
  isProceduralItem,
  proceduralLocalPose,
} from '@pascal-app/core/procedural-items'
import { circulationProperties } from '../circulation-products'
import { distributionProperties, writeDistributionPorts } from '../distribution'
import { DOOR_PARKING_LENGTHS } from '../door-semantics'
import { roofProperties } from '../roof-products'
import { spaceProperties } from '../space-products'
import { isStructuralKind, structureProperties } from '../structural-products'
import { connection, wallProperties } from '../wall-products'
import { doorGlazingFraction, doorOperationForIfc } from './door-operation'
import {
  bool,
  cleanRing,
  DERIVED,
  enumValue,
  frameToLocal,
  IDENTITY_FRAME,
  type IfcColor,
  IfcModel,
  identifier,
  int,
  label,
  type PlanFrame,
  ratio,
  relativeFrame,
  type TriangleSet,
  text,
  type Vec2,
  type Vec3,
} from './ifc-model'
import { associateSets, constructionProperties, ifcSection, materialLayers } from './material-sets'
import { type StepRef, type StepValue, typed } from './step'
import { chordBand, wallBaseCells, wallCellBand } from './wall-base'

/** Triangle geometry for one node, in the rendered scene's world frame (metres, Y-up). */
export interface IfcMeshPart {
  positions: ArrayLike<number>
  indices?: ArrayLike<number>
  /** sRGB components in 0..1. */
  color?: [number, number, number]
  opacity?: number
  /** Semantic subpart supplied by the renderer. */
  role?: string
}

export interface IfcExportInput {
  elementBase?: ElementBaseKinds
  nodes: Record<string, AnyNode>
  collections?: Readonly<Record<string, Collection>>
  /** Optional world-space rendered geometry; takes precedence over the plain builder. */
  meshes?: ReadonlyMap<string, IfcMeshPart[]>
  /** Node-pack plain builders, for export without a mounted viewer. Results use node-local coordinates. */
  buildGeometry?: (
    node: AnyNode,
    options?: { individualParts?: boolean },
  ) => PlainGeometryResult | undefined
  materials?: Readonly<Record<string, SceneMaterial>>
  projectName?: string
  author?: string
  organization?: string
  /** Header and owner-history time; defaults to now. */
  timestamp?: Date
  /** Exclude hidden products and their dependents. Retain voids when their exported hosts are cut. */
  onlyVisible?: boolean
  /** Node kinds left out entirely, with their descendants. */
  excludedNodeTypes?: readonly string[]
  /**
   * Wall ends at junctions. `miter` (default) cuts each end at the adjoining
   * wall's face so solids do not overlap; `none` keeps the full authored
   * footprint from axis end to axis end, which reproduces a source IFC whose
   * walls overlap at corners.
   */
  junctionTrim?: 'miter' | 'none'
  /**
   * Vertical extent of a wall body. `attach` (default) is Pascal's model: a
   * wall whose height is the storey height is plane-bound, so a slab on the
   * level above shortens it (Revit-style automatic attach). `storey` keeps the
   * authored extent — the wall runs the full storey height and overlaps the
   * floor structure above, which is how a source IFC that draws walls
   * storey-to-storey authors them. Use `storey` to reproduce such a source
   * exactly; `attach` is the clean solid model (no double-counted volume).
   */
  wallTop?: 'attach' | 'storey'
}

export interface IfcExportSkip {
  nodeId: string
  type: string
  reason:
    | 'no-geometry'
    | 'degenerate'
    | 'no-level'
    | 'non-cutting-opening'
    | 'incomplete-grid'
    | 'extra-direction'
}

export interface IfcExportSummary {
  /** Exported building elements and spaces, by IFC class. */
  elements: Record<string, number>
  skipped: IfcExportSkip[]
  /** Property sets re-emitted from node metadata and quantities written from space geometry. */
  psets: { written: number; skipped: number }
  quantities: { written: number; netFloorArea: number }
  /** Spaces whose polygon the importer's room-first pass synthesised, not the source. */
  spacesDerived: number
  /** The conventions this file was written with; a reader can tell clamp/miter from authored geometry. */
  settings: {
    junctionTrim: 'miter' | 'none'
    wallTop: 'attach' | 'storey'
  }
  substitutions?: Array<{ nodeId: string; from: string; to: string }>
}

export interface IfcExportResult {
  ifc: string
  summary: IfcExportSummary
}

const NON_PHYSICAL_TYPES = new Set([
  'site',
  'building',
  'level',
  'zone',
  'unit',
  'separator',
  'guide',
  'measurement',
  'construction-dimension',
  'spawn',
  'scan',
  'structural-grid',
  'floor-opening',
  'element-type',
])

const NATIVE_TYPES = new Set(['wall', 'slab', 'ceiling', 'column', 'beam', 'door', 'window'])

const FURNISHING_TYPES = new Set(['item', 'procedural-item', 'cabinet', 'cabinet-module', 'shelf'])

// Planting from the first-party trees plugin. IFC4 has no vegetation enum
// (IFC4.3 adds VEGETATION), so it is a user-defined geographic element.
const VEGETATION_TYPES = new Set(['trees:tree', 'trees:grass', 'trees:flower'])

type ElementClass = {
  entity: string
  /** Required by IFC when PredefinedType is USERDEFINED. */
  objectType?: string
  /** Attribute values after Representation, given the element's Tag. */
  tail: (tag: string, node: AnyNode | undefined) => StepValue[]
}

const withPredefined =
  (entity: string, predefined = 'NOTDEFINED'): ElementClass['tail'] =>
  (tag, node) => {
    const source = node ? (node.metadata as Record<string, unknown> | undefined) : undefined
    const sourceType = source?.predefinedType
    // Keep an imported element's own IFC enum when it round-trips to the same class.
    const value =
      typeof sourceType === 'string' &&
      /^[A-Z_]+$/.test(sourceType) &&
      sourceType !== 'USERDEFINED' &&
      String(source?.ifcType ?? '').startsWith(entity)
        ? sourceType
        : predefined
    return [tag, enumValue(value)]
  }

const PROXY: ElementClass = {
  entity: 'IFCBUILDINGELEMENTPROXY',
  tail: withPredefined('IFCBUILDINGELEMENTPROXY'),
}
const FURNISHING: ElementClass = { entity: 'IFCFURNISHINGELEMENT', tail: (tag) => [tag] }
const VEGETATION: ElementClass = {
  entity: 'IFCGEOGRAPHICELEMENT',
  tail: (tag) => [tag, enumValue('USERDEFINED')],
  objectType: 'Vegetation',
}
const ROOF_SLAB: ElementClass = { entity: 'IFCSLAB', tail: (tag) => [tag, enumValue('ROOF')] }
const STAIR_FLIGHT: ElementClass = {
  entity: 'IFCSTAIRFLIGHT',
  tail: (tag) => [tag, null, null, null, null, enumValue('NOTDEFINED')],
}

/** IFC classes an imported mesh may keep on export; others become proxies. */
const IMPORTED_CLASSES: Record<string, ElementClass> = {
  IFCBEAM: { entity: 'IFCBEAM', tail: withPredefined('IFCBEAM') },
  IFCBEAMSTANDARDCASE: { entity: 'IFCBEAM', tail: withPredefined('IFCBEAM') },
  IFCRAILING: { entity: 'IFCRAILING', tail: withPredefined('IFCRAILING') },
  IFCCOVERING: { entity: 'IFCCOVERING', tail: withPredefined('IFCCOVERING') },
  IFCCURTAINWALL: { entity: 'IFCCURTAINWALL', tail: withPredefined('IFCCURTAINWALL') },
  IFCPLATE: { entity: 'IFCPLATE', tail: withPredefined('IFCPLATE') },
  IFCMEMBER: { entity: 'IFCMEMBER', tail: withPredefined('IFCMEMBER') },
  IFCFOOTING: { entity: 'IFCFOOTING', tail: withPredefined('IFCFOOTING') },
  IFCSTAIRFLIGHT: STAIR_FLIGHT,
  IFCFURNISHINGELEMENT: FURNISHING,
  IFCBUILDINGELEMENTPROXY: PROXY,
  IFCWALL: { entity: 'IFCWALL', tail: withPredefined('IFCWALL') },
  IFCWALLSTANDARDCASE: { entity: 'IFCWALL', tail: withPredefined('IFCWALL') },
  IFCSLAB: { entity: 'IFCSLAB', tail: withPredefined('IFCSLAB') },
}

function meshClassFor(node: AnyNode): ElementClass {
  if (node.type === 'imported-mesh' || node.type === 'block') {
    const ifcType = (node.metadata as Record<string, unknown> | undefined)?.ifcType
    const known = typeof ifcType === 'string' ? IMPORTED_CLASSES[ifcType] : undefined
    if (known) return known
  }
  if (FURNISHING_TYPES.has(node.type)) return FURNISHING
  if (VEGETATION_TYPES.has(node.type)) return VEGETATION
  switch (node.type as string) {
    case 'beam':
      return { entity: 'IFCBEAM', tail: withPredefined('IFCBEAM', 'BEAM') }
    case 'roof-vent':
    case 'cupola':
      return {
        entity: node.type === 'roof-vent' ? 'IFCAIRTERMINAL' : 'IFCDISCRETEACCESSORY',
        objectType: isNativeConstruction(node) ? node.shapeSource.recipeId : node.type,
        tail: (tag) => [tag, enumValue('USERDEFINED')],
      }
    case 'chimney':
      return { entity: 'IFCCHIMNEY', tail: withPredefined('IFCCHIMNEY') }
    case 'solar-panel':
      return { entity: 'IFCSOLARDEVICE', tail: withPredefined('IFCSOLARDEVICE', 'SOLARPANEL') }
    case 'gutter':
      return { entity: 'IFCPIPESEGMENT', tail: withPredefined('IFCPIPESEGMENT', 'GUTTER') }
    case 'downspout':
      return { entity: 'IFCPIPESEGMENT', tail: withPredefined('IFCPIPESEGMENT', 'RIGIDSEGMENT') }
    case 'pipe-segment':
    case 'lineset':
    case 'liquid-line':
      return { entity: 'IFCPIPESEGMENT', tail: withPredefined('IFCPIPESEGMENT') }
    case 'pipe-fitting':
    case 'pipe-trap':
      return { entity: 'IFCPIPEFITTING', tail: withPredefined('IFCPIPEFITTING') }
    case 'duct-segment':
      return { entity: 'IFCDUCTSEGMENT', tail: withPredefined('IFCDUCTSEGMENT') }
    case 'duct-fitting':
      return { entity: 'IFCDUCTFITTING', tail: withPredefined('IFCDUCTFITTING') }
    case 'duct-terminal':
      return { entity: 'IFCAIRTERMINAL', tail: withPredefined('IFCAIRTERMINAL') }
    case 'hvac-equipment':
      return { entity: 'IFCUNITARYEQUIPMENT', tail: withPredefined('IFCUNITARYEQUIPMENT') }
    case 'fence':
    case 'fence-gate':
    case 'fence-opening':
      return { entity: 'IFCRAILING', tail: (tag) => [tag, enumValue('NOTDEFINED')] }
    case 'curtain-wall':
      return { entity: 'IFCCURTAINWALL', tail: (tag) => [tag, enumValue('NOTDEFINED')] }
    case 'skylight':
      return {
        entity: 'IFCWINDOW',
        tail: (tag) => [tag, null, null, enumValue('SKYLIGHT'), enumValue('NOTDEFINED'), null],
      }
    case 'column':
      return { entity: 'IFCCOLUMN', tail: (tag) => [tag, enumValue('COLUMN')] }
    case 'slab':
      return { entity: 'IFCSLAB', tail: (tag) => [tag, enumValue('FLOOR')] }
    case 'door':
      return {
        entity: 'IFCDOOR',
        tail: (tag, node) => {
          const door = node as DoorNode
          const operation = doorOperationForIfc(door)
          return [
            tag,
            door.height,
            door.width,
            enumValue('DOOR'),
            enumValue(operation.operationType),
            operation.userDefined ?? null,
          ]
        },
      }
    case 'window':
      return {
        entity: 'IFCWINDOW',
        tail: (tag, node) => [
          tag,
          (node as WindowNode).height,
          (node as WindowNode).width,
          enumValue('WINDOW'),
          enumValue('NOTDEFINED'),
          null,
        ],
      }
    default:
      return PROXY
  }
}

// IFC4 ADD2 TC1 explicit attribute counts (including inherited attributes).
const IFC4_ELEMENT_ATTRIBUTES: Record<string, number> = {
  IFCBEAM: 9,
  IFCBUILDINGELEMENTPROXY: 9,
  IFCCHIMNEY: 9,
  IFCCOLUMN: 9,
  IFCCOVERING: 9,
  IFCCURTAINWALL: 9,
  IFCDOOR: 13,
  IFCFOOTING: 9,
  IFCMEMBER: 9,
  IFCPILE: 10,
  IFCPLATE: 9,
  IFCRAILING: 9,
  IFCRAMP: 9,
  IFCRAMPFLIGHT: 9,
  IFCROOF: 9,
  IFCSHADINGDEVICE: 9,
  IFCSLAB: 9,
  IFCSTAIR: 9,
  IFCSTAIRFLIGHT: 13,
  IFCWALL: 9,
  IFCWINDOW: 13,
  IFCBUILDINGELEMENTPART: 9,
  IFCDISCRETEACCESSORY: 9,
  IFCELEMENTASSEMBLY: 10,
  IFCFASTENER: 9,
  IFCMECHANICALFASTENER: 11,
  IFCOPENINGELEMENT: 9,
  IFCREINFORCINGBAR: 14,
  IFCREINFORCINGMESH: 18,
  IFCTENDON: 17,
  IFCTENDONANCHOR: 10,
  IFCVIBRATIONISOLATOR: 9,
  IFCFURNISHINGELEMENT: 8,
  IFCFURNITURE: 9,
  IFCSYSTEMFURNITUREELEMENT: 9,
  IFCTRANSPORTELEMENT: 9,
  IFCGEOGRAPHICELEMENT: 9,
  IFCCIVILELEMENT: 8,
  IFCAIRTERMINAL: 9,
  IFCAIRTERMINALBOX: 9,
  IFCAIRTOAIRHEATRECOVERY: 9,
  IFCBOILER: 9,
  IFCBURNER: 9,
  IFCCHILLER: 9,
  IFCCOIL: 9,
  IFCCOMPRESSOR: 9,
  IFCCONDENSER: 9,
  IFCCOOLEDBEAM: 9,
  IFCCOOLINGTOWER: 9,
  IFCDAMPER: 9,
  IFCDUCTFITTING: 9,
  IFCDUCTSEGMENT: 9,
  IFCDUCTSILENCER: 9,
  IFCENGINE: 9,
  IFCEVAPORATIVECOOLER: 9,
  IFCEVAPORATOR: 9,
  IFCFAN: 9,
  IFCFILTER: 9,
  IFCFLOWMETER: 9,
  IFCHEATEXCHANGER: 9,
  IFCHUMIDIFIER: 9,
  IFCPIPEFITTING: 9,
  IFCPIPESEGMENT: 9,
  IFCPUMP: 9,
  IFCSPACEHEATER: 9,
  IFCTANK: 9,
  IFCTUBEBUNDLE: 9,
  IFCUNITARYEQUIPMENT: 9,
  IFCVALVE: 9,
  IFCFIRESUPPRESSIONTERMINAL: 9,
  IFCINTERCEPTOR: 9,
  IFCSANITARYTERMINAL: 9,
  IFCSTACKTERMINAL: 9,
  IFCWASTETERMINAL: 9,
  IFCMEDICALDEVICE: 9,
  IFCAUDIOVISUALAPPLIANCE: 9,
  IFCCABLECARRIERFITTING: 9,
  IFCCABLECARRIERSEGMENT: 9,
  IFCCABLEFITTING: 9,
  IFCCABLESEGMENT: 9,
  IFCCOMMUNICATIONSAPPLIANCE: 9,
  IFCELECTRICAPPLIANCE: 9,
  IFCELECTRICDISTRIBUTIONBOARD: 9,
  IFCELECTRICFLOWSTORAGEDEVICE: 9,
  IFCELECTRICGENERATOR: 9,
  IFCELECTRICMOTOR: 9,
  IFCELECTRICTIMECONTROL: 9,
  IFCJUNCTIONBOX: 9,
  IFCLAMP: 9,
  IFCLIGHTFIXTURE: 9,
  IFCMOTORCONNECTION: 9,
  IFCOUTLET: 9,
  IFCPROTECTIVEDEVICE: 9,
  IFCSOLARDEVICE: 9,
  IFCSWITCHINGDEVICE: 9,
  IFCTRANSFORMER: 9,
  IFCFLOWSTORAGEDEVICE: 8,
  IFCACTUATOR: 9,
  IFCALARM: 9,
  IFCCONTROLLER: 9,
  IFCFLOWINSTRUMENT: 9,
  IFCSENSOR: 9,
  IFCUNITARYCONTROLELEMENT: 9,
  IFCPROTECTIVEDEVICETRIPPINGUNIT: 9,
  IFCDISTRIBUTIONCHAMBERELEMENT: 9,
  IFCDISTRIBUTIONCONTROLELEMENT: 8,
  IFCDISTRIBUTIONFLOWELEMENT: 8,
  IFCENERGYCONVERSIONDEVICE: 8,
  IFCFLOWCONTROLLER: 8,
  IFCFLOWFITTING: 8,
  IFCFLOWMOVINGDEVICE: 8,
  IFCFLOWSEGMENT: 8,
  IFCFLOWTERMINAL: 8,
  IFCFLOWTREATMENTDEVICE: 8,
}

const positiveMeasure = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

function generalElementClass(
  bimClass: BimClass,
  predefinedType: string | undefined,
  params: Record<string, unknown>,
): ElementClass {
  const requested = ELEMENT_CLASSES[bimClass].ifcClass.toUpperCase()
  if (!(requested in IFC4_ELEMENT_ATTRIBUTES))
    return { ...PROXY, objectType: ELEMENT_CLASSES[bimClass].ifcClass }
  const entity = requested
  const predefined = enumValue(
    predefinedType && /^[A-Z_]+$/.test(predefinedType) ? predefinedType : 'NOTDEFINED',
  )
  const dimension = (key: string) => (positiveMeasure(params[key]) ? params[key] : null)
  return {
    entity,
    objectType: predefinedType === 'USERDEFINED' ? ELEMENT_CLASSES[bimClass].label : undefined,
    tail: (tag) => {
      switch (bimClass) {
        case 'assembly':
          return [tag, enumValue('NOTDEFINED'), predefined]
        case 'stair-flight':
          return [tag, null, null, null, null, predefined]
        case 'window':
        case 'door':
          return [
            tag,
            dimension('height'),
            dimension('width'),
            predefined,
            enumValue('NOTDEFINED'),
            null,
          ]
        case 'chimney':
        case 'air-terminal':
        case 'solar-device':
        case 'transport-element':
        case 'stair':
        case 'communications-appliance':
        case 'electric-appliance':
        case 'cable-carrier-segment':
        case 'unitary-equipment':
        case 'roof':
        case 'slab':
        case 'beam':
        case 'plate':
        case 'member':
        case 'column':
        case 'discrete-accessory':
        case 'opening-element':
          return [tag, predefined]
        default:
          return [tag, ...Array<null>(IFC4_ELEMENT_ATTRIBUTES[entity]! - 8).fill(null)]
      }
    },
  }
}

const elementSeed = (address: ElementAddress) =>
  `${address.nodeId}:${address.placementId ?? ''}:${address.partId ?? ''}`
const elementKey = (address: ElementAddress) =>
  `${address.nodeId}${address.placementId !== undefined ? `#${address.placementId}` : ''}${address.partId !== undefined ? `/${address.partId}` : ''}`

function matrixPoint(matrix: ArrayLike<number>, p: Vec3, offset = 0): Vec3 {
  return [0, 1, 2].map(
    (i) =>
      matrix[offset + i] * p[0] +
      matrix[offset + i + 4] * p[1] +
      matrix[offset + i + 8] * p[2] +
      matrix[offset + i + 12],
  ) as Vec3
}

/** Inverse of the resolver's rigid frame, retaining any source-local mesh transform. */
function inversePoint(matrix: ArrayLike<number>, p: Vec3): Vec3 {
  return [0, 1, 2].map(
    (i) =>
      matrix[i * 4] * (p[0] - matrix[12]) +
      matrix[i * 4 + 1] * (p[1] - matrix[13]) +
      matrix[i * 4 + 2] * (p[2] - matrix[14]),
  ) as Vec3
}

// Pascal is Y-up with plan axes (x, z); IFC is Z-up. Seen from above, Pascal
// +z is IFC -Y — the exact inverse of the importer's `worldToScene`.
const planToIfc = (x: number, z: number): Vec2 => [x, -z]
const localToIfc = (p: readonly number[]): Vec3 => [p[0]!, -p[2]!, p[1]!]

function hexToRgb(hex: string): [number, number, number] | undefined {
  const shortMatch = /^#?([0-9a-f]{3})$/i.exec(hex)
  if (shortMatch) {
    const [r, g, b] = shortMatch[1]!
    return [
      Number.parseInt(`${r}${r}`, 16) / 255,
      Number.parseInt(`${g}${g}`, 16) / 255,
      Number.parseInt(`${b}${b}`, 16) / 255,
    ]
  }
  const match = /^#?([0-9a-f]{6})$/i.exec(hex)
  if (!match) return undefined
  const value = Number.parseInt(match[1]!, 16)
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255]
}

const SURFACE_ROLE_COLORS: Record<string, string> = {
  wall: '#dcd6c7',
  floor: '#cfc8b6',
  ceiling: '#e4ded0',
  roof: '#b8ad96',
  joinery: '#c4bba6',
  glazing: '#c8d4dc',
  glass: '#c8d4dc',
  furnishing: '#d2ccbe',
}

function affineDeterminant(transform: (p: Vec3) => Vec3): number {
  const o = transform([0, 0, 0])
  const x = transform([1, 0, 0])
  const y = transform([0, 1, 0])
  const z = transform([0, 0, 1])
  const ex0 = x[0] - o[0],
    ex1 = x[1] - o[1],
    ex2 = x[2] - o[2]
  const ey0 = y[0] - o[0],
    ey1 = y[1] - o[1],
    ey2 = y[2] - o[2]
  const ez0 = z[0] - o[0],
    ez1 = z[1] - o[1],
    ez2 = z[2] - o[2]
  return (
    ex0 * (ey1 * ez2 - ey2 * ez1) - ex1 * (ey0 * ez2 - ey2 * ez0) + ex2 * (ey0 * ez1 - ey1 * ez0)
  )
}

function eulerXYZ(rotation: readonly number[]): (p: Vec3) => Vec3 {
  const [a, b, c] = rotation
  const ca = Math.cos(a ?? 0)
  const sa = Math.sin(a ?? 0)
  const cb = Math.cos(b ?? 0)
  const sb = Math.sin(b ?? 0)
  const cc = Math.cos(c ?? 0)
  const sc = Math.sin(c ?? 0)
  // three.js 'XYZ' order: v' = Rx · Ry · Rz · v
  return ([x, y, z]) => {
    const x1 = x * cc - y * sc
    const y1 = x * sc + y * cc
    const x2 = x1 * cb + z * sb
    const z2 = -x1 * sb + z * cb
    return [x2, y1 * ca - z2 * sa, y1 * sa + z2 * ca]
  }
}

interface SpatialContext {
  /** Stable GUID seed for relationships owned by this structure. */
  seed: string
  ref: StepRef
  placement: StepRef
  /** Rendered world point → this structure's local IFC frame. */
  worldToLocal: (p: Vec3) => Vec3
  contained: StepRef[]
  levelId?: string
}

interface BuildingTransform {
  position: Vec3
  yaw: number
}

function buildingWorldToLocal(transform: BuildingTransform, baseY: number): (p: Vec3) => Vec3 {
  const c = Math.cos(transform.yaw)
  const s = Math.sin(transform.yaw)
  const [bx, by, bz] = transform.position
  return ([x, y, z]) => {
    const qx = x - bx
    const qz = z - bz
    return localToIfc([c * qx - s * qz, y - by - baseY, s * qx + c * qz])
  }
}

/** Serialize a Pascal scene graph as an IFC4 STEP file plus an export report. */
export function buildIfcExport(input: IfcExportInput): IfcExportResult {
  const nodes = readOnlyNodeRecord(input.nodes)
  const kinds = input.elementBase ?? ELEMENT_BASE_KINDS
  const isElementNode = (node: AnyNode | undefined): node is ElementLike => isElementIn(node, kinds)
  const general = (node: AnyNode | undefined): node is ElementLike =>
    isElementNode(node) &&
    !isNativeConstruction(node) &&
    ('containedIn' in node || 'shapeSource' in node)
  const meshes = input.meshes ?? new Map<string, IfcMeshPart[]>()
  const model = new IfcModel()
  const step = model.step
  const skipped: IfcExportSkip[] = []
  const substitutions: NonNullable<IfcExportSummary['substitutions']> = []
  const timestamp = input.timestamp ?? new Date()
  const projectName = input.projectName?.trim() || 'Pascal project'
  const excludedTypes = new Set(input.excludedNodeTypes ?? [])
  const psetCounts = { written: 0, skipped: 0 }
  let quantityCount = 0
  let netFloorArea = 0
  let spacesDerived = 0
  const junctionTrim = input.junctionTrim ?? 'miter'
  const wallTop = input.wallTop ?? 'attach'

  const parentOf = (node: AnyNode): AnyNode | undefined =>
    node.parentId ? nodes[node.parentId] : undefined

  // Core's shared rule: a hidden node hides its subtree, except a Site, which
  // only hides its own ground and boundary (`hidesDescendants`).
  const hiddenCache = new Map<string, boolean>()
  const isHidden = (node: AnyNode): boolean => {
    const cached = hiddenCache.get(node.id)
    if (cached !== undefined) return cached
    const parent = parentOf(node)
    const result =
      node.visible === false || (parent && hidesDescendants(parent) ? isHidden(parent) : false)
    hiddenCache.set(node.id, result)
    return result
  }
  const typeExcludedCache = new Map<string, boolean>()
  const isTypeExcluded = (node: AnyNode): boolean => {
    const cached = typeExcludedCache.get(node.id)
    if (cached !== undefined) return cached
    const parent = parentOf(node)
    const result = excludedTypes.has(node.type) || (parent ? isTypeExcluded(parent) : false)
    typeExcludedCache.set(node.id, result)
    return result
  }
  const exclusionCache = new Map<string, boolean>()
  const isExcluded = (node: AnyNode): boolean => {
    const cached = exclusionCache.get(node.id)
    if (cached !== undefined) return cached
    exclusionCache.set(node.id, false)
    const dependencies = isElementNode(node) ? [node.partOf?.assemblyId, node.hostedBy?.hostId] : []
    const excluded =
      isTypeExcluded(node) ||
      (input.onlyVisible === true && isHidden(node)) ||
      dependencies.some((id) => id && nodes[id] && isExcluded(nodes[id]!))
    exclusionCache.set(node.id, excluded)
    return excluded
  }

  const ancestorOfType = <T extends AnyNode>(node: AnyNode, type: T['type']): T | undefined => {
    let current: AnyNode | undefined = node
    for (let guard = 0; current && guard < 64; guard++) {
      if (current.type === type) return current as T
      current = parentOf(current)
    }
    return undefined
  }

  const sortedNodes = Object.values(nodes).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const nodesByType = new Map<string, AnyNode[]>()
  for (const node of sortedNodes) if (!general(node)) pushTo(nodesByType, node.type, node)
  const ofType = <T extends AnyNode>(type: T['type']) => (nodesByType.get(type) ?? []) as T[]

  // ── Project, units, contexts ──────────────────────────────────────────
  // Sites are spatial containers only (their ground is not exported), so a
  // hidden Site still anchors the buildings on it.
  const sites = ofType('site')
  const buildings = ofType<BuildingNode>('building').filter((building) => !isExcluded(building))
  const levels = ofType<LevelNode>('level').filter((level) => !isExcluded(level))
  const projectSeed = sites[0]?.id ?? buildings[0]?.id ?? levels[0]?.id ?? projectName

  // IfcPerson needs an identification or a name (IdentifiablePerson rule).
  const person = step.add(
    'IFCPERSON',
    'Pascal user',
    input.author?.trim() || null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  const organization = step.add(
    'IFCORGANIZATION',
    null,
    input.organization?.trim() || 'Pascal',
    null,
    null,
    null,
  )
  const personOrg = step.add('IFCPERSONANDORGANIZATION', person, organization, null)
  const application = step.add(
    'IFCAPPLICATION',
    organization,
    '1.0',
    'Pascal Editor',
    'Pascal Editor',
  )
  model.ownerHistory = step.add(
    'IFCOWNERHISTORY',
    personOrg,
    application,
    null,
    enumValue('NOCHANGE'),
    null,
    null,
    null,
    int(Math.floor(timestamp.getTime() / 1000)),
  )
  const ownerHistory = model.ownerHistory

  const units = step.add('IFCUNITASSIGNMENT', [
    step.add('IFCSIUNIT', DERIVED, enumValue('LENGTHUNIT'), null, enumValue('METRE')),
    step.add('IFCSIUNIT', DERIVED, enumValue('AREAUNIT'), null, enumValue('SQUARE_METRE')),
    step.add('IFCSIUNIT', DERIVED, enumValue('VOLUMEUNIT'), null, enumValue('CUBIC_METRE')),
    step.add('IFCSIUNIT', DERIVED, enumValue('PLANEANGLEUNIT'), null, enumValue('RADIAN')),
  ])
  const modelContext = step.add(
    'IFCGEOMETRICREPRESENTATIONCONTEXT',
    null,
    'Model',
    int(3),
    1e-5,
    model.axis2Placement3D(IDENTITY_FRAME),
    model.direction([0, 1]),
  )
  model.bodyContext = step.add(
    'IFCGEOMETRICREPRESENTATIONSUBCONTEXT',
    'Body',
    'Model',
    DERIVED,
    DERIVED,
    DERIVED,
    DERIVED,
    modelContext,
    null,
    enumValue('MODEL_VIEW'),
    null,
  )
  model.axisContext = step.add(
    'IFCGEOMETRICREPRESENTATIONSUBCONTEXT',
    'Axis',
    'Model',
    DERIVED,
    DERIVED,
    DERIVED,
    DERIVED,
    modelContext,
    null,
    enumValue('GRAPH_VIEW'),
    null,
  )
  const project = step.add(
    'IFCPROJECT',
    model.guid(`project:${projectSeed}`),
    ownerHistory,
    projectName,
    null,
    null,
    null,
    null,
    [modelContext],
    units,
  )

  const productsByNodeId = new Map<string, StepRef[]>()
  const addressPlacements = new Map<string, StepRef>()
  /**
   * Re-emits what the importer parked in `metadata`: the source's property sets,
   * each value under its own IFC type, and element quantities (see
   * `element-properties.ts`; measures are stored in SI, the units this file
   * declares). A stored set merges into this writer's set of the same name, and
   * the writer's computed quantities replace stored members of the same name,
   * so a round trip never writes one set name twice on an object.
   */
  const storedProperties = (node: AnyNode, refs: StepRef[]) => {
    const metadata = node.metadata as
      | {
          ifcPsets?: Record<string, Record<string, { type?: unknown; value?: unknown }>>
          ifcQuantities?: Record<string, Record<string, { value?: number; kind?: string }>>
        }
      | undefined
    for (const [name, properties] of Object.entries(metadata?.ifcPsets ?? {})) {
      if (name === 'Pascal' || name.startsWith('Pset_Pascal')) continue
      const entries: Array<[string, StepValue]> = []
      for (const [propertyName, stored] of Object.entries(properties ?? {})) {
        const type = stored?.type
        const value = stored?.value
        if (typeof type !== 'string' || !/^IFC[A-Z0-9]+$/.test(type)) continue
        if (type === 'IFCLOGICAL' && typeof value !== 'boolean')
          entries.push([propertyName, typed(type, enumValue('U'))])
        else if (INTEGER_TYPES.has(type) && typeof value === 'number' && Number.isInteger(value))
          entries.push([propertyName, typed(type, int(value))])
        else if (
          (typeof value === 'number' && Number.isFinite(value)) ||
          typeof value === 'boolean' ||
          typeof value === 'string'
        )
          entries.push([propertyName, typed(type, value)])
      }
      if (entries.length === 0) {
        psetCounts.skipped++
        continue
      }
      if (model.storedPropertySet(node.id, name, entries, refs)) psetCounts.written++
      else psetCounts.skipped++
    }
    for (const [name, quantities] of Object.entries(metadata?.ifcQuantities ?? {})) {
      const list = Object.entries(quantities ?? {}).flatMap(([quantityName, quantity]) => {
        const kind = quantity?.kind
        return typeof quantity?.value === 'number' &&
          (kind === 'length' || kind === 'area' || kind === 'volume' || kind === 'count')
          ? [[quantityName, kind, quantity.value] as [string, typeof kind, number]]
          : []
      })
      if (list.length > 0) model.storedQuantitySet(node.id, name, list, refs)
    }
  }
  const suppressed = new Map<string, CeilingNode[]>()
  const ceilings = ofType<CeilingNode>('ceiling').filter((ceiling) => {
    if (!ceiling.zoneId || !roomCeilingSuppressed(ceiling, nodes)) return true
    pushTo(suppressed, ceiling.zoneId, ceiling)
    return false
  })
  const pascalIdentity = (node: AnyNode, refs: StepRef[], seed = node.id as string) => {
    if (node.type !== 'unit') {
      for (const ref of refs) pushTo(productsByNodeId, node.id, ref)
    }
    const properties: [string, StepValue][] = [
      ['NodeId', identifier(node.id)],
      ['NodeType', label(node.type)],
      ...distributionProperties(node),
      ...wallProperties(node),
      ...spaceProperties(node, suppressed.get(node.id)),
      ...structureProperties(
        node,
        'typeId' in node && node.typeId ? nodes[node.typeId] : undefined,
      ),
      ...roofProperties(node),
      ...circulationProperties(node),
    ]
    // IFC operation names describe the motion, but not where the leaves park.
    if (
      isNativeDoor(node) &&
      node.doorType === 'sliding' &&
      isOutboardSlidingStyle(node.slidingStyle)
    ) {
      if (node.mounting) properties.push(['Mounting', label(node.mounting)])
      for (const key of DOOR_PARKING_LENGTHS) {
        const value = node[key]
        if (value !== undefined) properties.push([key, typed('IFCLENGTHMEASURE', value)])
      }
    }
    model.propertySet(seed, 'Pascal', properties, refs)
    storedProperties(node, refs)
  }

  const nodeName = (node: AnyNode, fallback: string) => {
    const name = (node as { name?: unknown }).name
    return typeof name === 'string' && name.trim() ? name : fallback
  }

  const elementCounts: Record<string, number> = {}
  const countElement = (entity: string) => {
    elementCounts[entity] = (elementCounts[entity] ?? 0) + 1
  }

  // ── Spatial structure ────────────────────────────────────────────────
  const siteContexts = new Map<string, SpatialContext>()
  const siteNodes = sites.length > 0 ? sites : [undefined]
  for (const site of siteNodes) {
    const seed = site?.id ?? `site:${projectSeed}`
    const placement = model.localPlacement(null, IDENTITY_FRAME)
    const ref = step.add(
      'IFCSITE',
      model.guid(seed, site?.metadata?.globalId),
      ownerHistory,
      site ? nodeName(site, 'Site') : 'Site',
      null,
      null,
      placement,
      null,
      null,
      enumValue('ELEMENT'),
      null,
      null,
      null,
      null,
      null,
    )
    if (site) pascalIdentity(site, [ref])
    siteContexts.set(seed, {
      seed,
      ref,
      placement,
      worldToLocal: (p) => localToIfc(p),
      contained: [],
    })
  }
  const defaultSite = siteContexts.values().next().value!
  model.rel('IFCRELAGGREGATES', `project-sites:${projectSeed}`, project, [
    ...[...siteContexts.values()].map((context) => context.ref),
  ])

  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const buildingContexts = new Map<string, SpatialContext & { transform: BuildingTransform }>()
  const levelsByBuilding = new Map<string, LevelNode[]>()
  for (const level of levels) {
    const buildingId = elevations.get(level.id)?.buildingId ?? level.parentId
    const key =
      buildingId && buildings.some((building) => building.id === buildingId)
        ? buildingId
        : `building:${projectSeed}`
    pushTo(levelsByBuilding, key, level)
  }
  const buildingEntries: Array<{ key: string; node?: BuildingNode }> = buildings.map(
    (building) => ({ key: building.id, node: building }),
  )
  if (levelsByBuilding.has(`building:${projectSeed}`) || buildingEntries.length === 0) {
    buildingEntries.push({ key: `building:${projectSeed}` })
  }
  const buildingsBySite = new Map<SpatialContext, StepRef[]>()
  for (const { key, node } of buildingEntries) {
    const site =
      (node?.parentId ? siteContexts.get(node.parentId) : undefined) ??
      (node ? siteContexts.get(ancestorOfType(node, 'site')?.id ?? '') : undefined) ??
      defaultSite
    const transform: BuildingTransform = {
      position: node ? [node.position[0], node.position[1], node.position[2]] : [0, 0, 0],
      yaw: node ? (node.rotation[1] ?? 0) : 0,
    }
    const frame: PlanFrame = { origin: localToIfc(transform.position), angle: transform.yaw }
    const placement = model.localPlacement(site.placement, frame)
    const ref = step.add(
      'IFCBUILDING',
      model.guid(key, node?.metadata?.globalId),
      ownerHistory,
      node ? nodeName(node, 'Building') : 'Building',
      null,
      null,
      placement,
      null,
      null,
      enumValue('ELEMENT'),
      null,
      null,
      null,
    )
    if (node) pascalIdentity(node, [ref])
    pushTo(buildingsBySite, site, ref)
    buildingContexts.set(key, {
      seed: key,
      ref,
      placement,
      transform,
      worldToLocal: buildingWorldToLocal(transform, 0),
      contained: [],
    })
  }
  for (const [site, refs] of buildingsBySite) {
    model.rel('IFCRELAGGREGATES', `aggregates:${site.seed}`, site.ref, refs)
  }

  // Grid axes share the building frame; showOnLevels restricts plans, never export.
  for (const [buildingId, building] of buildingContexts) {
    const axes = ofType<StructuralGridNode>('structural-grid').filter(
      (axis) => axis.parentId === buildingId && !isExcluded(axis),
    )
    const valid = axes.filter((axis) => {
      if (Math.hypot(axis.end[0] - axis.start[0], axis.end[1] - axis.start[1]) >= 1e-9) return true
      skipped.push({ nodeId: axis.id, type: axis.type, reason: 'degenerate' })
      return false
    })
    if (!valid.length) continue
    // Group axes by direction: IFC rows U, V and W each hold parallel axes.
    const rows: { direction: [number, number]; axes: StructuralGridNode[] }[] = []
    for (const axis of valid) {
      const d = axisDatum(axis).d
      const row = rows.find(
        ({ direction }) => Math.abs(direction[0] * d[1] - direction[1] * d[0]) < 1e-9,
      )
      if (row) row.axes.push(axis)
      else rows.push({ direction: [d[0], d[1]], axes: [axis] })
    }
    const [u = [], v = [], w = []] = rows.map((row) => row.axes)
    for (const row of rows.slice(3))
      for (const axis of row.axes)
        skipped.push({ nodeId: axis.id, type: axis.type, reason: 'extra-direction' })
    // IFC requires two nonempty, nonparallel axis lists; never invent a missing datum.
    if (!v.length) {
      for (const axis of valid)
        skipped.push({ nodeId: axis.id, type: axis.type, reason: 'incomplete-grid' })
      continue
    }
    const curves: StepRef[] = []
    const emitAxis = (axis: StructuralGridNode) => {
      const curve = model.polyline2([planToIfc(...axis.start), planToIfc(...axis.end)], false)
      curves.push(curve)
      return step.add('IFCGRIDAXIS', axis.label, curve, bool(true))
    }
    const uAxes = u.map(emitAxis),
      vAxes = v.map(emitAxis),
      wAxes = w.length ? w.map(emitAxis) : null
    const representation = step.add(
      'IFCSHAPEREPRESENTATION',
      model.axisContext,
      'Axis',
      'GeometricCurveSet',
      [step.add('IFCGEOMETRICCURVESET', curves)],
    )
    const ref = step.add(
      'IFCGRID',
      model.guid(`grid:${buildingId}`),
      ownerHistory,
      'Structural grid',
      null,
      null,
      model.localPlacement(building.placement, IDENTITY_FRAME),
      model.shape([representation]),
      uAxes,
      vAxes,
      wAxes,
      null,
    )
    building.contained.push(ref)
    countElement('IFCGRID')
    for (const axis of [...u, ...v, ...w]) productsByNodeId.set(axis.id, [ref])
  }

  const storeyContexts = new Map<string, SpatialContext>()
  const lowestLevelByBuilding = new Map<string, string>()
  for (const [buildingKey, buildingLevels] of levelsByBuilding) {
    const building = buildingContexts.get(buildingKey)!
    const ordered = [...buildingLevels].sort(
      (a, b) =>
        (elevations.get(a.id)?.baseY ?? 0) - (elevations.get(b.id)?.baseY ?? 0) ||
        a.level - b.level,
    )
    if (ordered[0]) lowestLevelByBuilding.set(buildingKey, ordered[0].id)
    const storeyRefs: StepRef[] = []
    for (const level of ordered) {
      const elevation = elevations.get(level.id)
      const baseY = elevation?.baseY ?? 0
      const placement = model.localPlacement(building.placement, {
        origin: [0, 0, baseY],
        angle: 0,
      })
      const ref = step.add(
        'IFCBUILDINGSTOREY',
        model.guid(level.id, level.metadata?.globalId),
        ownerHistory,
        nodeName(level, `Level ${level.level}`),
        null,
        null,
        placement,
        null,
        null,
        enumValue('ELEMENT'),
        baseY,
      )
      storeyRefs.push(ref)
      pascalIdentity(level, [ref])
      if (elevation) {
        model.lengthQuantities(
          level.id,
          'Qto_BuildingStoreyBaseQuantities',
          [['GrossHeight', elevation.height]],
          [ref],
        )
      }
      storeyContexts.set(level.id, {
        seed: level.id,
        ref,
        placement,
        worldToLocal: buildingWorldToLocal(building.transform, baseY),
        contained: [],
        levelId: level.id,
      })
    }
    if (storeyRefs.length > 0) {
      model.rel('IFCRELAGGREGATES', `aggregates:${buildingKey}`, building.ref, storeyRefs)
    }
  }

  const contextFor = (node: AnyNode): SpatialContext => {
    let current: AnyNode | undefined = parentOf(node)
    for (let guard = 0; current && guard < 64; guard++) {
      if (current.type === 'level') {
        const storey = storeyContexts.get(current.id)
        if (storey) return storey
      }
      if (current.type === 'building') {
        const building = buildingContexts.get(current.id)
        if (building) return building
      }
      if (current.type === 'site') {
        const site = siteContexts.get(current.id)
        if (site) return site
      }
      current = parentOf(current)
    }
    return defaultSite
  }

  // ── Element helpers ──────────────────────────────────────────────────
  const emitElement = (
    cls: ElementClass,
    seed: string,
    node: AnyNode | undefined,
    name: string,
    placement: StepRef,
    representation: StepRef | null,
  ): StepRef => {
    const ref = step.add(
      cls.entity,
      model.guid(seed, node?.metadata?.globalId),
      ownerHistory,
      name,
      null,
      cls.objectType ?? null,
      placement,
      representation,
      ...cls.tail(
        node && isElementNode(node) && 'mark' in node && typeof node.mark === 'string'
          ? node.mark
          : (node?.id ?? seed),
        node,
      ),
    )
    countElement(cls.entity)
    if (node) {
      pascalIdentity(node, [ref])
      if (isNativeConstruction(node))
        addressPlacements.set(elementSeed({ nodeId: node.id }), placement)
    }
    return ref
  }

  const colorOf = (part: IfcMeshPart): IfcColor | undefined =>
    part.color ? { rgb: part.color, opacity: part.opacity ?? 1 } : undefined

  /** Mesh parts mapped into `toLocal`'s frame, dropping parts with fewer than three vertices. */
  const localTriangleSets = (
    parts: readonly IfcMeshPart[],
    toLocal: (p: Vec3) => Vec3,
  ): TriangleSet[] => {
    const flipWinding = affineDeterminant(toLocal) < 0
    return parts.flatMap((part) => {
      const count = Math.floor(part.positions.length / 3)
      if (count < 3) return []
      const positions = new Float64Array(count * 3)
      for (let i = 0; i < count; i++) {
        const local = toLocal([
          part.positions[i * 3]!,
          part.positions[i * 3 + 1]!,
          part.positions[i * 3 + 2]!,
        ])
        positions[i * 3] = local[0]
        positions[i * 3 + 1] = local[1]
        positions[i * 3 + 2] = local[2]
      }
      let indices: ArrayLike<number> = part.indices ?? []
      if (flipWinding) {
        if (indices.length > 0) {
          const flipped = new Uint32Array(indices.length)
          for (let i = 0; i < indices.length; i++) flipped[i] = indices[i]!
          for (let i = 0; i + 2 < indices.length; i += 3) {
            flipped[i + 1] = indices[i + 2]!
            flipped[i + 2] = indices[i + 1]!
          }
          indices = flipped
        } else {
          const triVertices = Math.floor(count / 3) * 3
          const flipped = new Uint32Array(triVertices)
          for (let i = 0; i < triVertices; i += 3) {
            flipped[i] = i
            flipped[i + 1] = i + 2
            flipped[i + 2] = i + 1
          }
          indices = flipped
        }
      }
      return [{ positions, indices, color: colorOf(part) }]
    })
  }

  const appearanceFromProps = (
    props: { color?: unknown; opacity?: unknown; transparent?: unknown } | undefined,
  ): { color?: string; opacity: number } | undefined => {
    if (!props) return undefined
    const rawColor = props.color
    const color =
      typeof rawColor === 'string'
        ? rawColor
        : typeof rawColor === 'number' && Number.isFinite(rawColor)
          ? `#${(Math.trunc(rawColor) & 0xffffff).toString(16).padStart(6, '0')}`
          : undefined
    const opacity =
      props.transparent === true && typeof props.opacity === 'number' ? props.opacity : 1
    return { color, opacity }
  }

  const slotAppearance = (slot: MaterialSlotDescriptor | undefined) => {
    if (!slot) return undefined
    for (const ref of [slot.materialRef, slot.fallbackRef]) {
      if (!ref) continue
      if (hexToRgb(ref)) return { color: ref, opacity: 1 }
      if (ref.startsWith('scene:')) {
        const sceneMat = input.materials?.[ref.slice(6)]?.material
        if (sceneMat) return appearanceFromProps(resolveMaterial(sceneMat))
      }
      const library = getMaterialPresetByRef(ref)?.mapProperties
      if (library) return appearanceFromProps(library)
    }
    const presetProps = getMaterialPresetByRef(slot.presetRef)?.mapProperties
    if (presetProps) {
      return appearanceFromProps(
        slot.variant === 'opaque-preset'
          ? { ...presetProps, transparent: false, opacity: 1 }
          : presetProps,
      )
    }
    if (slot.material) return appearanceFromProps(resolveMaterial(slot.material))
    if (slot.shader === 'glass') return { color: '#e0f2fe', opacity: 0.35 }
    if (!slot.defaultRef && (slot.shader === 'default' || !slot.default) && slot.surfaceRole) {
      const roleColor = SURFACE_ROLE_COLORS[slot.surfaceRole]
      if (roleColor) {
        return {
          color: roleColor,
          opacity: slot.surfaceRole === 'glazing' || slot.surfaceRole === 'glass' ? 0.25 : 1,
        }
      }
    }
    if (slot.defaultRef) {
      const defaultPreset = getMaterialPresetByRef(slot.defaultRef)?.mapProperties
      if (defaultPreset) return appearanceFromProps(defaultPreset)
      if (hexToRgb(slot.defaultRef)) return { color: slot.defaultRef, opacity: 1 }
    }
    if (slot.default || slot.parameters) {
      return appearanceFromProps({
        ...slot.default,
        ...(slot.parameters as
          | { color?: unknown; opacity?: unknown; transparent?: unknown }
          | undefined),
      })
    }
    return undefined
  }

  const plainCache = new Map<string, PlainGeometryResult | undefined>()
  const plainFor = (node: AnyNode) => {
    if (!plainCache.has(node.id))
      plainCache.set(node.id, input.buildGeometry?.(node, { individualParts: true }))
    return plainCache.get(node.id)
  }

  const proceduralEvalCache = new Map<string, Evaluation>()
  const proceduralEvalFor = (node: Parameters<typeof proceduralLocalPose>[0]) => {
    let evaluation = proceduralEvalCache.get(node.id)
    if (!evaluation) {
      evaluation = evaluateRecipe(node.recipe, node.parameters)
      proceduralEvalCache.set(node.id, evaluation)
    }
    return evaluation
  }

  const affineStep = (
    position: readonly number[],
    rotation: number | readonly number[] = [0, 0, 0],
    scale: readonly number[] = [1, 1, 1],
  ): ((p: Vec3) => Vec3) => {
    const rotate = eulerXYZ(typeof rotation === 'number' ? [0, rotation, 0] : rotation)
    const sx = scale[0] ?? 1,
      sy = scale[1] ?? 1,
      sz = scale[2] ?? 1
    const px = position[0] ?? 0,
      py = position[1] ?? 0,
      pz = position[2] ?? 0
    return ([x, y, z]) => {
      const rotated = rotate([x * sx, y * sy, z * sz])
      return [rotated[0] + px, rotated[1] + py, rotated[2] + pz]
    }
  }

  /** Transform chain from `node`-local Pascal space into storey-local Pascal space, matching the viewer. */
  const transformsFor = (node: AnyNode): Array<(p: Vec3) => Vec3> => {
    const steps: Array<(p: Vec3) => Vec3> = []
    if ((isNativeDoor(node) || isNativeWindow(node)) && isScriptedNode(node)) {
      const [, scriptedHeight] = scriptedSize(node.source.manifest)
      steps.push(affineStep([0, -scriptedHeight / 2, 0]))
    }
    let current: AnyNode | undefined = node
    for (
      let guard = 0;
      current && guard < 64 && !['level', 'building', 'site'].includes(current.type);
      guard++
    ) {
      let parent: AnyNode | undefined
      if (isNativeWindow(current) && current.dormerId) {
        parent = nodes[current.dormerId] ?? parentOf(current)
      } else if ((isNativeDoor(current) || isNativeWindow(current)) && current.roofSegmentId) {
        parent = nodes[current.roofSegmentId]
      } else if ((isNativeDoor(current) || isNativeWindow(current)) && current.wallId) {
        parent = nodes[current.wallId] ?? parentOf(current)
      } else if (isProceduralItem(current) && current.wallId) {
        parent = nodes[current.wallId] ?? parentOf(current)
      } else if (current.type === 'downspout') {
        const { gutterId } = downspoutMount(current)
        const gutter: AnyNode | undefined = gutterId ? nodes[gutterId] : undefined
        const segId: string | undefined =
          gutter && 'roofSegmentId' in gutter && typeof gutter.roofSegmentId === 'string'
            ? gutter.roofSegmentId
            : undefined
        parent = (segId ? nodes[segId] : undefined) ?? parentOf(current)
      } else if (
        'roofSegmentId' in current &&
        typeof current.roofSegmentId === 'string' &&
        current.roofSegmentId
      ) {
        parent = nodes[current.roofSegmentId] ?? parentOf(current)
      } else {
        parent = parentOf(current)
      }

      if (isNativeWall(current)) {
        const wall = current as WallNode
        const support = wallSupportForNodes(wall, nodes)
        const angle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
        // The resolved support already includes the wall's vertical offset.
        steps.push(affineStep([wall.start[0], support.elevation, wall.start[1]], [0, -angle, 0]))
      } else if (current.type === 'ceiling') {
        const ceiling = current as CeilingNode
        steps.push(affineStep([0, resolveCeilingHeight(ceiling, nodes) - CEILING_DRAW_OFFSET, 0]))
      } else if (isProceduralItem(current)) {
        let pose: { position: readonly number[]; rotation: readonly number[] } = {
          position: current.position,
          rotation: current.rotation,
        }
        try {
          pose = proceduralLocalPose(current, nodes)
        } catch {
          // Missing host or mounting reference falls back to stored pose.
        }
        steps.push(affineStep(pose.position, pose.rotation))
      } else if ((isNativeDoor(current) || isNativeWindow(current)) && isNativeWall(parent)) {
        const placement = getOpeningWallPlacement(parent as WallNode, current, nodes)
        steps.push(affineStep(placement.position, placement.rotation))
      } else {
        const placed = current as unknown as {
          position?: readonly number[]
          rotation?: number | readonly number[]
          scale?: readonly number[]
        }
        // ItemRenderer scales only the item's own model, not hosted children.
        const scale = current === node || current.type !== 'item' ? placed.scale : undefined
        steps.push(affineStep(placed.position ?? [0, 0, 0], placed.rotation ?? [0, 0, 0], scale))
      }

      if (parent && isProceduralItem(parent)) {
        const surfaceId = parent.attachments?.[current.id]
        if (surfaceId !== undefined) {
          const surface = proceduralEvalFor(parent).surfaces.find((s) => s.id === surfaceId)
          if (surface) steps.push(affineStep(surface.position, surface.rotation))
        }
      } else if (parent?.type === 'roof-segment' && 'roofFace' in current && current.roofFace) {
        const face = getRoofWallFaceFrame(parent, current.roofFace)
        steps.push(affineStep(face.origin, [0, face.yaw, 0]))
      } else if (parent?.type === 'dormer' && isNativeWindow(current)) {
        const face = getDormerWallFaceFrame(parent, current.dormerFace ?? 'front')
        steps.push(affineStep(face.origin, [0, face.yaw, 0]))
      } else if (parent?.type === 'block' && current.type === 'item' && current.blockFaceId) {
        const face = getBlockFaceFrame(parent.topology, current.blockFaceId)
        if (face) {
          const { origin, xAxis, yAxis, normal } = face
          steps.push(([x, y, z]) => [
            origin[0] + x * xAxis[0] + y * yAxis[0] + z * normal[0],
            origin[1] + x * xAxis[1] + y * yAxis[1] + z * normal[1],
            origin[2] + x * xAxis[2] + y * yAxis[2] + z * normal[2],
          ])
        }
      }

      current = parent
    }
    return steps
  }

  /** Rendered geometry, then plain builders, then an imported mesh's own primitives. */
  const partsFor = (
    node: AnyNode,
    context: SpatialContext,
    include?: (part: PlainMeshPart) => boolean,
    toTarget: (ifcPoint: Vec3) => Vec3 = (p) => p,
  ): TriangleSet[] => {
    const rendered = meshes.get(node.id)
    // An explicit role/owner filter requests plain parts, including when only
    // the parent stair has rendered meshes and a child needs the builder fallback.
    if (!include && rendered && rendered.length > 0)
      return localTriangleSets(rendered, (p) => toTarget(context.worldToLocal(p)))
    const plain = plainFor(node)
    if (plain) {
      const slots = new Map(plain.materialSlots.map((slot) => [slot.slotId, slot]))
      const groups = new Map((plain.groups ?? []).map((group) => [group.id, group]))
      const groupVisible = (id: string | undefined): boolean => {
        let current = id
        for (let guard = 0; current && guard < 64; guard++) {
          const group = groups.get(current)
          if (!group) break
          if (group.visible === false) return false
          current = group.parentId
        }
        return true
      }
      const isHiddenSlot = (slot: MaterialSlotDescriptor | undefined): boolean =>
        slot?.parameters?.colorWrite === false || slot?.parameters?.visible === false
      const transforms = transformsFor(node)
      return plain.parts
        .filter((part) => {
          if (part.visible === false) return false
          if (!groupVisible(part.parentId)) return false
          if (isHiddenSlot(slots.get(part.materialSlot))) return false
          return !include || include(part)
        })
        .flatMap((part) => {
          const count = part.instanceMatrices ? part.instanceMatrices.length / 16 : 1
          return Array.from({ length: count }, (_, instance) => {
            const slot = slots.get(part.materialSlot)
            const { color, opacity } = slotAppearance(slot) ?? {}
            const matrix = part.localMatrix
            return localTriangleSets(
              [
                {
                  positions: part.positions,
                  indices: part.indices,
                  color: color ? hexToRgb(color) : undefined,
                  opacity,
                },
              ],
              (point) => {
                let [x, y, z] = point
                const im = part.instanceMatrices
                if (im) {
                  const i = instance * 16
                  const ix = im[i] * x + im[i + 4] * y + im[i + 8] * z + im[i + 12]
                  const iy = im[i + 1] * x + im[i + 5] * y + im[i + 9] * z + im[i + 13]
                  z = im[i + 2] * x + im[i + 6] * y + im[i + 10] * z + im[i + 14]
                  x = ix
                  y = iy
                }
                let p: Vec3 = matrix
                  ? [
                      matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
                      matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
                      matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14],
                    ]
                  : [x, y, z]
                for (const stepTransform of transforms) p = stepTransform(p)
                return toTarget(localToIfc(p))
              },
            )
          }).flat()
        })
    }
    if (node.type !== 'imported-mesh') return []
    const imported = node as ImportedMeshNode
    const rotate = eulerXYZ(imported.rotation ?? [0, 0, 0])
    const [px, py, pz] = imported.position ?? [0, 0, 0]
    return localTriangleSets(
      imported.primitives.map((primitive) => ({
        positions: primitive.positions,
        indices: primitive.indices,
        color: hexToRgb(primitive.color),
        opacity: primitive.opacity,
      })),
      (p) => {
        const r = rotate(p)
        return localToIfc([r[0] + px, r[1] + py, r[2] + pz])
      },
    )
  }

  /** Re-base triangle sets on their footprint centre so each element's origin sits at its geometry. */
  const recentre = (sets: TriangleSet[]): { frame: PlanFrame; sets: TriangleSet[] } => {
    let minX = Infinity
    let minY = Infinity
    let minZ = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const set of sets) {
      for (let i = 0; i + 2 < set.positions.length; i += 3) {
        minX = Math.min(minX, set.positions[i]!)
        maxX = Math.max(maxX, set.positions[i]!)
        minY = Math.min(minY, set.positions[i + 1]!)
        maxY = Math.max(maxY, set.positions[i + 1]!)
        minZ = Math.min(minZ, set.positions[i + 2]!)
      }
    }
    const origin: Vec3 = [(minX + maxX) / 2, (minY + maxY) / 2, minZ]
    return {
      frame: { origin, angle: 0 },
      sets: sets.map((set) => {
        const positions = Float64Array.from(set.positions)
        for (let i = 0; i + 2 < positions.length; i += 3) {
          positions[i] = positions[i]! - origin[0]
          positions[i + 1] = positions[i + 1]! - origin[1]
          positions[i + 2] = positions[i + 2]! - origin[2]
        }
        return { ...set, positions }
      }),
    }
  }

  const tessellatedShape = (sets: TriangleSet[], axis?: StepRef): StepRef | null => {
    const items = sets.flatMap((set) => {
      const item = model.triangulatedFaceSet(set)
      return item ? [item] : []
    })
    return items.length > 0
      ? model.shape([...(axis ? [axis] : []), model.bodyRepresentation('Tessellation', items)])
      : null
  }

  /** Emit a tessellated element placed in `relativeTo`; returns null if it has no triangles. */
  const emitMeshElement = (
    cls: ElementClass,
    node: AnyNode,
    sets: TriangleSet[],
    relativeTo: StepRef,
    seed = node.id as string,
  ): StepRef | null => {
    if (sets.length === 0) return null
    const { frame, sets: local } = recentre(sets)
    const shape = tessellatedShape(local)
    if (!shape) return null
    return emitElement(
      cls,
      seed,
      seed === node.id ? node : { ...node, metadata: { ...node.metadata, globalId: undefined } },
      nodeName(node, cls.entity),
      model.localPlacement(relativeTo, frame),
      shape,
    )
  }

  const toIfc = (ring: readonly (readonly [number, number])[]) =>
    cleanRing(ring.map(([x, z]) => planToIfc(x, z)))

  /**
   * Plan area of `outer` minus its cutouts, as IFC plan regions. Pascal
   * cutouts may cross the boundary or overlap one another; IFC inner curves
   * must be enclosed and disjoint, so the area is normalised with booleans.
   */
  const areaRegions = (
    outer: readonly (readonly [number, number])[],
    holes: readonly (readonly (readonly [number, number])[])[],
  ): Array<{ outer: Vec2[]; holes: Vec2[][] }> => {
    const cutouts = holes.filter((hole) => hole.length >= 3)
    if (cutouts.length === 0) {
      const ring = toIfc(outer)
      return ring.length > 0 ? [{ outer: ring, holes: [] }] : []
    }
    const asRing = (ring: readonly (readonly [number, number])[]) =>
      ring.map(([x, z]) => [x, z] as [number, number])
    return difference(asRing(outer), union(cutouts.map(asRing))).flatMap((region) => {
      const ring = toIfc(region.outer)
      if (ring.length === 0) return []
      return [{ outer: ring, holes: region.holes.map(toIfc).filter((hole) => hole.length > 0) }]
    })
  }

  const regionSolids = (
    regions: Array<{ outer: Vec2[]; holes: Vec2[][] }>,
    bottom: number,
    depth: number,
  ) =>
    regions.map((region) =>
      model.extrusion(model.polygonProfile(region.outer, region.holes), bottom, depth),
    )

  // Use gross profiles for swept hosts. The actual cut is the related opening,
  // so readers never have to infer it from a notch or subtract an inner ring twice.
  const emitPlanVoids = (
    ref: StepRef,
    host: SlabNode | CeilingNode,
    placement: StepRef,
    holes: [number, number][][],
    bottom: number,
    depth: number,
  ) => {
    if (depth <= 0) return
    for (const [index, hole] of holes.entries()) {
      const solids = regionSolids(areaRegions(hole, []), 0, depth)
      if (!solids.length) continue
      const seed = host.id + ':void:' + index
      const opening = step.add(
        'IFCOPENINGELEMENT',
        model.guid(seed),
        ownerHistory,
        'Opening',
        null,
        null,
        model.localPlacement(placement, { origin: [0, 0, bottom], angle: 0 }),
        model.shape([model.bodyRepresentation('SweptSolid', solids)]),
        seed,
        enumValue('OPENING'),
      )
      countElement('IFCOPENINGELEMENT')
      model.rel('IFCRELVOIDSELEMENT', seed + ':voids', ref, opening)
      const owner = nodes[host.holeMetadata?.[index]?.openingId ?? '']
      if (isShaft(owner))
        model.propertySet(
          seed,
          'Pascal',
          [
            ['NodeId', identifier(owner.id)],
            ['NodeType', label(owner.type)],
            ['Base', text(JSON.stringify(owner.base))],
            ['Top', text(JSON.stringify(owner.top))],
            ['Outline', text(JSON.stringify(owner.polygon))],
          ],
          [opening],
        )
    }
  }
  const hostWallIsExternal = (wall: WallNode | undefined) => {
    if (!wall) return undefined
    const sides = [wall.frontSide, wall.backSide]
    if (sides.includes('exterior')) return true
    if (sides.every((side) => side === 'interior')) return false
    return undefined
  }

  const spaceByZoneId = new Map<string, StepRef>()
  const handled = new Set<string>()

  // ── Walls, openings, doors, windows ──────────────────────────────────
  const openingsByWall = new Map<string, Array<DoorNode | WindowNode>>()
  for (const opening of [...ofType<DoorNode>('door'), ...ofType<WindowNode>('window')]) {
    if (isExcluded(opening)) continue
    if (opening.roofSegmentId) continue
    const hostId = opening.wallId ?? opening.parentId
    const host = hostId ? nodes[hostId] : undefined
    if (!isNativeWall(host) || isExcluded(host)) continue
    pushTo(openingsByWall, host.id, opening)
  }

  const layerUsages = new Map<string, { usage: StepRef; walls: StepRef[] }>()
  const wallMaterial = step.add('IFCMATERIAL', 'Wall', null, null)

  /**
   * The wall's assembly as IFC layers, ordered from Pascal's front face (+n),
   * which is where an AXIS2/POSITIVE usage starting at -faces.a begins. Null
   * when the wall has no assembly or its layers don't add up to the body.
   */
  const wallAssemblyLayers = (wall: WallNode, thickness: number) => {
    const assembly = wall.assembly
    if (!assembly?.layers.length) return null
    const sum = assembly.layers.reduce((total, layer) => total + layer.thickness, 0)
    if (Math.abs(sum - thickness) > 1e-4) return null
    // Layers run from the front face unless the stack starts at the exterior
    // and the exterior is the back face.
    const startsAtBack =
      assembly.face === 'exterior' && (resolveWallExteriorSide(wall) ?? -1) === -1
    const layers = startsAtBack ? [...assembly.layers].reverse() : assembly.layers
    const preset = getWallAssemblyPreset(assembly.presetId)
    return {
      name: preset?.label ?? null,
      layers: layers.filter((layer) => layer.thickness > 0),
    }
  }

  const wallsByLevel = new Map<string, WallNode[]>()
  for (const wall of ofType<WallNode>('wall'))
    if (wall.parentId) pushTo(wallsByLevel, wall.parentId, wall)
  const slabsByLevel = new Map<string, SlabNode[]>()
  for (const slab of ofType<SlabNode>('slab'))
    if (slab.parentId) pushTo(slabsByLevel, slab.parentId, slab)

  const referencedWalls = new Map<string, StepRef[]>()
  for (const [levelId, storey] of storeyContexts) {
    const levelWalls = wallsByLevel.get(levelId) ?? []
    if (levelWalls.length === 0) continue
    const parent = nodes[levelId]
    const order = new Map<string, number>(
      (parent?.type === 'level' ? parent.children : []).map((id, i) => [id, i]),
    )
    levelWalls.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
    const miters = calculateWallMiters(levelWalls)
    for (const wall of levelWalls) {
      if (isExcluded(wall)) continue
      handled.add(wall.id)
      const startPlan = planToIfc(wall.start[0], wall.start[1])
      const endPlan = planToIfc(wall.end[0], wall.end[1])
      const chord = Math.hypot(endPlan[0] - startPlan[0], endPlan[1] - startPlan[1])
      const support = wallSupportForNodes(wall, nodes)
      const base = support.elevation
      // `storey` keeps the storey plane even when a slab on the level above
      // covers it; `attach` lets that slab shorten the wall (core's rule). The
      // plane is the level's effective height, its default when none is stored.
      const authoredStoreyHeight =
        (nodes[levelId] as { height?: number } | undefined)?.height ?? null
      const storeyPlane = elevations.get(levelId)?.height ?? DEFAULT_LEVEL_HEIGHT
      const line =
        wallTop === 'storey' && !wall.top
          ? resolveWallTopLine(wall, storeyPlane, base, authoredStoreyHeight)
          : getWallTopLine(wall, levelId, nodes as Record<AnyNodeId, AnyNode>, base)
      const top = base + highestWallTop(line)
      const cells = wallBaseCells(wall, support, top)
      if (chord < 1e-6 || cells.every((cell) => top - cell.bottom <= 1e-4)) {
        skipped.push({ nodeId: wall.id, type: wall.type, reason: 'degenerate' })
        continue
      }
      const frame: PlanFrame = {
        origin: [startPlan[0], startPlan[1], base],
        angle: Math.atan2(endPlan[1] - startPlan[1], endPlan[0] - startPlan[0]),
      }
      const toWallLocal = (x: number, z: number): Vec2 => {
        const [ix, iy] = planToIfc(x, z)
        const local = frameToLocal(frame, [ix, iy, 0])
        return [local[0], local[1]]
      }
      const axisPoints = isCurvedWall(wall)
        ? sampleWallCenterline(wall, 24).map((p) => toWallLocal(p.x, p.y))
        : [[0, 0] as Vec2, [chord, 0] as Vec2]
      const thickness = wall.thickness ?? DEFAULT_WALL_THICKNESS
      const faces = getWallFaceOffsets(wall)
      // `none` skips the junction miter: the footprint is the profile rectangle
      // from axis end to axis end, so walls meet as the source drew them.
      const planFootprint = getWallPlanFootprint(
        wall,
        junctionTrim === 'none' ? { junctionData: new Map(), junctions: new Map() } : miters,
      ).map((p): [number, number] => [p.x, p.y])
      let footprint = cleanRing(planFootprint.map(([x, z]) => toWallLocal(x, z)))
      if (footprint.length === 0) {
        footprint = [
          [0, -faces.a],
          [chord, -faces.a],
          [chord, -faces.b],
          [0, -faces.b],
        ]
      }
      // A stepped base (runs on different supports, or faces on different floors) becomes one prism
      // per run, and a top that turns (under a gable, say) one per piece, each clipped from the
      // footprint. A piece rises to its higher end and the plane through both cuts it down.
      const pieces = line.slice(1).map((to, i) => [line[i]!, to] as const)
      const rises = pieces.filter(([from, to]) => Math.abs(to.height - from.height) > 1e-6).length
      const body = !rises ? 'SweptSolid' : rises === pieces.length ? 'Clipping' : 'SolidModel'
      const regions =
        cells.length === 1
          ? [{ outer: planFootprint, ring: footprint, bottom: cells[0]!.bottom }]
          : cells.flatMap((cell) =>
              intersection(planFootprint, wallCellBand(wall, cell)).map(({ outer }) => ({
                outer,
                ring: cleanRing(outer.map(([x, z]) => toWallLocal(x, z))),
                bottom: cell.bottom,
              })),
            )
      const solids = regions.flatMap(({ outer, ring, bottom }) =>
        pieces.flatMap(([from, to]) => {
          const height = Math.max(from.height, to.height)
          if (base + height - bottom <= 1e-4) return []
          const rings =
            pieces.length === 1
              ? [ring]
              : intersection(outer, chordBand(wall, from.t, to.t)).map((part) =>
                  cleanRing(part.outer.map(([x, z]) => toWallLocal(x, z))),
                )
          return rings.flatMap((ring) => {
            if (ring.length === 0) return []
            const prism = model.extrusion(
              model.polygonProfile(ring),
              bottom - base,
              base + height - bottom,
            )
            const rise = to.height - from.height
            return Math.abs(rise) > 1e-6
              ? model.clipAboveSlope(
                  prism,
                  [from.t * chord, 0, from.height],
                  rise / ((to.t - from.t) * chord),
                )
              : prism
          })
        }),
      )
      const isMeshWall = wall.wallType === 'curtain' || wall.wallType === 'railing'
      const meshWallSets = isMeshWall
        ? partsFor(wall, storey, undefined, (p) => frameToLocal(frame, p))
        : []
      const wallPlacement = model.localPlacement(storey.placement, frame)
      const isExternal = hostWallIsExternal(wall)
      let wallRef: StepRef

      if (isMeshWall && meshWallSets.length > 0) {
        const meshCls =
          wall.wallType === 'curtain'
            ? { entity: 'IFCCURTAINWALL', tail: (tag: string) => [tag, enumValue('NOTDEFINED')] }
            : { entity: 'IFCRAILING', tail: (tag: string) => [tag, enumValue('GUARDRAIL')] }
        const shape = tessellatedShape(
          meshWallSets,
          model.axisRepresentation(model.polyline2(axisPoints, false)),
        )
        if (!shape) {
          skipped.push({ nodeId: wall.id, type: wall.type, reason: 'no-geometry' })
          continue
        }
        wallRef = emitElement(
          meshCls,
          wall.id,
          wall,
          nodeName(wall, meshCls.entity),
          wallPlacement,
          shape,
        )
        storey.contained.push(wallRef)
      } else {
        const shape = model.shape([
          model.axisRepresentation(model.polyline2(axisPoints, false)),
          model.bodyRepresentation(body, solids),
        ])
        wallRef = emitElement(
          { entity: 'IFCWALL', tail: (tag) => [tag, enumValue('STANDARD')] },
          wall.id,
          wall,
          nodeName(wall, 'Wall'),
          wallPlacement,
          shape,
        )
        storey.contained.push(wallRef)
        model.propertySet(
          wall.id,
          'Pset_WallCommon',
          [['IsExternal', isExternal === undefined ? null : bool(isExternal)]],
          [wallRef],
        )

        // Pascal's body spans [b, a] along its left normal; that normal is
        // IFC -Y in the wall frame, so the first layer starts at -a.
        const offset = -faces.a
        const stack = wallAssemblyLayers(wall, thickness)
        const stackKey = stack
          ? stack.layers
              .map(
                (l) =>
                  `${l.id}:${l.role}:${l.material ?? ''}:${l.thickness.toFixed(6)}:${l.core ? 1 : 0}`,
              )
              .join(',')
          : 'core'
        const usageKey = `${thickness.toFixed(6)}|${offset.toFixed(6)}|${stackKey}`
        let usage = layerUsages.get(usageKey)
        if (!usage) {
          const layerSet = stack
            ? materialLayers(model, stack.layers, stack.name)
            : step.add(
                'IFCMATERIALLAYERSET',
                [
                  step.add(
                    'IFCMATERIALLAYER',
                    wallMaterial,
                    thickness,
                    null,
                    'Core',
                    null,
                    null,
                    null,
                  ),
                ],
                `Wall ${Math.round(thickness * 1000)} mm`,
                null,
              )
          usage = {
            usage: step.add(
              'IFCMATERIALLAYERSETUSAGE',
              layerSet,
              enumValue('AXIS2'),
              enumValue('POSITIVE'),
              offset,
              null,
            ),
            walls: [],
          }
          layerUsages.set(usageKey, usage)
        }
        usage.walls.push(wallRef)
      }

      for (const crossed of verticalLevelIndexes(nodes).members.get(wall.id)?.crossed ?? []) {
        if (storeyContexts.has(crossed)) pushTo(referencedWalls, crossed, wallRef)
      }
      const wallLength = getWallCurveLength(wall)
      const bodyOffset = getWallBodyCenterOffset(wall)
      for (const opening of openingsByWall.get(wall.id) ?? []) {
        handled.add(opening.id)
        let cut: ReturnType<typeof getOpeningWallCut> | null = null
        try {
          cut = getOpeningWallCut(wall, opening, nodes, support)
        } catch {
          cut = null
        }
        const datum = cut?.datum ?? base
        const nominalBottom = datum + opening.position[1] - opening.height / 2
        const t = wallLength > 0 ? Math.max(0, Math.min(1, opening.position[0] / wallLength)) : 0
        const curve = getWallCurveFrameAt(wall, t)
        const center = planToIfc(
          curve.point.x + curve.normal.x * bodyOffset,
          curve.point.y + curve.normal.y * bodyOffset,
        )
        const openingFrame: PlanFrame = {
          origin: [center[0], center[1], nominalBottom],
          angle: Math.atan2(-curve.tangent.y, curve.tangent.x),
        }
        const cutBottom = (cut?.bottom ?? nominalBottom) - nominalBottom
        const openingSize = getDoorOpeningSize(opening)
        const cutDepth =
          (cut?.top ?? nominalBottom + openingSize.height) - (cut?.bottom ?? nominalBottom)
        const cutOffset = isCurvedWall(wall)
          ? 0
          : openingSize.leafOffsetX * openingHostFacing(opening)
        let openingRef: StepRef | null = null
        let openingPlacement: StepRef | null = null
        if (cutDepth > 1e-4 && openingSize.width > 1e-4) {
          let profile: StepRef
          const band =
            isCurvedWall(wall) && cut
              ? cleanRing(
                  cut.band.map(([x, z]) => {
                    const [ix, iy] = planToIfc(x, z)
                    const local = frameToLocal(openingFrame, [ix, iy, 0])
                    return [local[0], local[1]] as Vec2
                  }),
                )
              : []
          if (band.length > 0) profile = model.polygonProfile(band)
          else profile = model.rectangleProfile(openingSize.width, thickness + 0.2)
          const cutFrame: PlanFrame = {
            ...openingFrame,
            origin: [
              openingFrame.origin[0] - cutOffset * curve.tangent.x,
              openingFrame.origin[1] + cutOffset * curve.tangent.y,
              nominalBottom,
            ],
          }
          openingPlacement = model.localPlacement(wallPlacement, relativeFrame(frame, cutFrame))
          openingRef = step.add(
            'IFCOPENINGELEMENT',
            model.guid(`${opening.id}:opening`),
            ownerHistory,
            `${nodeName(opening, isNativeDoor(opening) ? 'Door' : 'Window')} opening`,
            null,
            null,
            openingPlacement,
            model.shape([
              model.bodyRepresentation('SweptSolid', [
                model.extrusion(profile, cutBottom, cutDepth),
              ]),
            ]),
            null,
            enumValue('OPENING'),
          )
          model.rel('IFCRELVOIDSELEMENT', `${opening.id}:voids`, wallRef, openingRef)
        }

        const bodySets = partsFor(opening, storey, undefined, (p) => frameToLocal(openingFrame, p))
        let body = tessellatedShape(bodySets)
        if (!body) {
          const panel = Math.min(0.05, thickness)
          body = model.shape([
            model.bodyRepresentation('SweptSolid', [
              model.extrusion(
                model.rectangleProfile(opening.width, panel),
                0,
                opening.height,
                isNativeWindow(opening) ? { rgb: [0.62, 0.8, 0.9], opacity: 0.4 } : undefined,
              ),
            ]),
          ])
        }
        const elementPlacement = openingPlacement
          ? model.localPlacement(openingPlacement, { origin: [cutOffset, 0, 0], angle: 0 })
          : model.localPlacement(storey.placement, openingFrame)
        const fill = emitElement(
          meshClassFor(opening),
          opening.id,
          opening,
          nodeName(opening, isNativeDoor(opening) ? 'Door' : 'Window'),
          elementPlacement,
          body,
        )
        storey.contained.push(fill)
        if (openingRef) {
          model.rel('IFCRELFILLSELEMENT', `${opening.id}:fills`, openingRef, fill)
        }
        const external = isExternal === undefined ? null : bool(isExternal)
        if (isNativeDoor(opening)) {
          const glazing = doorGlazingFraction(opening as DoorNode)
          model.propertySet(
            opening.id,
            'Pset_DoorCommon',
            [
              ['IsExternal', external],
              ['GlazingAreaFraction', glazing > 0 ? ratio(glazing) : null],
              ['HasDrive', doorOperator(opening as DoorNode) ? bool(true) : null],
            ],
            [fill],
          )
        } else {
          model.propertySet(opening.id, 'Pset_WindowCommon', [['IsExternal', external]], [fill])
        }
      }
    }
  }
  for (const walls of wallsByLevel.values())
    for (const wall of walls) {
      const from = productsByNodeId.get(wall.id)?.[0]
      if (!from) continue
      for (const link of wall.links ?? []) {
        if (wall.id > link.target || (wall.id === link.target && link.port >= link.targetPort))
          continue
        const to = productsByNodeId.get(link.target)?.[0]
        if (!to) continue
        model.rel(
          'IFCRELCONNECTSPATHELEMENTS',
          [wall.id, link.port, link.target, link.targetPort].join(':'),
          null,
          from,
          to,
          [],
          [],
          enumValue(connection[link.targetPort as keyof typeof connection]),
          enumValue(connection[link.port as keyof typeof connection]),
        )
      }
    }
  for (const [id, walls] of referencedWalls)
    model.rel(
      'IFCRELREFERENCEDINSPATIALSTRUCTURE',
      `walls:references:${id}`,
      walls,
      storeyContexts.get(id)!.ref,
    )

  for (const [key, { usage, walls }] of layerUsages) {
    model.rel('IFCRELASSOCIATESMATERIAL', `material:${key}:${projectSeed}`, walls, usage)
  }

  // ── Slabs ────────────────────────────────────────────────────────────
  const polygonContexts = new Map<string, ReturnType<typeof prepareSlabPolygonContext>>()
  const slabPolygonContext = (levelId: string | null | undefined) => {
    const key = levelId ?? ''
    let context = polygonContexts.get(key)
    if (!context) {
      context = prepareSlabPolygonContext({
        walls: levelId ? (wallsByLevel.get(levelId) ?? []) : [],
        siblingSlabs: levelId ? (slabsByLevel.get(levelId) ?? []) : [],
      })
      polygonContexts.set(key, context)
    }
    return context
  }
  for (const slab of ofType<SlabNode>('slab')) {
    if (isExcluded(slab)) continue
    const context = contextFor(slab)
    handled.add(slab.id)
    // Same body the slab renderer builds: construction-lifted manual slabs,
    // wall-face-adopted outline.
    const body = liftedManualSlab(nodes, slab)
    const polygon = getRenderableSlabPolygon(body, slabPolygonContext(slab.parentId))
    const holes = [
      ...(slab.holes ?? []),
      ...wallThroughCuts(slab, nodes),
      ...hostedCutterHoles(slab, nodes),
    ]
    const regions = areaRegions(polygon, [])
    const thickness = body.thickness ?? 0.05
    const top = body.elevation ?? 0.05
    const rendered = partsFor(slab, context)
    // Pools are open shells, legacy zero-thickness slabs have no valid
    // extrusion, and terrain fill, foundations or platform fill reach below
    // the [top − thickness, top] band: all keep their rendered shape.
    if (
      slab.recessed ||
      thickness <= 1e-4 ||
      regions.length === 0 ||
      !withinBand(rendered, top - thickness, top)
    ) {
      const ref = emitMeshElement(meshClassFor(slab), slab, rendered, context.placement)
      if (ref) {
        context.contained.push(ref)
        emitPlanVoids(ref, slab, context.placement, holes, top - thickness, thickness)
      } else {
        skipped.push({
          nodeId: slab.id,
          type: slab.type,
          reason: slab.recessed ? 'no-geometry' : 'degenerate',
        })
      }
      continue
    }
    const levelId = context.levelId
    const isGround =
      slab.plateRole === 'base' &&
      levelId !== undefined &&
      [...lowestLevelByBuilding.values()].includes(levelId)
    const ref = emitElement(
      { entity: 'IFCSLAB', tail: (tag) => [tag, enumValue(isGround ? 'BASESLAB' : 'FLOOR')] },
      slab.id,
      slab,
      nodeName(slab, 'Slab'),
      model.localPlacement(context.placement, { origin: [0, 0, top], angle: 0 }),
      model.shape([
        model.bodyRepresentation('SweptSolid', regionSolids(regions, -thickness, thickness)),
      ]),
    )
    context.contained.push(ref)
    emitPlanVoids(ref, slab, context.placement, holes, top - thickness, thickness)
  }

  // ── Spaces (rooms) ───────────────────────────────────────────────────
  const ceilingByZone = new Map<string, CeilingNode>()
  for (const ceiling of ceilings) {
    if (ceiling.zoneId && !ceilingByZone.has(ceiling.zoneId))
      ceilingByZone.set(ceiling.zoneId, ceiling)
  }
  const spacesByStorey = new Map<SpatialContext, StepRef[]>()
  const exportedZones: ZoneNode[] = []
  const buildSlopedSpaceMesh = (
    vol: NonNullable<ReturnType<typeof computeRoomVolume>>,
    originZ: number,
  ): StepRef | null => {
    const positions: number[] = []
    for (const mesh of [vol.floorTriangles, vol.topTriangles, vol.wallQuads])
      for (let i = 0; i < mesh.length; i += 3)
        positions.push(mesh[i]!, -mesh[i + 2]!, mesh[i + 1]! - originZ)
    const faceSet = model.triangulatedFaceSet({ positions, indices: [] })
    return faceSet ? model.bodyRepresentation('Tessellation', [faceSet]) : null
  }
  for (const zone of ofType<ZoneNode>('zone')) {
    if (isExcluded(zone)) continue
    const context = contextFor(zone)
    if (!context.levelId) {
      skipped.push({ nodeId: zone.id, type: zone.type, reason: 'no-level' })
      continue
    }
    const vol = computeRoomVolume(zone, nodes)
    if (!vol) {
      skipped.push({ nodeId: zone.id, type: zone.type, reason: 'degenerate' })
      continue
    }
    const regions = vol.footprint.map(({ outer, holes }) => ({
      outer: toIfc(outer),
      holes: holes.map(toIfc),
    }))
    const floor = vol.baseY
    const height = vol.maxClearHeight
    const slopedBody = vol.sloped ? buildSlopedSpaceMesh(vol, floor) : null
    const bodyRep =
      vol.volume === 0
        ? null
        : (slopedBody ?? model.bodyRepresentation('SweptSolid', regionSolids(regions, 0, height)))
    const roomNumber = zone.roomNumber?.trim() ?? ''
    const ref = step.add(
      'IFCSPACE',
      model.guid(zone.id, zone.metadata?.globalId),
      ownerHistory,
      roomNumber || zone.name,
      null,
      null,
      model.localPlacement(context.placement, { origin: [0, 0, floor], angle: 0 }),
      bodyRep ? model.shape([bodyRep]) : null,
      zone.name,
      enumValue('ELEMENT'),
      enumValue(zone.spaceRole === 'room' ? 'SPACE' : 'NOTDEFINED'),
      null,
    )
    countElement('IFCSPACE')
    pascalIdentity(zone, [ref])
    // A space the importer synthesised from the wall loop is not source
    // geometry. Mark it so no reader can mistake it for an authored room, and
    // keep it out of the architectural space count.
    const derivedFrom = (zone.metadata as { ifcDerived?: string } | undefined)?.ifcDerived
    if (derivedFrom) {
      spacesDerived++
      model.propertySet(
        zone.id,
        'Pset_PascalDerived',
        [
          ['Derived', bool(true)],
          ['DerivedFrom', label(derivedFrom)],
          ['CountsAsArchitecturalGeometry', bool(false)],
        ],
        [ref],
      )
    }
    // Net/gross plan area from the polygon actually exported, not from a stored
    // number that an edit may have invalidated.
    const ringArea = (ring: Vec2[]) => {
      let sum = 0
      for (let i = 0; i < ring.length; i++) {
        const [x1, y1] = ring[i]!
        const [x2, y2] = ring[(i + 1) % ring.length]!
        sum += x1 * y2 - x2 * y1
      }
      return Math.abs(sum / 2)
    }
    const grossArea = regions.reduce((sum, region) => sum + ringArea(region.outer), 0)
    const netArea = vol.floorArea
    model.quantities(
      zone.id,
      'Qto_SpaceBaseQuantities',
      [
        ['NetFloorArea', 'area', netArea],
        ['GrossFloorArea', 'area', grossArea],
        ['Height', 'length', vol.meanClearHeight],
        ['NetVolume', 'volume', vol.volume],
        ['GrossVolume', 'volume', vol.sloped ? vol.volume : grossArea * height],
      ],
      [ref],
    )
    quantityCount++
    netFloorArea += netArea
    spaceByZoneId.set(zone.id, ref)
    exportedZones.push(zone)
    pushTo(spacesByStorey, context, ref)
  }
  for (const [storey, spaces] of spacesByStorey) {
    model.rel('IFCRELAGGREGATES', `spaces:${storey.seed}`, storey.ref, spaces)
  }

  // ── Ceilings ─────────────────────────────────────────────────────────
  for (const ceiling of ceilings) {
    if (isExcluded(ceiling)) continue
    handled.add(ceiling.id)
    const context = contextFor(ceiling)
    const holes = [...(ceiling.holes ?? []), ...hostedCutterHoles(ceiling, nodes)]
    const regions = areaRegions(ceiling.polygon, [])
    if (regions.length === 0) {
      skipped.push({ nodeId: ceiling.id, type: ceiling.type, reason: 'degenerate' })
      continue
    }
    const height = resolveCeilingHeight(ceiling, nodes as Record<AnyNodeId, AnyNode>)
    const ref = emitElement(
      { entity: 'IFCCOVERING', tail: (tag) => [tag, enumValue('CEILING')] },
      ceiling.id,
      ceiling,
      nodeName(ceiling, 'Ceiling'),
      model.localPlacement(context.placement, { origin: [0, 0, height], angle: 0 }),
      model.shape([
        // The ceiling surface is the underside; the covering bound keeps a
        // 1 cm margin below the next floor, which this thickness fills.
        model.bodyRepresentation('SweptSolid', regionSolids(regions, 0, CEILING_THICKNESS)),
      ]),
    )
    context.contained.push(ref)
    emitPlanVoids(ref, ceiling, context.placement, holes, height, CEILING_THICKNESS)
    const space = ceiling.zoneId ? spaceByZoneId.get(ceiling.zoneId) : undefined
    if (space) model.rel('IFCRELCOVERSSPACES', `${ceiling.id}:covers`, space, [ref])
  }

  // ── Columns ──────────────────────────────────────────────────────────
  for (const column of ofType<ColumnNode>('column')) {
    if (isExcluded(column)) continue
    handled.add(column.id)
    const context = contextFor(column)
    const sets = partsFor(column, context)
    const cls = meshClassFor(column)
    if (column.source && sets.length === 0) {
      skipped.push({ nodeId: column.id, type: column.type, reason: 'no-geometry' })
      continue
    }
    const columnParent = parentOf(column)
    const hasParentTransform = Boolean(
      columnParent && !['level', 'building', 'site'].includes(columnParent.type),
    )
    if (
      (column.source || (!column.section && !isPlainColumn(column)) || hasParentTransform) &&
      sets.length > 0
    ) {
      const ref = emitMeshElement(cls, column, sets, context.placement)
      if (ref) context.contained.push(ref)
      continue
    }
    let baseZ = column.position[1]
    if (sets.length > 0) {
      baseZ = Infinity
      for (const set of sets) {
        for (let i = 2; i < set.positions.length; i += 3) {
          baseZ = Math.min(baseZ, set.positions[i]!)
        }
      }
    }
    const [x, y] = planToIfc(column.position[0], column.position[2])
    const profile = column.section
      ? ifcSection(model, column.section)
      : column.crossSection === 'rectangular' || column.crossSection === 'square'
        ? model.rectangleProfile(
            column.width,
            column.crossSection === 'square' ? column.width : column.depth,
          )
        : model.circleProfile(column.radius)
    const ref = emitElement(
      cls,
      column.id,
      column,
      nodeName(column, 'Column'),
      model.localPlacement(context.placement, {
        origin: [x, y, baseZ],
        angle: column.rotation ?? 0,
      }),
      model.shape([
        model.bodyRepresentation('SweptSolid', [model.extrusion(profile, 0, column.height)]),
      ]),
    )
    context.contained.push(ref)
  }

  for (const beam of ofType<BeamNode>('beam')) {
    if (isExcluded(beam)) continue
    handled.add(beam.id)
    const plan = beamPlan(beam)
    if (plan.length < 1e-6) {
      skipped.push({ nodeId: beam.id, type: beam.type, reason: 'degenerate' })
      continue
    }
    const context = contextFor(beam)
    const top = beamTopElevation(nodes, beam)
    const [x, y] = planToIfc((beam.start[0] + beam.end[0]) / 2, (beam.start[1] + beam.end[1]) / 2)
    const solids = beam.section
      ? [
          step.add(
            'IFCEXTRUDEDAREASOLID',
            ifcSection(model, beam.section),
            step.add(
              'IFCAXIS2PLACEMENT3D',
              model.point3([-plan.length / 2, 0, 0]),
              model.direction([1, 0, 0]),
              model.direction([0, 1, 0]),
            ),
            model.direction([0, 0, 1]),
            plan.length,
          ),
        ]
      : beamSection(beam).map(({ height, across, y, z }) =>
          model.extrusion(
            model.rectangleProfile(plan.length, across, [0, -z]),
            y - height / 2,
            height,
          ),
        )
    const placement = model.localPlacement(context.placement, {
      origin: [x, y, top - beam.depth / 2],
      angle: -Math.atan2(plan.direction[1], plan.direction[0]),
    })
    context.contained.push(
      emitElement(
        meshClassFor(beam),
        beam.id,
        beam,
        nodeName(beam, 'Beam'),
        placement,
        model.shape([model.bodyRepresentation('SweptSolid', solids)]),
      ),
    )
  }

  // ── Everything else: tessellated elements ────────────────────────────
  const hasOwnGeometry = (node: AnyNode) =>
    (meshes.get(node.id)?.length ?? 0) > 0 ||
    (!isExcluded(node) && (plainFor(node)?.parts.length ?? 0) > 0) ||
    (node.type === 'imported-mesh' && (node as ImportedMeshNode).primitives.length > 0)
  const geometryInSubtree = new Set<string>()
  for (const node of sortedNodes) {
    if (!hasOwnGeometry(node)) continue
    let current: AnyNode | undefined = node
    for (let guard = 0; current && guard < 64; guard++) {
      if (geometryInSubtree.has(current.id)) break
      geometryInSubtree.add(current.id)
      current = parentOf(current)
    }
  }

  const roomDatums = new Set(
    exportedZones.map((z) => (z.top && 'target' in z.top ? z.top.target : undefined)),
  )
  const partIndex = new Map<string, Map<string, AnyNode[]>>()
  const aggregateParts = (
    container: AnyNode,
    containerClass: ElementClass,
    partType: string,
    partClass: ElementClass,
  ) => {
    const context = contextFor(container)
    let partsByContainer = partIndex.get(partType)
    if (!partsByContainer) {
      partsByContainer = new Map()
      for (const part of ofType(partType as AnyNode['type'])) {
        const owner = ancestorOfType(part, container.type)
        if (owner && !isExcluded(part)) pushTo(partsByContainer, owner.id, part)
      }
      partIndex.set(partType, partsByContainer)
    }
    const members = partsByContainer.get(container.id) ?? []
    const order = new Map(
      ('children' in container ? container.children : [])?.map((id, i) => [id, i]),
    )
    members.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
    const parts: StepRef[] = []
    const placement = model.localPlacement(context.placement, IDENTITY_FRAME)
    for (const member of members) {
      if (member !== container) handled.add(member.id)
      const meshes = partsFor(member, context)
      // Headless exports may lack a rendered mesh. Keep a referenced product
      // and its editable recipe even then, so the space keeps a real datum.
      const ref =
        !meshes.length && (roomDatums.has(container.id) || roomDatums.has(member.id))
          ? emitElement(
              partClass,
              member.id,
              member,
              nodeName(member, partClass.entity),
              placement,
              null,
            )
          : emitMeshElement(partClass, member, meshes, placement)
      if (ref) parts.push(ref)
    }
    if (!parts.length) {
      // A rendered-only export may have a combined shell and no member meshes.
      const shell = emitMeshElement(partClass, container, partsFor(container, context), placement)
      if (shell) parts.push(shell)
    }
    if (parts.length === 0) {
      skipped.push({ nodeId: container.id, type: container.type, reason: 'no-geometry' })
      return
    }
    const ref = step.add(
      containerClass.entity,
      model.guid(`${container.id}:assembly`, container.metadata?.globalId),
      ownerHistory,
      nodeName(container, containerClass.entity),
      null,
      null,
      placement,
      null,
      ...containerClass.tail(container.id, undefined),
    )
    countElement(containerClass.entity)
    pascalIdentity(container, [ref])
    model.rel('IFCRELAGGREGATES', `${container.id}:parts`, ref, parts)
    context.contained.push(ref)
  }

  for (const roof of ofType('roof')) {
    if (isExcluded(roof)) continue
    handled.add(roof.id)
    aggregateParts(
      roof,
      { entity: 'IFCROOF', tail: (tag) => [tag, enumValue('NOTDEFINED')] },
      'roof-segment',
      ROOF_SLAB,
    )
  }
  for (const stairNode of ofType('stair')) {
    if (isExcluded(stairNode)) continue
    const stair = stairNode as StairNode
    handled.add(stair.id)
    const context = contextFor(stair)
    const placement = model.localPlacement(context.placement, IDENTITY_FRAME)
    const order = new Map<string, number>((stair.children ?? []).map((id, i) => [id, i]))
    const children = ofType('stair-segment')
      .filter((child) => ancestorOfType(child, 'stair')?.id === stair.id)
      .sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size))
    const measurement =
      Array.isArray(stair.position) && Array.isArray(stair.children)
        ? measureStair(stair, nodes)
        : null
    const refs: StepRef[] = []
    // Flight solids, expressed in this stair's own frame. The IfcStair carries them
    // as one Body. A flight that also carried a body would put the same solid in the
    // file twice; and a body-less IfcStair whose parts are body-less too cannot be
    // shaped by ifcopenshell at all ("No suitable IfcRepresentation found"), which is
    // how a rotated flight used to arrive looking empty. Single-entity is also what
    // the reference D6 model does: body on the IfcStair, Pset on the flights.
    const flightSets: TriangleSet[] = []
    for (const member of [stair, ...children]) {
      handled.add(member.id)
      if (isExcluded(member)) continue
      const groups = new Map<string, TriangleSet[]>()
      for (const part of meshes.get(member.id) ?? []) {
        const role =
          part.role === 'railing' || part.role === 'handrail'
            ? part.role
            : part.role === 'landing' ||
                (member.type === 'stair-segment' &&
                  (member as StairSegmentNode).segmentType === 'landing')
              ? 'landing'
              : 'flight'
        for (const triangle of localTriangleSets([part], context.worldToLocal))
          pushTo(groups, role, triangle)
      }
      if (!meshes.get(member.id)?.length) {
        const parentPlain = plainFor(stair)
        const source = parentPlain ? stair : member
        const plain = parentPlain ?? plainFor(member)
        const owned = (part: PlainMeshPart) =>
          !parentPlain || (part.metadata?.surfaceNodeId ?? stair.id) === member.id
        const roles = new Set(
          plain?.parts.filter(owned).map((part) => part.ifcRole ?? 'flight') ?? [],
        )
        for (const role of roles)
          groups.set(
            role,
            partsFor(source, context, (part) => owned(part) && (part.ifcRole ?? 'flight') === role),
          )
      }
      for (const [role, parts] of groups) {
        const cls =
          role === 'landing'
            ? { entity: 'IFCSLAB', tail: (tag: string) => [tag, enumValue('LANDING')] }
            : role === 'railing' || role === 'handrail'
              ? {
                  entity: 'IFCRAILING',
                  tail: (tag: string) => [
                    tag,
                    enumValue(role === 'handrail' ? 'HANDRAIL' : 'GUARDRAIL'),
                  ],
                }
              : {
                  ...STAIR_FLIGHT,
                  tail: (tag: string) => [
                    tag,
                    null,
                    null,
                    null,
                    null,
                    enumValue(
                      member.type === 'stair-segment' && (member as StairSegmentNode).winder
                        ? 'WINDER'
                        : stair.stairType === 'straight'
                          ? 'STRAIGHT'
                          : stair.stairType === 'spiral'
                            ? 'SPIRAL'
                            : 'CURVED',
                    ),
                  ],
                }
        const seed =
          member !== stair && (role === 'flight' || role === 'landing')
            ? member.id
            : `${member.id}:${role}`
        const ref =
          role === 'flight'
            ? (() => {
                flightSets.push(...parts)
                const frame = parts.length > 0 ? recentre(parts).frame : null
                return emitElement(
                  cls,
                  seed,
                  member,
                  nodeName(member, cls.entity),
                  frame ? model.localPlacement(placement, frame) : placement,
                  null,
                )
              })()
            : emitMeshElement(cls, member, parts, placement, seed)
        if (!ref) continue
        refs.push(ref)
        if (role !== 'flight') continue
        const flight = measurement?.flights.find((entry) => entry.nodeId === member.id)
        if (!flight || flight.riserHeight === null || flight.going === null) continue
        const properties: Array<[string, StepValue]> = [
          ['NumberOfRiser', typed('IFCCOUNTMEASURE', flight.count)],
          ['NumberOfTreads', typed('IFCCOUNTMEASURE', flight.count)],
          ['RiserHeight', typed('IFCPOSITIVELENGTHMEASURE', flight.riserHeight)],
          ['TreadLength', typed('IFCPOSITIVELENGTHMEASURE', flight.going)],
          ['NosingLength', typed('IFCLENGTHMEASURE', flight.construction?.nosing ?? 0)],
          [
            'WalkingLineOffset',
            typed(
              'IFCPOSITIVELENGTHMEASURE',
              member.type === 'stair-segment'
                ? ((member as StairSegmentNode).winder?.walkingLineOffset ?? flight.width / 2)
                : flight.width / 2,
            ),
          ],
        ]
        if (flight.innerGoing !== null && flight.innerGoing > 0)
          properties.push([
            'TreadLengthAtInnerSide',
            typed('IFCPOSITIVELENGTHMEASURE', flight.innerGoing),
          ])
        if (flight.construction?.mode === 'waist' && stair.stairType === 'straight')
          properties.push([
            'WaistThickness',
            typed('IFCPOSITIVELENGTHMEASURE', flight.construction.waistThickness),
          ])
        const headroom = measurement?.headroom.flightMinimum[member.id]
        if (measurement?.headroom.status === 'evaluated' && headroom !== undefined && headroom > 0)
          properties.push(['Headroom', typed('IFCPOSITIVELENGTHMEASURE', headroom)])
        model.propertySet(seed, 'Pset_StairFlightCommon', properties, [ref])
      }
    }
    if (!refs.length) {
      skipped.push({ nodeId: stair.id, type: stair.type, reason: 'no-geometry' })
      continue
    }
    const winders = children.filter(
      (child) => (child as StairSegmentNode).winder,
    ) as StairSegmentNode[]
    const windingType = children.some(
      (child) => (child as StairSegmentNode).segmentType === 'landing',
    )
      ? 'NOTDEFINED'
      : winders.length === 1
        ? 'QUARTER_WINDING_STAIR'
        : winders.length === 2 && winders[0]!.winder!.turn === winders[1]!.winder!.turn
          ? 'TWO_QUARTER_WINDING_STAIR'
          : 'NOTDEFINED'
    const ref = emitElement(
      {
        entity: 'IFCSTAIR',
        tail: (tag) => [tag, enumValue(windingType)],
      },
      `${stair.id}:assembly`,
      stair,
      nodeName(stair, 'IFCSTAIR'),
      placement,
      tessellatedShape(flightSets),
    )
    model.rel('IFCRELAGGREGATES', `${stair.id}:parts`, ref, refs)
    context.contained.push(ref)
  }

  for (const lift of ofType<ElevatorNode>('elevator')) {
    if (isExcluded(lift)) continue
    handled.add(lift.id)
    const context = contextFor(lift)
    const ref = emitMeshElement(
      { entity: 'IFCTRANSPORTELEMENT', tail: (tag) => [tag, enumValue('ELEVATOR')] },
      lift,
      partsFor(lift, context),
      context.placement,
    )
    if (!ref) {
      skipped.push({ nodeId: lift.id, type: lift.type, reason: 'no-geometry' })
      continue
    }
    context.contained.push(ref)
    for (const id of resolveElevatorServiceLevelIds(lift, nodes)) {
      const storey = storeyContexts.get(id)
      if (storey)
        model.rel('IFCRELREFERENCEDINSPATIALSTRUCTURE', `${lift.id}:stop:${id}`, [ref], storey.ref)
    }
  }

  // Native runs and fittings participate in the same occurrence/type dispatch
  // as the other built-ins. General constructions continue below.
  for (const node of sortedNodes) {
    if (
      (!isPortNode(node) && !isDrain(node) && node.type !== 'roof-segment') ||
      isExcluded(node) ||
      handled.has(node.id)
    )
      continue
    const context = contextFor(node)
    const parts = partsFor(node, context)
    const ref =
      !parts.length && roomDatums.has(node.id) && isNativeRoofSegment(node)
        ? emitElement(ROOF_SLAB, node.id, node, nodeName(node, 'Roof'), context.placement, null)
        : emitMeshElement(
            node.type === 'roof-segment' ? ROOF_SLAB : meshClassFor(node),
            node,
            parts,
            context.placement,
          )
    if (ref) context.contained.push(ref)
    else skipped.push({ nodeId: node.id, type: node.type, reason: 'no-geometry' })
    handled.add(node.id)
  }
  writeDistributionPorts(
    model,
    nodes,
    productsByNodeId,
    (node) => contextFor(node).placement,
    (segment, point) => transformsFor(segment).reduce((p, transform) => transform(p), point),
  )

  for (const node of sortedNodes) {
    if (handled.has(node.id) || isExcluded(node) || general(node)) continue
    if (NON_PHYSICAL_TYPES.has(node.type)) continue
    if (NATIVE_TYPES.has(node.type) && !isNativeDoor(node) && !isNativeWindow(node)) continue
    const context = contextFor(node)
    const ref = emitMeshElement(
      meshClassFor(node),
      node,
      partsFor(node, context),
      context.placement,
    )
    if (ref) {
      context.contained.push(ref)
      if (
        isNativeDoor(node) ||
        isNativeWindow(node) ||
        node.type === 'skylight' ||
        node.type === 'dormer'
      ) {
        const hostId =
          node.type === 'dormer' ? node.parentId : (node.roofSegmentId ?? node.parentId)
        const host =
          hostId && nodes[hostId]?.type === 'roof-segment'
            ? productsByNodeId.get(hostId)?.[0]
            : undefined
        if (host) {
          // The member tessellation already contains the cut. Relate the fill to
          // that void without asking consumers to subtract a second cutting solid.
          const seed = `${node.id}:opening`
          const opening = step.add(
            'IFCOPENINGELEMENT',
            model.guid(seed),
            ownerHistory,
            `${nodeName(node, node.type)} opening`,
            null,
            null,
            context.placement,
            null,
            seed,
            enumValue('OPENING'),
          )
          countElement('IFCOPENINGELEMENT')
          model.rel('IFCRELVOIDSELEMENT', `${node.id}:voids`, host, opening)
          model.rel('IFCRELFILLSELEMENT', `${node.id}:fills`, opening, ref)
        }
      }
    } else if (!geometryInSubtree.has(node.id)) {
      skipped.push({ nodeId: node.id, type: node.type, reason: 'no-geometry' })
    }
  }

  // General elements retain address identity even when the builder batches their geometry.
  const elementReader = {
    get: (id: AnyNodeId) => nodes[id],
    query: () => sortedNodes,
  }
  const elementTransforms = createElementTransformResolver(elementReader, kinds)
  const elementTypes = new Map<string, StepRef>()
  const typedElements = new Map<string, StepRef[]>()
  const addressProducts = new Map<string, StepRef>()
  const aggregates = new Map<string, StepRef[]>()
  const elementShapes = new Map<string, StepRef>()
  const elementRecords: Array<{
    node: ElementLike
    address: ElementAddress
    ref: StepRef
    opening?: StepRef
  }> = []
  const typeFor = (id: ElementLike['typeId']) => {
    const type = id ? nodes[id] : undefined
    if (id && type?.type !== 'element-type') throw new Error(`Missing element type: ${id}`)
    return type?.type === 'element-type' ? type : undefined
  }
  const defaultsFor = (type: ElementTypeNode | undefined) => ({
    ...Object.fromEntries(type?.paramSchema.map((p) => [p.id, p.default]) ?? []),
    ...type?.params,
  })
  const elementContext = (node: ElementLike) =>
    (node.containedIn &&
      (storeyContexts.get(node.containedIn) ??
        buildingContexts.get(node.containedIn) ??
        siteContexts.get(node.containedIn))) ||
    defaultSite

  const definitions = new Map(ofType<ElementTypeNode>('element-type').map((t) => [t.id, t]))
  // Fresh drafts can reach export before their shared variant type has been saved.
  const ventTypes = new Map<string, string>()
  for (const node of sortedNodes) {
    if (node.type !== 'roof-vent' || node.typeId) continue
    const recipe = node.shapeSource.recipeId
    const type = roofVentType(
      recipe,
      (id) => nodes[id] ?? definitions.get(id as ElementTypeNode['id']),
      definitions.values(),
    )
    definitions.set(type.id, type)
    ventTypes.set(node.id, type.id)
  }
  for (const type of definitions.values()) {
    // IFC4 has no IfcOpeningElementType. Keep generic type identity for voids.
    const concrete =
      (isNativeConstruction(type) || isStructuralKind(type.bimClass)) &&
      type.bimClass !== 'opening-element'
    const entity = concrete
      ? `${ELEMENT_CLASSES[type.bimClass].ifcClass.toUpperCase()}TYPE`
      : 'IFCTYPEPRODUCT'
    elementTypes.set(
      type.id,
      step.add(
        entity,
        model.guid(type.id, type.metadata?.globalId),
        ownerHistory,
        nodeName(type, ELEMENT_CLASSES[type.bimClass].label),
        null,
        null,
        constructionProperties(model, type),
        null,
        type.id,
        ...(concrete
          ? [
              type.predefinedType === 'USERDEFINED' ? type.name : null,
              enumValue(type.predefinedType ?? 'NOTDEFINED'),
            ]
          : []),
        // Operation/partitioning, parameter precedence and the user-defined label.
        ...(entity === 'IFCDOORTYPE' || entity === 'IFCWINDOWTYPE'
          ? [enumValue('NOTDEFINED'), null, null]
          : []),
      ),
    )
    associateSets(model, type.id, [elementTypes.get(type.id)!], type.layerSet, type.profileSet)
  }
  for (const node of sortedNodes)
    if (isElementIn(node, kinds) && isNativeConstruction(node)) {
      const products = productsByNodeId.get(node.id)
      if (!products?.length) continue
      addressProducts.set(elementSeed({ nodeId: node.id }), products[0]!)
      const typeId = node.typeId ?? ventTypes.get(node.id)
      const type = typeFor(node.typeId)
      const layerSet =
        node.layerSet ??
        (!type?.layerSet && hasNativeTrait(node, 'layered') ? node.assembly : undefined)
      const profileSet =
        node.profileSet ??
        (!type?.profileSet && hasNativeTrait(node, 'sectioned') ? node.section : undefined)
      associateSets(model, node.id, products, isNativeWall(node) ? undefined : layerSet, profileSet)
      if (typeId && elementTypes.has(typeId))
        for (const product of products) pushTo(typedElements, typeId, product)
    }
  const elements = sortedNodes.filter(general)
  const containers = new Set(
    elements.flatMap((node) => (node.partOf ? [node.partOf.assemblyId] : [])),
  )
  // Host placements must exist before their opening placements.
  const orderedElements: ElementLike[] = []
  const ordered = new Set<string>()
  const order = (node: ElementLike) => {
    if (ordered.has(node.id)) return
    ordered.add(node.id)
    const host = node.hostedBy && nodes[node.hostedBy.hostId]
    if (general(host)) order(host)
    orderedElements.push(node)
  }
  for (const node of elements) order(node)
  for (const node of orderedElements) {
    const excluded = isExcluded(node)
    const host = node.hostedBy && nodes[node.hostedBy.hostId]
    // The supplied builder still cuts hidden cutters: retain their void, without the filling.
    const voidOnly =
      excluded && node.hostedBy?.cutMode === 'through' && isElementNode(host) && !isExcluded(host)
    if (excluded && !voidOnly) continue
    const type = typeFor(node.typeId)
    const context = elementContext(node)
    const plain =
      voidOnly || bimClassOf(node, kinds) === 'opening-element' ? undefined : plainFor(node)
    const localNode: ElementLike = {
      ...node,
      parentId: null,
      hostedBy: undefined,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
    }
    const localTransforms = createElementTransformResolver(
      {
        get: (id: AnyNodeId) => (id === node.id ? localNode : nodes[id]),
        query: () => [],
      },
      kinds,
    )
    // Index once: a large repeated set must not scan all instance keys for every product.
    const addressParts = new Map<string, Array<{ part: PlainMeshPart; instance: number }>>()
    for (const part of plain?.parts ?? []) {
      if (part.visible === false) continue
      for (
        let instance = 0;
        instance < (part.instanceMatrices ? part.instanceMatrices.length / 16 : 1);
        instance++
      ) {
        const key = part.instanceKeys?.[instance]
        if (!key) throw new Error(`Element geometry lacks address identity: ${node.id}`)
        pushTo(addressParts, key, { part, instance })
      }
    }
    const slots = new Map(plain?.materialSlots.map((slot) => [slot.slotId, slot]))
    const hasContainerRoot = !!node.placements && containers.has(node.id)
    for (const row of hasContainerRoot
      ? [undefined, ...node.placements!.rows]
      : (node.placements?.rows ?? [undefined])) {
      if (row?.suppressed) continue
      const rowAddress: ElementAddress = { nodeId: node.id, placementId: row?.placementId }
      const baseParams = { ...defaultsFor(type), ...node.params, ...row?.paramOverrides }
      const containerRoot = hasContainerRoot && !row
      const specs =
        type?.parts?.length && !containerRoot && !voidOnly
          ? [undefined, ...type.parts]
          : [undefined]
      for (const partSpec of specs) {
        if (partSpec && row?.detachedParts?.includes(partSpec.partId)) continue
        const address = { ...rowAddress, partId: partSpec?.partId }
        const seed =
          voidOnly && bimClassOf(node, kinds) !== 'opening-element'
            ? `${elementSeed(address)}:opening`
            : elementSeed(address)
        const partType = partSpec ? typeFor(partSpec.typeId) : type
        const params = partSpec
          ? {
              ...defaultsFor(partType),
              ...Object.fromEntries(
                Object.entries(partSpec.paramBindings ?? {}).flatMap(([key, source]) =>
                  source in baseParams ? [[key, baseParams[source]]] : [],
                ),
              ),
              ...row?.partOverrides?.[partSpec.partId]?.paramOverrides,
            }
          : baseParams
        const bimClass = voidOnly
          ? 'opening-element'
          : (partSpec?.bimClass ?? bimClassOf(node, kinds))
        if (
          bimClass === 'opening-element' &&
          (!node.hostedBy || node.hostedBy.cutMode === 'none')
        ) {
          skipped.push({ nodeId: node.id, type: node.type, reason: 'non-cutting-opening' })
          continue
        }
        const cls = generalElementClass(
          bimClass,
          partSpec ? partType?.predefinedType : (node.predefinedType ?? type?.predefinedType),
          params,
        )
        const worldFrame = elementTransforms.resolve(address)
        const makePlacement = (parent: StepRef, toLocal: (point: Vec3) => Vec3) => {
          const origin = toLocal(matrixPoint(worldFrame, [0, 0, 0]))
          const axis = (point: Vec3) => {
            const end = toLocal(matrixPoint(worldFrame, point))
            return end.map((v, i) => v - origin[i]!) as Vec3
          }
          return step.add(
            'IFCLOCALPLACEMENT',
            parent,
            step.add(
              'IFCAXIS2PLACEMENT3D',
              model.point3(origin),
              model.direction(axis([0, 1, 0])),
              model.direction(axis([1, 0, 0])),
            ),
          )
        }
        const localFrame = localTransforms.resolve(address)
        const addressedParts =
          bimClass === 'opening-element' || containerRoot
            ? []
            : (addressParts.get(elementKey(address)) ?? [])
        const sources: unknown[] = []
        let sourceSpace = true
        const sets = addressedParts.flatMap(({ part, instance }) => {
          const slot = slots.get(part.materialSlot)
          if (slot?.parameters?.visible === false || slot?.parameters?.colorWrite === false)
            return []
          const { color, opacity } = slotAppearance(slot) ?? {}
          const sourceMatrix = part.geometryMetadata?.sourceLocalMatrix
          const source =
            Array.isArray(sourceMatrix) &&
            sourceMatrix.length === 16 &&
            sourceMatrix.every((v) => typeof v === 'number' && Number.isFinite(v))
              ? (sourceMatrix as number[])
              : undefined
          sourceSpace &&= source !== undefined
          sources.push({ hash: geometryBufferHash(part), matrix: source, color, opacity })
          return localTriangleSets(
            [
              {
                positions: part.positions,
                indices: part.indices,
                color: color ? hexToRgb(color) : undefined,
                opacity,
              },
            ],
            (point) => {
              if (source) return localToIfc(matrixPoint(source, point))
              let p = part.instanceMatrices
                ? matrixPoint(part.instanceMatrices, point, instance * 16)
                : point
              if (part.localMatrix) p = matrixPoint(part.localMatrix, p)
              return localToIfc(inversePoint(localFrame, p))
            },
          )
        })
        // Source buffers + source-local transforms + appearance are independent of the occurrence pose.
        const shapeKey = JSON.stringify(sourceSpace ? sources : { sources, sets })
        let shape = elementShapes.get(shapeKey) ?? null
        if (!shape && sets.length) {
          shape = tessellatedShape(sets)
          if (shape) elementShapes.set(shapeKey, shape)
        }
        let openingShape: StepRef | null = null
        const hostRef = !partSpec ? node.hostedBy : undefined
        if (hostRef && hostRef.cutMode !== 'none') {
          const surface = resolveElementHost(elementReader.get, hostRef, kinds)
          if (
            surface?.cutMode !== 'analytic-2d' ||
            !positiveMeasure(surface.thickness) ||
            hostRef.cutMode !== 'through' ||
            hostRef.taper ||
            hostRef.partKey
          )
            throw new Error('IFC element openings require a planar whole-surface through cut')
          const aperture = node.aperture ?? type?.aperture
          let profile: StepRef
          if (aperture?.kind === 'circle') {
            if (!positiveMeasure(aperture.radius) || !aperture.center.every(Number.isFinite))
              throw new Error('Invalid opening dimensions')
            profile = step.add(
              'IFCCIRCLEPROFILEDEF',
              enumValue('AREA'),
              null,
              step.add('IFCAXIS2PLACEMENT2D', model.point2(aperture.center), null),
              aperture.radius,
            )
          } else if (aperture?.kind === 'polygon') {
            const ring = cleanRing(aperture.ring)
            if (ring.length < 3 || !ring.flat().every(Number.isFinite))
              throw new Error('Invalid opening dimensions')
            profile = model.polygonProfile(ring)
          } else {
            const width = params.width ?? 1,
              height = params.height ?? 1
            if (!positiveMeasure(width) || !positiveMeasure(height))
              throw new Error('Invalid opening dimensions')
            profile = model.rectangleProfile(width, height, [0, height / 2])
          }
          // Aperture XY is the hosted chart, with depth into its negative normal.
          const solid = step.add(
            'IFCEXTRUDEDAREASOLID',
            profile,
            step.add(
              'IFCAXIS2PLACEMENT3D',
              model.point3([0, 0, 0]),
              model.direction([0, -1, 0]),
              model.direction([1, 0, 0]),
            ),
            model.direction([0, 0, -1]),
            surface.thickness,
          )
          openingShape = model.shape([model.bodyRepresentation('SweptSolid', [solid])])
          if (bimClass === 'opening-element') shape = openingShape
        }
        const container = !partSpec && (type?.parts?.length || containers.has(node.id))
        if (!shape && !openingShape && bimClass !== 'assembly' && !container) {
          skipped.push({ nodeId: node.id, type: node.type, reason: 'no-geometry' })
          continue
        }
        const name = partSpec
          ? formatNamePattern(partSpec.namePattern, {
              ...varsFromSlotKey(row?.slotKey),
              parent: row?.name ?? node.name ?? '',
              partId: partSpec.partId,
            })
          : (row?.name ?? nodeName(node, ELEMENT_CLASSES[bimClass].label))
        let opening: StepRef | undefined
        let openingPlacement: StepRef | undefined
        if (openingShape) {
          const hostAddress = { nodeId: hostRef!.hostId, placementId: hostRef!.hostPlacementId }
          const hostPlacement = addressPlacements.get(elementSeed(hostAddress))
          if (!hostPlacement) throw new Error(`Missing exported opening host: ${hostRef!.hostId}`)
          const hostFrame = elementTransforms.resolve(hostAddress)
          openingPlacement = makePlacement(hostPlacement, (point) =>
            localToIfc(inversePoint(hostFrame, point)),
          )
          if (bimClass !== 'opening-element') {
            const openingSeed = `${seed}:opening`
            opening = step.add(
              'IFCOPENINGELEMENT',
              model.guid(openingSeed),
              ownerHistory,
              `${name} opening`,
              null,
              null,
              openingPlacement,
              openingShape,
              openingSeed,
              enumValue('OPENING'),
            )
            countElement('IFCOPENINGELEMENT')
            pascalIdentity(node, [opening], openingSeed)
          }
        }
        const filling = bimClass === 'window' || bimClass === 'door'
        const placement =
          bimClass === 'opening-element'
            ? openingPlacement!
            : filling && openingPlacement
              ? step.add(
                  'IFCLOCALPLACEMENT',
                  openingPlacement,
                  model.axis2Placement3D(IDENTITY_FRAME),
                )
              : makePlacement(context.placement, context.worldToLocal)
        // A directly imported occurrence, including a roof aggregate or its
        // mesh parts, keeps its IFC identity. Generated rows need distinct ids.
        const ref = step.add(
          cls.entity,
          model.guid(seed, !row && !partSpec ? node.metadata?.globalId : undefined),
          ownerHistory,
          name,
          null,
          cls.objectType ?? null,
          placement,
          shape,
          ...cls.tail(seed, node),
        )
        countElement(cls.entity)
        if (cls.entity !== ELEMENT_CLASSES[bimClass].ifcClass.toUpperCase())
          substitutions.push({
            nodeId: node.id,
            from: ELEMENT_CLASSES[bimClass].ifcClass,
            to: 'IfcBuildingElementProxy',
          })
        pascalIdentity(node, [ref], seed)
        if (!partSpec) associateSets(model, seed, [ref], node.layerSet, node.profileSet)
        addressProducts.set(seed, ref)
        addressPlacements.set(seed, placement)
        if (!voidOnly && partType && elementTypes.has(partType.id))
          pushTo(typedElements, partType.id, ref)
        if (bimClass === 'opening-element') opening = ref
        else if (opening && filling) model.rel('IFCRELFILLSELEMENT', `${seed}:fills`, opening, ref)
        elementRecords.push({ node, address, ref, opening })
      }
    }
  }
  for (const { node, address, ref, opening } of elementRecords) {
    if (opening) {
      const host = node.hostedBy!
      const hostProduct = addressProducts.get(
        elementSeed({ nodeId: host.hostId, placementId: host.hostPlacementId }),
      )
      if (!hostProduct) throw new Error(`Missing exported opening host: ${host.hostId}`)
      model.rel('IFCRELVOIDSELEMENT', `${elementSeed(address)}:voids`, hostProduct, opening)
    }
    // IFC4 WR1: an aggregated product is not also spatially contained. Voids are features.
    if (ref === opening) continue
    const assemblySeed =
      address.partId !== undefined
        ? elementSeed({ ...address, partId: undefined })
        : address.placementId !== undefined && containers.has(node.id)
          ? elementSeed({ nodeId: node.id })
          : node.partOf
            ? elementSeed({ nodeId: node.partOf.assemblyId })
            : undefined
    if (assemblySeed) {
      if (!addressProducts.has(assemblySeed))
        throw new Error(`Missing exported assembly: ${assemblySeed}`)
      pushTo(aggregates, assemblySeed, ref)
    } else elementContext(node).contained.push(ref)
  }
  for (const [assemblySeed, parts] of aggregates)
    model.rel(
      'IFCRELAGGREGATES',
      `${assemblySeed}:parts`,
      addressProducts.get(assemblySeed)!,
      parts,
    )
  for (const [typeId, products] of typedElements)
    step.add(
      'IFCRELDEFINESBYTYPE',
      model.guid(`${typeId}:instances`),
      ownerHistory,
      null,
      null,
      products,
      elementTypes.get(typeId)!,
    )

  // ── Space boundaries (IfcRelSpaceBoundary) ───────────────────────────
  const slabsByZone = new Map<string, SlabNode[]>()
  for (const slab of ofType<SlabNode>('slab')) {
    if (isExcluded(slab) || slab.recessed) continue
    for (const zid of slab.zoneIds ?? []) pushTo(slabsByZone, zid, slab)
  }
  for (const zone of exportedZones) {
    const spaceRef = spaceByZoneId.get(zone.id)
    if (!spaceRef) continue
    const relatedIds = new Set<string>()
    for (const wallId of zone.boundaryWallIds ?? []) relatedIds.add(wallId)
    for (const slab of slabsByZone.get(zone.id) ?? []) relatedIds.add(slab.id)
    const linkedCeiling = ceilingByZone.get(zone.id)
    if (linkedCeiling) relatedIds.add(linkedCeiling.id)
    const imported = zone.metadata.ifcBoundaryElementIds
    if (Array.isArray(imported))
      for (const id of imported) if (typeof id === 'string') relatedIds.add(id)
    if (zone.top && 'target' in zone.top) relatedIds.add(zone.top.target)
    const emittedRefs = new Set<StepRef>()
    let boundaryIndex = 0
    for (const elementId of relatedIds) {
      const element = nodes[elementId as AnyNodeId]
      if (!element) continue
      if (isNativeSlab(element) || element.type === 'ceiling') {
        if (
          !intersection(
            { outer: zone.polygon, holes: zone.holes },
            { outer: element.polygon, holes: element.holes ?? [] },
          ).length
        )
          continue
      } else if (!(isNativeWall(element) || isNativeRoof(element) || isNativeRoofSegment(element)))
        continue
      const refs = productsByNodeId.get(elementId)
      if (!refs?.length) continue
      const isExternal =
        element.type === 'roof' ||
        element.type === 'roof-segment' ||
        (isNativeWall(element) &&
          (element.frontSide === 'exterior' || element.backSide === 'exterior'))
      for (const elementRef of refs) {
        if (emittedRefs.has(elementRef)) continue
        emittedRefs.add(elementRef)
        step.add(
          'IFCRELSPACEBOUNDARY',
          model.guid(`space-boundary:${zone.id}:${elementId}:${boundaryIndex++}`),
          ownerHistory,
          null,
          null,
          spaceRef,
          elementRef,
          null,
          enumValue('PHYSICAL'),
          enumValue(isExternal ? 'EXTERNAL' : 'INTERNAL'),
        )
      }
    }
  }

  // ── Units as IfcZone groups ──────────────────────────────────────────
  for (const unit of ofType<UnitNode>('unit')) {
    if (isExcluded(unit)) continue
    const members = unit.members.flatMap((zoneId) => {
      const space = spaceByZoneId.get(zoneId)
      return space ? [space] : []
    })
    if (members.length === 0) continue
    const zone = step.add(
      'IFCZONE',
      model.guid(unit.id, unit.metadata?.globalId),
      ownerHistory,
      nodeName(unit, 'Unit'),
      null,
      unit.kind,
      null,
    )
    pascalIdentity(unit, [zone])
    model.propertySet(
      unit.id,
      'PascalUnit',
      [['Color', unit.color ? label(unit.color) : null]],
      [zone],
    )
    step.add(
      'IFCRELASSIGNSTOGROUP',
      model.guid(`${unit.id}:members`),
      ownerHistory,
      null,
      null,
      members,
      null,
      zone,
    )
  }

  for (const collection of Object.values(input.collections ?? {}).sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    const group = step.add(
      'IFCGROUP',
      model.guid(collection.id),
      ownerHistory,
      collection.name,
      null,
      null,
    )
    model.propertySet(
      collection.id,
      'PascalCollection',
      [
        ['CollectionId', identifier(collection.id)],
        ['Template', collection.template ? identifier(collection.template) : null],
        ['Color', collection.color ? label(collection.color) : null],
      ],
      [group],
    )
    const members = [...new Set(collection.nodeIds.flatMap((id) => productsByNodeId.get(id) ?? []))]
    if (members.length > 0) {
      model.rel('IFCRELASSIGNSTOGROUP', `${collection.id}:members`, members, null, group)
    }
  }

  // ── Spatial containment ──────────────────────────────────────────────
  const allContexts: SpatialContext[] = [
    ...siteContexts.values(),
    ...buildingContexts.values(),
    ...storeyContexts.values(),
  ]
  for (const context of allContexts) {
    if (context.contained.length === 0) continue
    model.rel(
      'IFCRELCONTAINEDINSPATIALSTRUCTURE',
      `contains:${context.seed}`,
      context.contained,
      context.ref,
    )
  }

  quantityCount += model.flushStoredSets()

  const ifc = step.serialize({
    description: 'ViewDefinition [DesignTransferView_V1.0]',
    fileName: `${projectName}.ifc`,
    timestamp: timestamp.toISOString().replace(/\.\d{3}Z$/, ''),
    author: input.author?.trim() || '',
    organization: input.organization?.trim() || '',
    preprocessor: 'Pascal IFC writer',
    originatingSystem: 'Pascal Editor',
    schema: 'IFC4',
  })

  return {
    ifc,
    summary: {
      elements: elementCounts,
      skipped,
      psets: psetCounts,
      quantities: { written: quantityCount, netFloorArea },
      spacesDerived,
      settings: { junctionTrim, wallTop },
      ...(substitutions.length ? { substitutions } : {}),
    },
  }
}

/** IFC defined types over INTEGER: written without a decimal point. */
const INTEGER_TYPES = new Set([
  'IFCINTEGER',
  'IFCPOSITIVEINTEGER',
  'IFCTIMESTAMP',
  'IFCDAYINMONTHNUMBER',
  'IFCDAYINWEEKNUMBER',
  'IFCMONTHINYEARNUMBER',
  'IFCINTEGERCOUNTRATEMEASURE',
])

const CEILING_THICKNESS = 0.01

/** Whether every vertex lies in [bottom, top] (storey-local Z); true without geometry. */
function withinBand(sets: readonly TriangleSet[], bottom: number, top: number): boolean {
  for (const set of sets) {
    for (let i = 2; i < set.positions.length; i += 3) {
      const z = set.positions[i]!
      if (z < bottom - 0.005 || z > top + 0.005) return false
    }
  }
  return true
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

/** Columns whose rendered shape is a plain prism; ornate ones export their mesh. */
function isPlainColumn(column: ColumnNode): boolean {
  return (
    column.style === 'plain' &&
    column.shaftProfile === 'straight' &&
    column.baseStyle === 'none' &&
    column.capitalStyle === 'none' &&
    (column.supportStyle ?? 'vertical') === 'vertical' &&
    ['round', 'square', 'rectangular'].includes(column.crossSection)
  )
}

/** Serialize a Pascal scene graph as IFC4 STEP text. */
export function exportSceneToIfc(input: IfcExportInput): string {
  return buildIfcExport(input).ifc
}
