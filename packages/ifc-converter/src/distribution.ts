import {
  AnyNode,
  bimClassOf,
  corePorts,
  downspoutLink,
  ELEMENT_CLASSES,
  isDrain,
  isPortNode,
  linkedPortLinks,
  type AnyNode as Node,
  outletLink,
  PORT_NODE_KINDS,
  type RoofSegmentNode,
  SiteNode,
  setPortLink,
} from '@pascal-app/core'
import * as IFC from 'web-ifc'
import type { indexIfcElements } from './element-import'
import { bool, enumValue, type IfcModel, label, length, text } from './export/ifc-model'
import { type StepRef, type StepValue, typed } from './export/step'
import { drainagePorts } from './roof-products'

// Explicit allowlists keep IFC identity properties out of the graph, metadata and reference fields.
// Paths and poses use the same storey-local metres as the tessellated product.
const lengths = [
  'diameter',
  'diameter2',
  'width',
  'height',
  'width2',
  'height2',
  'depth',
  'panelWidth',
  'panelHeight',
  'armLengthM',
  'hangerSpacing',
  'hangerMaxReach',
  'collarDiameter',
  'collarWidth',
  'collarHeight',
  'supplyDiameter',
  'supplyWidth',
  'supplyHeight',
  'returnDiameter',
  'returnWidth',
  'returnHeight',
  'liquidDiameter',
  'suctionDiameter',
]
const numbers = ['angle', 'branchAngle', 'damperAngle', 'roll', 'insulationR', 'surfaceRotation']
const names = [
  'system',
  'shape',
  'shape2',
  'fittingType',
  'pipeMaterial',
  'ductMaterial',
  'equipmentType',
  'terminalType',
  'mount',
  'collarShape',
  'supplyShape',
  'returnShape',
  'hangerStyle',
  'inletShape',
  'outletShape',
  'cleanoutStyle',
  'supportSlabId',
]
const flags = ['autoHangers', 'insulated', 'seamDetail']
const compound = [
  'path',
  'position',
  'rotation',
  'hangerOverrides',
  'wallAttachment',
  'surfaceBinding',
  'slots',
]
const siteLengths = ['sightTriangle', 'contourInterval']
const siteData = ['terrainContours', 'polygon', 'terrain', 'parcel']
type Fields = Record<string, unknown>
export function distributionProperties(node: Node): Array<[string, StepValue]> {
  const site = node.type === 'site'
  if (!site && !isPortNode(node)) return []
  const values = node as unknown as Fields
  const entries: Array<[string, StepValue]> = []
  for (const field of site ? siteLengths : lengths) {
    const value = values[field]
    if (typeof value === 'number') entries.push([field, length(value)])
  }
  if (site) {
    if (node.parcel?.lotArea !== undefined)
      entries.push(['lotArea', typed('IFCAREAMEASURE', node.parcel.lotArea)])
  } else {
    for (const field of names) {
      const value = values[field]
      if (typeof value === 'string') entries.push([field, label(value)])
    }
    for (const field of numbers) {
      const value = values[field]
      if (typeof value === 'number') entries.push([field, typed('IFCREAL', value)])
    }
    for (const field of flags) {
      const value = values[field]
      if (typeof value === 'boolean') entries.push([field, bool(value)])
    }
  }
  for (const field of site ? siteData : compound) {
    const value = values[field]
    if (value !== undefined) entries.push([field, text(JSON.stringify(value))])
  }
  return entries
}

function readProperties(values: Fields, site: boolean) {
  const result: Fields = {}
  for (const key of site ? siteLengths : [...lengths, ...names, ...numbers])
    if (Object.hasOwn(values, key)) result[key] = values[key]
  if (!site)
    for (const key of flags) {
      const value = values[key]
      if (value !== undefined) result[key] = value === true || value === 'T' || value === 1
    }
  for (const key of site ? siteData : compound) {
    const value = values[key]
    if (typeof value === 'string') result[key] = JSON.parse(value)
  }
  return result
}

export function readSiteProperties(node: SiteNode, values: Fields) {
  try {
    const data = readProperties(values, true)
    if (typeof values.lotArea === 'number')
      data.parcel = { ...(data.parcel as Fields), lotArea: values.lotArea }
    return SiteNode.parse({ ...node, ...data })
  } catch {
    return node
  }
}

export function readDistributionProduct(
  type: string,
  entity: string,
  values: Fields,
  base: Fields,
) {
  if (!(PORT_NODE_KINDS as readonly string[]).includes(type)) return
  if (!('path' in values || 'position' in values)) return
  try {
    const node = AnyNode.parse({
      ...readProperties(values, false),
      ...base,
      type,
      containedIn: base.parentId,
      shapeSource: { kind: 'native', recipeId: type },
      links: [],
    })
    if (isPortNode(node) && ELEMENT_CLASSES[bimClassOf(node)].ifcClass.toUpperCase() === entity)
      return node
  } catch {
    // Preserve an unsupported or malformed product as a reported mesh.
  }
}

