import {
  type AnyNode,
  ChimneyNode,
  CupolaNode,
  DoorNode,
  DownspoutNode,
  downspoutMount,
  GutterNode,
  isNativeConstruction,
  outletPosition,
  RoofNode,
  RoofSegmentNode,
  resolveGutterFrameEaveY,
  resolveGutterOutlets,
  roofVentConstructors,
  SkylightNode,
  SolarPanelNode,
  WindowNode,
} from '@pascal-app/core'
import { label, length, text } from './export/ifc-model'
import { type StepValue, typed } from './export/step'

const products = {
  chimney: [ChimneyNode, 'IFCCHIMNEY'],
  cupola: [CupolaNode, 'IFCDISCRETEACCESSORY'],
  'solar-panel': [SolarPanelNode, 'IFCSOLARDEVICE'],
  'box-vent': [roofVentConstructors['box-vent'], 'IFCAIRTERMINAL'],
  'eyebrow-vent': [roofVentConstructors['eyebrow-vent'], 'IFCAIRTERMINAL'],
  'ridge-vent': [roofVentConstructors['ridge-vent'], 'IFCAIRTERMINAL'],
  'turbine-vent': [roofVentConstructors['turbine-vent'], 'IFCAIRTERMINAL'],
  roof: [RoofNode, 'IFCROOF'],
  'roof-segment': [RoofSegmentNode, 'IFCSLAB'],
  gutter: [GutterNode, 'IFCPIPESEGMENT'],
  downspout: [DownspoutNode, 'IFCPIPESEGMENT'],
  skylight: [SkylightNode, 'IFCWINDOW'],
  door: [DoorNode, 'IFCDOOR'],
  window: [WindowNode, 'IFCWINDOW'],
} as const
type Kind = keyof typeof products
type Fields = Record<string, unknown>
const dimension = new Set([
  'length',
  'width',
  'depth',
  'height',
  'overhang',
  'wallHeight',
  'deckThickness',
  'size',
  'diameter',
  'standoff',
  'thickness',
  'hoodOverhang',
  'capHeight',
  'capGap',
  'baseInset',
  'baseHeight',
  'cornerBevel',
  'neckHeight',
  'baseOverhang',
  'panelWidth',
  'panelHeight',
  'gapX',
  'gapY',
  'standoffHeight',
  'capOverhang',
  'capThickness',
  'flueHeight',
  'flueDiameter',
  'flueWallThickness',
  'shoulderHeight',
  'shoulderExtent',
  'bandHeight',
  'bandExtent',
  'bandOffset',
  'cricketLength',
  'cricketHeight',
  'panelDepth',
  'panelOffsetTop',
  'panelMargin',
  'heightAboveRidge',
  'cutoutOffset',
  'bodyHollowDepth',
  'bodyHollowMargin',
  'frameThickness',
  'frameDepth',
  'glassThickness',
  'lanternHeight',
  'trackWidth',
  'motorHousingSize',
  'curbHeight',
])
// Only recipe fields cross this boundary. Ownership comes from IFC aggregation,
// outlet links from IfcRelConnectsPorts, and the segment from the mounting reference.
const omit = new Set(
  'object type id parentId name metadata camera children visible links hostedBy containedIn supportedBy partOf shapeSource typeId contracts placements aperture params base top planBinding scale bimClass source wallId dormerId roofSegmentId'.split(
    ' ',
  ),
)
function fields(type: Kind) {
  return Object.keys(products[type][0].shape).filter((key) => !omit.has(key))
}
export function roofProperties(node: AnyNode): Array<[string, StepValue]> {
  const recipe = node.type === 'roof-vent' ? node.shapeSource.recipeId : node.type
  if (!Object.hasOwn(products, recipe)) return []
  const type = recipe as Kind
  const data = node as Fields
  const opening = type === 'skylight' || type === 'door' || type === 'window'
  if (
    !isNativeConstruction(node) ||
    (opening && !data.roofSegmentId && !node.parentId?.startsWith('rseg_'))
  )
    return []
  const result: Array<[string, StepValue]> = [['RoofRecipe', label(type)]]
  const host = data.roofSegmentId ?? node.parentId
  if (typeof node.metadata?.generatedBy === 'string')
    result.push(['RoofGenerator', label(node.metadata.generatedBy)])
  if (
    (opening || data.roofSegmentId || type === 'downspout' || type === 'gutter') &&
    typeof host === 'string'
  )
    result.push(['RoofHost', label(host)])
  for (const key of fields(type)) {
    const value = data[key]
    if (value === undefined) continue
    result.push([
      key,
      typeof value === 'number'
        ? dimension.has(key)
          ? length(value)
          : typed('IFCREAL', value)
        : text(JSON.stringify(value)),
    ])
  }
  return result
}
export function readRoofProduct(type: string, entity: string, values: Fields, base: Fields) {
  const recipe = values.RoofRecipe
  if (typeof recipe !== 'string' || !Object.hasOwn(products, recipe)) return
  if (type !== (Object.hasOwn(roofVentConstructors, recipe) ? 'roof-vent' : recipe)) return
  const kind = recipe as Kind
  const [schema, expected] = products[kind]
  if (entity !== expected) return
  const data: Fields = {}
  try {
    for (const field of fields(kind)) {
      const value = values[field]
      if (typeof value === 'number') data[field] = value
      else if (typeof value === 'string') data[field] = JSON.parse(value)
    }
    if (typeof values.RoofHost === 'string' && type !== 'downspout')
      data.roofSegmentId = base.parentId
    const metadata = { ...(base.metadata as Fields) }
    if (typeof values.RoofGenerator === 'string') metadata.generatedBy = values.RoofGenerator
    return schema.parse({ ...data, ...base, metadata })
  } catch {
    // A malformed recipe is still importable as the product's tessellation.
    return
  }
}
type Vec3 = [number, number, number]
export function drainagePorts(
  node: GutterNode | DownspoutNode,
  nodes: Readonly<Record<string, AnyNode>>,
  toStorey: (segment: RoofSegmentNode, point: Vec3) => Vec3,
) {
  const segment = node.parentId ? nodes[node.parentId] : undefined
  const drop = node.type === 'downspout' ? downspoutMount(node) : undefined
  const gutter = drop ? nodes[drop.gutterId ?? ''] : node
  if (segment?.type !== 'roof-segment' || gutter?.type !== 'gutter') return []
  const eaveY = resolveGutterFrameEaveY(gutter, segment, nodes)
  return resolveGutterOutlets(gutter)
    .filter((o) => !drop || o.id === drop.outletId)
    .map((o) => ({
      id: drop ? 'top' : `outlet:${o.id}`,
      system: 'drainage',
      position: toStorey(segment, outletPosition(gutter, segment, o, eaveY)),
      direction: [0, drop ? 1 : -1, 0] as Vec3,
      diameter: node.type === 'downspout' ? node.diameter : o.bore * 2,
      width: undefined,
      height: undefined,
    }))
}
