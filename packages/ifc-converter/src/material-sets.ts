import { Assembly, LayerRole, ProfileSet } from '@pascal-app/core'
import * as IFC from 'web-ifc'
import { referencedIds } from './element-properties'

type Read = (id: number) => ReturnType<IFC.IfcAPI['GetLine']>
type Sets = { layerSet?: Assembly; profileSet?: ProfileSet }

function readSection(read: Read, id: number, unit: number) {
  const item = read(id)
  const p = read(item.Profile.value)
  const length = (field: string) => p[field]?.value * unit
  const material = item.Material?.value ? read(item.Material.value).Name?.value : undefined
  const name = p.ProfileName?.value
  const web = length('WebThickness'),
    flange = length('FlangeThickness')
  const section = () => {
    switch (p.type) {
      case IFC.IFCISHAPEPROFILEDEF:
        return {
          kind: name === 'HEB' || name === 'W' ? name : 'I',
          width: length('OverallWidth'),
          depth: length('OverallDepth'),
          web,
          flange,
        }
      case IFC.IFCUSHAPEPROFILEDEF:
      case IFC.IFCTSHAPEPROFILEDEF:
        return {
          kind: p.type === IFC.IFCUSHAPEPROFILEDEF ? 'C' : 'T',
          width: length('FlangeWidth'),
          depth: length('Depth'),
          web,
          flange,
        }
      case IFC.IFCLSHAPEPROFILEDEF:
        return {
          kind: 'L',
          width: p.Width ? length('Width') : length('Depth'),
          depth: length('Depth'),
          thickness: length('Thickness'),
        }
      case IFC.IFCRECTANGLEHOLLOWPROFILEDEF:
        return {
          kind: 'RHS',
          width: length('XDim'),
          depth: length('YDim'),
          thickness: length('WallThickness'),
        }
      case IFC.IFCCIRCLEHOLLOWPROFILEDEF:
        return { kind: 'CHS', diameter: 2 * length('Radius'), thickness: length('WallThickness') }
      case IFC.IFCARBITRARYCLOSEDPROFILEDEF: {
        const curve = read(p.OuterCurve.value)
        const points = referencedIds(curve.Points).map((id) =>
          read(id).Coordinates.map((n: { value: number }) => n.value * unit),
        )
        if (points.length && points[0][0] === points.at(-1)[0] && points[0][1] === points.at(-1)[1])
          points.pop()
        return { kind: 'polygon', points }
      }
    }
  }
  return ProfileSet.safeParse({ ...section(), ...(material ? { material } : {}) }).data
}

function readLayers(read: Read, ids: number[], unit: number) {
  const used = new Set<string>()
  const layers = ids.map((id, i) => {
    const row = read(id)
    const label = row.Name?.value
    const core = row.Category?.value === 'LoadBearing'
    const role =
      LayerRole.safeParse(row.Description?.value).data ??
      (core ? 'structure' : row.Category?.value === 'Insulation' ? 'insulation' : 'finish')
    let key =
      typeof label === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(label) ? label : `layer-${i + 1}`
    while (used.has(key)) key = `layer-${id}-${used.size}-${i++}`
    used.add(key)
    const material = row.Material?.value ? read(row.Material.value).Name?.value : undefined
    return {
      id: key,
      role,
      thickness: row.LayerThickness.value * unit,
      ...(core ? { core: true } : {}),
      ...(material && material.length <= 40 && material !== role ? { material } : {}),
    }
  })
  // A single anonymous wall body carries only the usage offset.
  if (layers.length === 1 && layers[0]?.id === 'Core' && layers[0].material === 'Wall') return
  if (layers.some((l) => l.thickness > 0)) return Assembly.safeParse({ layers }).data
}

export function readMaterialSets(read: Read, relations: number[], unit: number) {
  const sets = new Map<number, Sets>()
  for (const id of relations) {
    try {
      const rel = read(id)
      const usage = read(rel.RelatingMaterial.value)
      const ref = usage.ForLayerSet ?? usage.ForProfileSet
      const set = ref ? read(ref.value) : usage
      const profiles = referencedIds(set.MaterialProfiles)
      const profileSet = profiles.length === 1 ? readSection(read, profiles[0]!, unit) : undefined
      const layerSet = set.MaterialLayers
        ? readLayers(read, referencedIds(set.MaterialLayers), unit)
        : undefined
      if (!layerSet && !profileSet) continue
      for (const owner of referencedIds(rel.RelatedObjects)) {
        const fields = sets.get(owner) ?? {}
        if (profileSet) fields.profileSet = profileSet
        if (layerSet) fields.layerSet = layerSet
        sets.set(owner, fields)
      }
    } catch {
      // A damaged association never displaces the imported product geometry.
    }
  }
  return sets
}

export function typeConstruction(read: Read, type: number): Sets | undefined {
  try {
    for (const id of referencedIds(read(type).HasPropertySets)) {
      const set = read(id)
      if (set.Name?.value !== 'Pascal') continue
      for (const ref of referencedIds(set.HasProperties)) {
        const property = read(ref)
        if (property.Name?.value !== 'BuildUp') continue
        const data = JSON.parse(property.NominalValue.value)
        const result: Sets = {}
        if (data.layerSet) {
          const assembly = Assembly.parse(data.layerSet)
          if (!assembly.layers.some((layer) => layer.thickness > 0)) return
          result.layerSet = assembly
        }
        if (data.profileSet) result.profileSet = ProfileSet.parse(data.profileSet)
        return result
      }
    }
  } catch {
    // Keep the standard association when extension data is damaged.
  }
}
