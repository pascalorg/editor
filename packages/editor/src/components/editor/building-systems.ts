import {
  type AnyNode,
  type AnyNodeId,
  buildSceneIndex,
  isFurnishing,
  isSiteDetail,
  roofParts,
  type SceneEntry,
  sceneRoles,
} from '@pascal-app/core'

export type SystemGroup = {
  key: string
  name: string
  category: string
  parentKey?: string
  discipline?: string
  bucket?: boolean
  ids: AnyNodeId[]
  children: SystemGroup[]
}

type Nodes = Readonly<Record<string, AnyNode>>
type Collections = Readonly<Record<string, { name: string; nodeIds: readonly string[] }>>
const label = (s: string) =>
  s
    .replace(/^sys-(?:hvac|plumbing|electrical|lowvoltage)-/, '')
    .replace(/[-_]/g, ' ')
    .replace(/^\w/, (v) => v.toUpperCase())
    .replace(/\bahu\b/gi, 'AHU')
    .replace(/\bdwv\b/gi, 'DWV')
const nonspatial = new Set(['building', 'level', 'site', 'zone', 'element-type'])
const serviceNames = new Set(['HVAC', 'Plumbing', 'Electrical', 'Pipework', 'Fire protection'])
type Evidence = {
  role?: string
  layer?: string
  context?: string
  sourceId?: string
  category?: string
  group?: string
  from?: string
  to?: string
}
function bim(n: AnyNode) {
  return (n.metadata?.bim ?? {}) as Evidence
}
function sourceFamily(d: Evidence) {
  const source =
    typeof d.sourceId === 'string' && d.sourceId.includes('/')
      ? d.sourceId.split('/')[0]
      : undefined
  return source?.startsWith('sys-') ? source : undefined
}
function buildingOf(r: SceneEntry, nodes: Nodes) {
  const level = r.levelId ? nodes[r.levelId] : null
  return level?.parentId ?? ''
}
const names: Record<string, string> = {
  mep: 'MEP systems',
  roof: 'Roof',
  architecture: 'Architecture',
  structure: 'Structure',
  furniture: 'Furniture & fittings',
  site: 'Site & landscape',
  spatial: 'Spaces & levels',
  references: 'Types & references',
}
export function buildBuildingSystems(nodes: Nodes, collections: Collections = {}) {
  const entries = buildSceneIndex(nodes)
  const byId = new Map<string, SceneEntry>(),
    byKey = new Map<string, SystemGroup>(),
    membership = new Map<string, SystemGroup>()
  const groups: SystemGroup[] = []
  const collection = new Map<string, string>()
  for (const c of Object.values(collections))
    for (const id of c.nodeIds) if (!collection.has(id)) collection.set(id, c.name)
  const layerById = new Map<string, string>()
  const physical = new Set<AnyNodeId>()
  const multipleBuildings = entries.filter((r) => sceneRoles.building.entry(r)).length > 1
  const hints = new Map<string, string>()
  const identity = new Map<string, string>()
  const add = (r: SceneEntry, layer: string, cat: string, ...path: string[]) => {
    layerById.set(r.id, layer)
    if (r.visible && !nonspatial.has(r.kind)) physical.add(r.id)
    let key = cat
    let parent: SystemGroup | undefined
    for (const [index, name] of [names[cat]!, ...path].entries()) {
      if (index > 0)
        key +=
          '/' +
          encodeURIComponent(index === 2 && cat === 'mep' ? (identity.get(r.id) ?? name) : name)
      let group: SystemGroup | undefined = byKey.get(key)
      if (!group) {
        group = {
          key,
          name,
          ids: [],
          category: cat,
          children: [],
          parentKey: parent?.key,
          discipline: cat === 'mep' && index > 0 ? path[0] : undefined,
        }
        byKey.set(key, group)
        if (parent) parent.children.push(group)
        else groups.push(group)
      }
      group.ids.push(r.id)
      parent = group
    }
    membership.set(r.id, parent!)
  }
  for (const r of entries) {
    byId.set(r.id, r)
    const n = nodes[r.id]!,
      d = bim(n),
      c = collection.get(r.id)
    const asset = r.assetCategory?.toLowerCase() ?? r.kind
    const family = sourceFamily(d)
    if (
      c === 'Delivery reference' ||
      c === 'Roof source reference' ||
      c === 'Patio roof reference' ||
      sceneRoles.elementType.entry(r)
    ) {
      add(
        r,
        'Reference',
        'references',
        sceneRoles.elementType.entry(r) ? 'Reusable types' : (c ?? 'Delivery reference'),
      )
      continue
    }
    if (nonspatial.has(r.kind)) {
      add(r, 'Spaces', 'spatial', sceneRoles.zone.entry(r) ? 'Rooms' : label(r.kind))
      continue
    }
    if (d.layer === 'context') {
      const section = d.context || 'Terrain'
      add(r, section, 'site', section)
      continue
    }
    if (c === 'Framing' || d.group === 'Framing') {
      const category = d.category || r.kind
      if (category === 'roof-truss' || category === 'roof-junction-member') {
        add(
          r,
          'Roof framing',
          'roof',
          'Roof framing',
          family ? label(family.replace(/^sys-roof-/, '')) : label(category),
        )
      } else add(r, 'Framing', 'structure', 'Framing', label(category))
      continue
    }
    if (c === 'Roof' || Object.hasOwn(roofParts, asset) || r.ifcClass === 'IfcRoof') {
      const part = d.category || asset
      const section = roofParts[part] ?? (part === 'architecture' ? 'Roof surfaces' : label(part))
      add(r, 'Roof', 'roof', section)
      continue
    }
    if (r.discipline || (c && serviceNames.has(c))) {
      const trade = r.discipline || c!
      const hint =
        typeof d.from === 'string' && typeof d.to === 'string'
          ? `${d.from} → ${d.to}`
          : typeof d.sourceId === 'string'
            ? d.sourceId.split('/').at(-1)
            : undefined
      if (hint) {
        hints.set(r.id, hint)
        r.search += ` ${hint.toLowerCase()}`
      }
      const buildingId = buildingOf(r, nodes)
      identity.set(
        r.id,
        JSON.stringify([
          buildingId,
          r.systemGroupId ?? null,
          r.systemGroupId ? null : (r.assetCategory ?? r.kind),
        ]),
      )
      const group = r.systemGroup ?? `Unassigned · ${label(r.assetCategory ?? r.kind)}`
      add(
        r,
        sceneRoles.item.node(n) ? 'Lighting & devices' : trade,
        'mep',
        trade,
        multipleBuildings && !r.systemGroup && buildingId
          ? `${group} · ${nodes[buildingId]?.name || buildingId}`
          : group,
      )
      if (!r.systemGroup) membership.get(r.id)!.bucket = true
      continue
    }
    if (c === 'Parcel' || isSiteDetail(n)) {
      add(r, 'Landscape', 'site', label(asset))
      continue
    }
    if (isFurnishing(r)) {
      add(r, 'Furniture', 'furniture', label(asset))
      continue
    }
    if (
      c === 'Structure' ||
      c === 'Insulation' ||
      ['beam', 'column', 'foundation-stem', 'slab-foundation', 'member'].includes(asset)
    ) {
      add(
        r,
        c === 'Insulation'
          ? 'Insulation'
          : asset === 'foundation-stem' || (c === 'Structure' && sceneRoles.item.node(n))
            ? 'Foundation reference'
            : 'Structure',
        'structure',
        label(asset),
      )
      continue
    }
    // The IFC tenant model includes the underside of the next structural floor.
    if (c === 'Ceilings' && asset === 'slab') {
      add(r, 'Overhead slab', 'architecture', 'Overhead slab')
      continue
    }
    const layer =
      n.metadata?.selection3d === 'pass-through' ||
      ['wall-cladding', 'siding', 'tile'].includes(asset)
        ? 'Cladding'
        : r.ifcClass === 'IfcWall'
          ? 'Walls'
          : asset === 'ceiling'
            ? 'Ceilings'
            : asset === 'slab'
              ? 'Floors'
              : c && c !== 'Authored details' && c !== 'Floors and ceilings'
                ? c
                : label(asset)
    add(r, layer, 'architecture', layer)
  }
  const order = Object.keys(names)
  groups.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
  for (const group of byKey.values())
    group.children.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  return { entries, groups, byKey, byId, membership, layerById, physical, hints }
}
