import { declaredClass } from '../registry/registry'
import type { AnyNode, AnyNodeId } from '../schema'
import type { Distribution } from '../schema/base'
import { isNativeConstruction } from '../schema/element-base-kinds'
import { bimClassOf, ELEMENT_CLASSES, isElementNode } from '../schema/element-classes'
import { sceneRoles } from '../schema/types'

import { resolveDistributionGroups } from './distribution-groups'

/** Explicit opt-in for imported building inspections. Never infer this from a name or collection. */
export function inspectionInfo(site: Pick<AnyNode, 'type' | 'metadata'> | null | undefined) {
  const value = sceneRoles.site.node(site) ? site.metadata?.inspection : undefined
  if (
    !value ||
    typeof value !== 'object' ||
    !('key' in value) ||
    typeof value.key !== 'string' ||
    !value.key.trim() ||
    !('source' in value) ||
    typeof value.source !== 'string' ||
    !value.source.trim()
  )
    return
  // Return the original reference so scene selectors remain stable.
  return value as { key: string; source: string }
}

type Nodes = Readonly<Record<string, AnyNode>>
type Run = NonNullable<Distribution['run']>
type Trade = NonNullable<Distribution['discipline']>
export type SceneEntry = Distribution & {
  id: AnyNodeId
  name: string
  kind: string
  assetCategory?: string
  catalogId?: string
  systemGroupId?: string
  systemGroup?: string
  groupBasis?:
    | 'Recorded system'
    | 'Served device'
    | 'Source family'
    | 'Network host'
    | 'IFC ports'
    | 'Assembly part'
  systemNames?: string[]
  furnishing?: boolean
  ifcClass?: string
  lengthM?: number
  lengthBasis?: string
  basis?: string
  manufacturer?: string
  fieldVerified?: boolean
  confidence?: string
  levelId?: string
  hostId?: string
  room?: string
  issue?: string
  guid?: string
  visible: boolean
  search: string
}
const text = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : undefined)
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const runClass: Record<Run, string> = {
  pipe: 'IfcPipeSegment',
  duct: 'IfcDuctSegment',
  cable: 'IfcCableSegment',
  carrier: 'IfcCableCarrierSegment',
}
const runs: Record<string, Run> = {
  'pipe-segment': 'pipe',
  'duct-segment': 'duct',
  'cable-segment': 'cable',
  'cable-carrier-segment': 'carrier',
  lineset: 'pipe',
  'liquid-line': 'pipe',
}
const groups = new Set<Trade>([
  'HVAC',
  'Electrical',
  'Plumbing',
  'Fire protection',
  'Pipework',
  'Other',
])
const classes = new Map(Object.entries(ELEMENT_CLASSES).map(([k, v]) => [k, v.ifcClass]))
const assetClasses = new Map<string, string>(
  Object.entries({
    furniture: 'IfcFurniture',
    'duct-terminal': 'IfcAirTerminal',
    balustrade: 'IfcRailing',
    'site-furniture': 'IfcFurniture',
    cabinet: 'IfcSystemFurnitureElement',
    casework: 'IfcSystemFurnitureElement',
    cabinetry: 'IfcSystemFurnitureElement',
    wall: 'IfcWall',
    'gable-wall': 'IfcWall',
    partition: 'IfcWall',
    'wall-cladding': 'IfcCovering',
    siding: 'IfcCovering',
    tile: 'IfcCovering',
    ceiling: 'IfcCovering',
    soffit: 'IfcCovering',
    insulation: 'IfcCovering',
    roof: 'IfcRoof',
    'light-fixture': 'IfcLightFixture',
    light: 'IfcLightFixture',
    column: 'IfcColumn',
    beam: 'IfcBeam',
    stair: 'IfcStair',
    handrail: 'IfcRailing',
    window: 'IfcWindow',
    appliance: 'IfcElectricAppliance',
  }),
)
const framingClasses = new Map<string, string>(
  Object.entries({
    'roof-truss': 'IfcMember',
    'roof-junction-member': 'IfcMember',
    stud: 'IfcMember',
    blocking: 'IfcMember',
    plate: 'IfcMember',
    sheathing: 'IfcCovering',
    membrane: 'IfcCovering',
  }),
)
const equipment = new Map<string, Trade>()
for (const [trade, list] of [
  [
    'Electrical',
    'alarm actuator controller sensor electric-generator solar-panel junction-box outlet protective-device lamp light-fixture switching-device transformer communications-appliance audio-visual-appliance motor-connection',
  ],
  [
    'HVAC',
    'hvac-equipment lineset liquid-line fan air-terminal air-terminal-box air-to-air-heat-recovery boiler burner coil chiller compressor condenser cooled-beam cooling-tower damper engine evaporator filter heat-exchanger humidifier space-heater tube-bundle unitary-equipment',
  ],
  [
    'Plumbing',
    'valve pump sanitary-terminal stack-terminal waste-terminal tank flow-meter interceptor',
  ],
  ['Fire protection', 'fire-suppression-terminal'],
  [
    'Other',
    'flow-fitting flow-segment flow-controller flow-terminal flow-treatment-device distribution-flow-element distribution-control-element',
  ],
] as const)
  for (const cls of list.split(' ')) equipment.set(cls, trade)

