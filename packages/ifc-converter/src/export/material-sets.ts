import {
  type Assembly,
  type ElementTypeNode,
  type ProfileSet,
  profileRings,
} from '@pascal-app/core'
import { enumValue, type IfcModel, logical, text } from './ifc-model'
import type { StepRef } from './step'

export function materialLayers(model: IfcModel, layers: Assembly['layers'], name?: string | null) {
  const step = model.step
  const items = layers.map((l) => {
    const category = l.core
      ? 'LoadBearing'
      : l.role === 'insulation'
        ? 'Insulation'
        : l.role === 'finish' || l.role === 'lining'
          ? 'Finish'
          : null
    return step.addShared(
      'IFCMATERIALLAYER',
      step.addShared('IFCMATERIAL', l.material ?? l.role, null, category),
      l.thickness,
      l.role === 'air' ? logical(true) : null,
      l.id,
      l.role,
      category,
      null,
    )
  })
  return step.addShared('IFCMATERIALLAYERSET', items, name, null)
}

/** The same section defines both the swept solid and its material profile. */
export function ifcSection(model: IfcModel, p: ProfileSet, body = true): StepRef {
  const step = model.step
  const area = enumValue('AREA')
  if (p.kind === 'polygon') {
    const ring = model.polyline2(body ? profileRings(p)[0]! : p.points, true)
    return step.addShared('IFCARBITRARYCLOSEDPROFILEDEF', area, p.kind, ring)
  }
  const common = [area, p.kind, null]
  if (p.kind === 'RHS')
    return step.addShared(
      'IFCRECTANGLEHOLLOWPROFILEDEF',
      ...common,
      p.width,
      p.depth,
      p.thickness,
      null,
      null,
    )
  if (p.kind === 'CHS')
    return step.addShared('IFCCIRCLEHOLLOWPROFILEDEF', ...common, p.diameter / 2, p.thickness)
  if ('thickness' in p)
    return step.addShared(
      'IFCLSHAPEPROFILEDEF',
      ...common,
      p.depth,
      p.width,
      p.thickness,
      null,
      null,
      null,
    )
  if (p.kind === 'C')
    return step.addShared(
      'IFCUSHAPEPROFILEDEF',
      ...common,
      p.depth,
      p.width,
      p.web,
      p.flange,
      null,
      null,
      null,
    )
  if (p.kind === 'T')
    return step.addShared(
      'IFCTSHAPEPROFILEDEF',
      ...common,
      p.depth,
      p.width,
      p.web,
      p.flange,
      null,
      null,
      null,
      null,
      null,
    )
  return step.addShared(
    'IFCISHAPEPROFILEDEF',
    ...common,
    p.width,
    p.depth,
    p.web,
    p.flange,
    null,
    null,
    null,
  )
}

export function associateSets(
  model: IfcModel,
  seed: string,
  products: StepRef[],
  layerSet?: Assembly | null,
  profileSet?: ProfileSet | null,
) {
  if (layerSet?.layers.length) {
    const set = materialLayers(model, layerSet.layers, layerSet.presetId)
    model.rel('IFCRELASSOCIATESMATERIAL', `${seed}:layers`, products, set)
  }
  if (profileSet) {
    const { step } = model
    const material = profileSet.material
      ? step.addShared('IFCMATERIAL', profileSet.material, null, null)
      : null
    const item = step.addShared(
      'IFCMATERIALPROFILE',
      profileSet.kind,
      null,
      material,
      ifcSection(model, profileSet, false),
      null,
      null,
    )
    const set = step.addShared('IFCMATERIALPROFILESET', profileSet.kind, null, [item], null)
    model.rel('IFCRELASSOCIATESMATERIAL', `${seed}:section`, products, set)
  }
}

/** IFC type objects own their property sets directly. Standard material
 * associations remain available to readers that do not know these details. */
export function constructionProperties(model: IfcModel, type: ElementTypeNode) {
  const { layerSet, profileSet } = type
  if (!layerSet && !profileSet) return null
  const property = model.step.add(
    'IFCPROPERTYSINGLEVALUE',
    'BuildUp',
    null,
    text(JSON.stringify({ layerSet, profileSet })),
    null,
  )
  return [
    model.step.add(
      'IFCPROPERTYSET',
      model.guid(`${type.id}:construction`),
      model.ownerHistory,
      'Pascal',
      null,
      [property],
    ),
  ]
}