export function writeDistributionPorts(
  model: IfcModel,
  nodes: Readonly<Record<string, Node>>,
  products: Map<string, StepRef[]>,
  placement: (node: Node) => StepRef,
  toStorey: (segment: RoofSegmentNode, point: [number, number, number]) => [number, number, number],
) {
  const ports = new Map<string, StepRef>()
  const key = (owner: string, id: string) => JSON.stringify([owner, id])
  for (const [id, refs] of products) {
    const node = nodes[id]
    if (!node || (!isPortNode(node) && !isDrain(node)) || !refs[0]) continue
    const nested: StepRef[] = []
    for (const port of isDrain(node)
      ? drainagePorts(node, nodes, toStorey)
      : (corePorts(node) ?? [])) {
      const [x, y, z] = port.position
      const [dx, dy, dz] = port.direction
      const frame = model.step.add(
        'IFCAXIS2PLACEMENT3D',
        model.point3([x, -z, y]),
        model.direction([dx, -dz, dy]),
        model.direction(Math.abs(dx) > 0.99 ? [0, 1, 0] : [1, 0, 0]),
      )
      const local = model.step.add('IFCLOCALPLACEMENT', placement(node), frame)
      const seed = key(id, port.id)
      const ref = model.step.add(
        'IFCDISTRIBUTIONPORT',
        model.guid(seed),
        model.ownerHistory,
        port.id,
        null,
        port.system,
        local,
        null,
        enumValue('NOTDEFINED'),
        enumValue(port.system === 'supply' || port.system === 'return' ? 'DUCT' : 'PIPE'),
        enumValue('NOTDEFINED'),
      )
      ports.set(seed, ref)
      nested.push(ref)
      model.propertySet(
        seed,
        'PascalPort',
        [
          ['Diameter', length(port.diameter)],
          ['Width', port.width === undefined ? null : length(port.width)],
          ['Height', port.height === undefined ? null : length(port.height)],
        ],
        [ref],
      )
    }
    if (nested.length) model.rel('IFCRELNESTS', `${id}:ports`, refs[0], nested)
  }
  for (const id of products.keys()) {
    const node = nodes[id]
    if (!node || (!isPortNode(node) && !isDrain(node))) continue
    for (const link of isDrain(node)
      ? node.links
      : linkedPortLinks(node, (target) => nodes[target])) {
      if (id >= link.target) continue
      const source = key(id, link.port)
      const target = key(link.target, link.targetPort)
      const a = ports.get(source)
      const b = ports.get(target)
      if (a && b) model.rel('IFCRELCONNECTSPORTS', `${source}:${target}`, a, b, null)
    }
  }
}

export function readDistributionLinks(
  index: ReturnType<typeof indexIfcElements>,
  nodes: Record<string, Node>,
  ids: ReadonlyMap<number, string>,
) {
  const owners = new Map<number, string>()
  for (const id of index.ids.get(IFC.IFCRELNESTS) ?? []) {
    const rel = index.read(id)
    const owner = ids.get(rel.RelatingObject?.value)
    if (owner) for (const child of rel.RelatedObjects ?? []) owners.set(child.value, owner)
  }
  for (const id of index.ids.get(IFC.IFCRELCONNECTSPORTTOELEMENT) ?? []) {
    const rel = index.read(id)
    const owner = ids.get(rel.RelatedElement?.value)
    if (owner) owners.set(rel.RelatingPort?.value, owner)
  }
  for (const id of index.ids.get(IFC.IFCRELCONNECTSPORTS) ?? []) {
    const rel = index.read(id)
    const a = rel.RelatingPort?.value
    const b = rel.RelatedPort?.value
    const left = owners.get(a)
    const right = owners.get(b)
    if (!left || !right || left === right) continue
    const source = nodes[left]
    const target = nodes[right]
    const from = index.read(a).Name?.value
    const to = index.read(b).Name?.value
    if (isDrain(source) && isDrain(target)) {
      const run = source.type === 'gutter' ? source : target
      const drop = source.type === 'downspout' ? source : target
      const outlet = source === run ? from : to
      if (
        run.type !== 'gutter' ||
        drop.type !== 'downspout' ||
        run.parentId !== drop.parentId ||
        (source === run ? to : from) !== 'top' ||
        drop.links.length ||
        run.links.some((l) => l.port === outlet)
      )
        continue
      const key = run.outlets.find((o) => `outlet:${o.id}` === outlet)?.id
      if (key) {
        run.links.push(outletLink(drop.id, key))
        drop.links.push(downspoutLink(run.id, key))
      }
      continue
    }
    if (!source || !target || !isPortNode(source) || !isPortNode(target)) continue
    if (
      !corePorts(source)?.some((p) => p.id === from) ||
      !corePorts(target)?.some((p) => p.id === to)
    )
      continue
    for (const update of setPortLink((key) => nodes[key], left, from, right, to, 'linked')) {
      const node = nodes[update.id]
      if (node && isPortNode(node)) node.links = update.data.links
    }
  }
}