function runFor(kind: string, bim: Record<string, unknown>) {
  if (kind === 'flow-segment' && (bim.category === 'pipe' || bim.category === 'duct'))
    return bim.category
  return Object.hasOwn(runs, kind) ? runs[kind] : undefined
}
function discipline(
  kind: string,
  run: Run | undefined,
  bim: Record<string, unknown>,
): Trade | undefined {
  const group = text(bim.group) as Trade | undefined
  if (group && groups.has(group)) return group
  if (run === 'cable' || run === 'carrier' || /^(electric-|cable-)/.test(kind)) return 'Electrical'
  if (run === 'duct' || kind.startsWith('duct-')) return 'HVAC'
  return (
    equipment.get(kind) ?? (kind.startsWith('pipe-') || run === 'pipe' ? 'Pipework' : undefined)
  )
}

type Point = [number, number, number]
const point = (p: unknown): p is Point => Array.isArray(p) && p.length === 3 && p.every(finite)
export function pathMetres(path: readonly Point[]) {
  if (path.length < 2 || !path.every(point)) return undefined
  let metres = 0
  for (let i = 1; i < path.length; i++) {
    const [x, y, z] = path[i]!,
      a = path[i - 1]!
    metres += Math.hypot(x - a[0], y - a[1], z - a[2])
  }
  return metres > 0 && finite(metres) ? metres : undefined
}

// Each authored leg is one placement. The type and the template height are not extra legs.
export function profileLegs(n: AnyNode, nodes: Nodes) {
  if (!isElementNode(n)) return
  const type = n.typeId ? nodes[n.typeId] : undefined
  const def = sceneRoles.elementType.node(type) ? type : undefined
  const shape = n.shapeSource ?? def?.shapeSource
  if (shape?.kind !== 'recipe' || shape.recipeId !== 'pascal:extruded-profile') return
  const h = n.params.height ?? def?.params.height
  const heights = n.placements
    ? n.placements.rows
        .filter((row) => !row.suppressed)
        .map((row) => row.paramOverrides?.height ?? h)
    : [h]
  if (!heights.length || !heights.every((v): v is number => finite(v) && v > 0)) return
  return heights
}
function length(n: AnyNode, nodes: Nodes, bim: Record<string, unknown>) {
  if ('path' in n && Array.isArray(n.path)) {
    const lengthM = pathMetres(n.path as Point[])
    return lengthM ? { lengthM, lengthBasis: 'Centerline' } : { issue: 'Invalid centerline' }
  }
  const legs = profileLegs(n, nodes)
  if (legs) return { lengthM: legs.reduce((a, b) => a + b, 0), lengthBasis: 'Profile legs' }
  if (isElementNode(n) && n.placements) return { issue: 'No measurable placement legs' }
  // Distribution ports can include branches. Never infer a route from its bounding box.
  if (bim.basis === 'IFC4' && finite(bim.extrusionM) && bim.extrusionM > 0)
    return { lengthM: bim.extrusionM, lengthBasis: 'IFC extrusion' }
  if (Array.isArray(bim.centerline)) {
    const lengthM = pathMetres(bim.centerline)
    if (lengthM) return { lengthM, lengthBasis: 'Source centerline' }
  }
  const ports = bim.ports
  if (Array.isArray(ports) && ports.length === 2 && bim.basis === 'IFC4') {
    const lengthM = pathMetres([ports[0]?.point, ports[1]?.point])
    if (lengthM) return { lengthM, lengthBasis: 'IFC port span' }
  }
  return { issue: 'No measurable centerline' }
}

/** The row name of a node: a native construction keeps its kind, a general occurrence its class. */
export function entryKind(n: AnyNode): string {
  return isElementNode(n) && !isNativeConstruction(n) ? bimClassOf(n) : n.type
}

export function indexEntry(n: AnyNode, nodes: Nodes): SceneEntry {
  const bim = (n.metadata?.bim ?? {}) as Record<string, unknown>
  const mounting = n.metadata?.wallMount as { basis?: string; review?: string } | undefined
  const d = n.distribution
  const kind = entryKind(n)
  const asset = sceneRoles.item.node(n) ? text(n.asset?.category) : undefined
  const name = n.name || (sceneRoles.item.node(n) && n.asset?.name) || kind.replaceAll('-', ' ')
  // Some imported families put end caps in the same category as their pipe.
  const cap = kind === 'flow-segment' && bim.role === 'cleanout-cap'
  const run: Run | undefined =
    cap || bim.quantityOwner === false || sceneRoles.elementType.node(n)
      ? undefined
      : (d?.run ?? runFor(kind, bim))
  const declared = declaredClass(n)
  const ifcClass = cap
    ? 'IfcPipeFitting'
    : run
      ? runClass[run]
      : (text(bim.kind) ??
        classes.get(kind) ??
        assetClasses.get(asset?.toLowerCase() ?? kind) ??
        (bim.group === 'Framing' ? framingClasses.get(text(bim.category) ?? '') : undefined) ??
        (declared && ELEMENT_CLASSES[declared].ifcClass))
  const service =
    n.visible === false && bim.quantityOwner === false
      ? undefined
      : (d?.discipline ??
        discipline(kind, run, bim) ??
        (ifcClass === 'IfcLightFixture' || asset === 'device' || asset === 'light'
          ? 'Electrical'
          : asset === 'plumbing'
            ? 'Plumbing'
            : undefined))
  const parent = n.parentId ? nodes[n.parentId] : undefined
  const hostId =
    ('wallId' in n ? text(n.wallId) : undefined) ??
    (sceneRoles.item.node(n) ? n.roofSegmentId : undefined) ??
    ('surfaceBinding' in n ? n.surfaceBinding?.target : undefined) ??
    ('hostedBy' in n ? n.hostedBy?.hostId : undefined) ??
    text(bim.host) ??
    (parent && !['building', 'level', 'site'].includes(parent.type) ? parent.id : undefined)
  const levelId = level(n, nodes)
  const recordedSystems = Array.isArray(bim.systems)
    ? [...new Set(bim.systems.map(text).filter((s): s is string => !!s))]
    : []
  const system =
    text(d?.system) ??
    text(bim.circuit) ??
    text(bim.network) ??
    text(recordedSystems.join(' / ')) ??
    ('system' in n ? text(n.system) : undefined)
  const material = sceneRoles.pipeRun.node(n)
    ? n.pipeMaterial
    : sceneRoles.ductRun.node(n)
      ? n.ductMaterial
      : text(d?.material)
  const measurement = run ? length(n, nodes, bim) : undefined
  const basis =
    text(mounting?.basis) ??
    text(bim.basis) ??
    (sceneRoles.item.node(n) && n.source?.kind === 'script' ? 'Procedural' : undefined)
  const room = text(bim.room)
  const guid = text(bim.guid)
  const issue =
    text(bim.retainedReason) ??
    text(bim.review) ??
    text(mounting?.review) ??
    measurement?.issue ??
    (hostId && !nodes[hostId] ? 'Missing host' : undefined)
  const search = [
    n.id,
    name,
    kind,
    n.type,
    ifcClass,
    service,
    system,
    run,
    material,
    text(d?.specification),
    text(d?.comment),
    issue,
    room,
    guid,
    basis,
    hostId,
    asset,
    mounting?.basis && 'wall mounted',
    n.metadata?.presetId,
    bim.manufacturer,
    bim.confidence,
    bim.sourceId,
    Array.isArray(bim.sourceIds) && bim.sourceIds.filter(text).join(' '),
    sceneRoles.site.node(n) &&
      [
        n.address?.street,
        n.address?.city,
        n.address?.state,
        n.address?.zip,
        n.parcel?.county,
        n.parcel?.apn,
        n.parcel?.source,
        n.zone,
        n.dossier?.address?.formatted,
        bim.location,
      ]
        .filter(text)
        .join(' '),
    bim.sourceName,
    bim.role,
    bim.material,
    levelId && nodes[levelId]?.name,
    'typeId' in n ? n.typeId : undefined,
  ]
    .filter(text)
    .join(' ')
    .toLowerCase()
  return {
    id: n.id,
    name,
    kind,
    assetCategory: asset,
    catalogId: text(n.metadata?.presetId),
    furnishing: bim.furnishing === true || undefined,
    ifcClass,
    discipline: service,
    system,
    systemNames:
      recordedSystems.length > 1 && !text(d?.system) && !text(bim.circuit) && !text(bim.network)
        ? recordedSystems
        : undefined,
    material,
    specification: text(d?.specification),
    comment: text(d?.comment),
    run,
    ...measurement,
    basis,
    manufacturer: text(bim.manufacturer),
    confidence: text(bim.confidence),
    fieldVerified: typeof bim.fieldVerified === 'boolean' ? bim.fieldVerified : undefined,
    levelId,
    hostId,
    room,
    issue,
    guid,
    visible: n.visible !== false,
    search,
  }
}
function level(node: AnyNode, nodes: Nodes) {
  let parent: AnyNode | undefined = node
  const visited = new Set<string>()
  while (parent && !visited.has(parent.id)) {
    if (sceneRoles.level.node(parent)) return parent.id
    visited.add(parent.id)
    parent = parent.parentId ? nodes[parent.parentId] : undefined
  }
  return undefined
}

export function buildSceneIndex(nodes: Nodes): SceneEntry[] {
  const entries = Object.values(nodes).map((n) => indexEntry(n, nodes))
  resolveDistributionGroups(entries, nodes)
  return entries
}

/** Include hosted cabinetry and fittings even when grouped with authored details. */
export function isFurnishing(entry: SceneEntry) {
  const asset = entry.assetCategory?.toLowerCase() ?? entry.kind
  return (
    asset !== 'site-furniture' &&
    (entry.furnishing ||
      entry.ifcClass === 'IfcFurniture' ||
      entry.ifcClass === 'IfcSystemFurnitureElement' ||
      [
        'furniture',
        'fixture',
        'bath-fixture',
        'appliance',
        'cabinet',
        'shelf',
        'cabinetry',
      ].includes(asset))
  )
}

/** A display filter only. Keep routing and quantity evidence in the scene. */
export function isInferredDrain(node: AnyNode) {
  const bim = node.metadata?.bim as
    | { network?: string; basis?: string; fieldVerified?: boolean }
    | undefined
  return (
    bim?.network === 'sanitary-drain' && bim.basis === 'Inferred' && bim.fieldVerified === false
  )
}

export const roofParts: Readonly<Record<string, string>> = {
  roof: 'Roof surfaces',
  'roof-segment': 'Roof surfaces',
  'roof-assembly': 'Roof assemblies',
  'roof-tile': 'Tile finishes',
  'roof-deck': 'Deck & sheathing',
  'roof-equipment': 'Rooftop equipment',
  'roof-equipment-detail': 'Rooftop equipment',
  'roof-trim': 'Trim & edges',
  'roof-junction': 'Ridges & valleys',
  'roof-glazing': 'Roof windows',
  'roof-window-frame': 'Roof windows',
  'roof-terrace': 'Terraces',
  solar: 'Solar',
  'solar-detail': 'Solar',
  'solar-mount-rail': 'Solar',
  gutter: 'Drainage',
  downspout: 'Drainage',
  fascia: 'Trim & edges',
  soffit: 'Soffits',
  'gable-wall': 'Gables',
}
// Imported site work can also be catalog items or standalone paving slabs.
const exterior = new Set([
  'fence',
  'vegetation',
  'plant',
  'tree',
  'boulder',
  'landscape',
  'landscape-bed',
  'frontage-paving',
  'site-furniture',
  'retaining-wall',
  'driveway',
  'site',
  'site-wall',
])
const paving =
  /^(?:driveway|lot ground|bed (?:dg|river rock|artificial turf)|path entry|front entry walk|garage bank garden)\b/i

export function isSiteDetail(node: AnyNode) {
  if (sceneRoles.slab.node(node)) return paving.test(node.name ?? '')
  if (!sceneRoles.item.node(node)) return false
  const category = node.asset?.category?.toLowerCase() ?? ''
  return (
    exterior.has(category) ||
    (['sign', 'utility-box', 'wall', 'fixture'].includes(category) &&
      /\bassembly landscape\b/i.test(node.name ?? ''))
  )
}

/** Inferred switch legs and boxes can survive removal of a fixture option.
 * Keep the source accessible, including for inspection of the full circuit. */
export function isUnlinkedLighting(node: AnyNode) {
  if (node.type !== 'junction-box' && node.type !== 'cable-segment') return false
  const data = node.metadata?.bim as
    | {
        deviceRef?: string
        serves?: string
        role?: string
        confidence?: string
        basis?: string
        fieldVerified?: boolean
      }
    | undefined
  return !!(
    data &&
    !data.serves &&
    typeof data.deviceRef === 'string' &&
    data.deviceRef.startsWith('light-') &&
    (data.role === 'can-junction-box' || data.role === 'circuit-branch') &&
    data.confidence === 'low' &&
    data.fieldVerified === false &&
    /^inferred-/i.test(data.basis ?? '')
  )
}

export function optionalServiceLabel(drains: number, lighting: number) {
  if (lighting && drains) return 'inferred drains and unlinked lighting'
  if (lighting) return 'unlinked lighting'
  return drains ? 'inferred drains' : undefined
}
