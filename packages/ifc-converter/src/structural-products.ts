import {
  AnyNode,
  ElementTypeNode,
  isGeneralElement,
  isNativeConstruction,
  type AnyNode as Node,
} from '@pascal-app/core'
import { text } from './export/ifc-model'
import type { StepValue } from './export/step'

type Fields = Record<string, unknown>
export function hasStructuralRecipe(kind: string): kind is keyof typeof sectionFields {
  return Object.hasOwn(sectionFields, kind)
}
export function isStructuralKind(
  kind: string,
): kind is keyof typeof sectionFields | 'member' | 'plate' {
  return hasStructuralRecipe(kind) || kind === 'member' || kind === 'plate'
}

// Only declarative construction values travel in the product property set.
// Spatial ownership, typing and IFC identity come from IFC relationships.
const sectionFields = {
  beam: 'section start end width depth size plies material placement topElevation',
  slab: 'assembly polygon holes holeMetadata elevation floorHeight referenceFloorElevation foundation thickness recessed recessedRimElevation fillToTerrain boundary support plateRole railing autoFromWalls material materialPreset',
  column:
    'section position rotation style crossSection height radius width depth edgeSoftness baseHeight capitalHeight shaftProfile shaftTaper shaftBulge shaftStartScale shaftEndScale shaftSegmentCount shaftTwistStep shaftCornerRadius shaftDetail baseStyle baseWidthScale baseDepthScale baseTierCount baseStepSpread basePlinthHeightRatio baseRoundBandScale baseNeckScale baseRoundBandCount baseRibCount baseCarvingLevel basePanelInset capitalStyle capitalWidthScale capitalDepthScale capitalTierCount capitalStepSpread capitalBandCount voluteSize voluteCount leafCount leafRows bracketDepth bracketTierCount pendantCount capitalCarvingLevel ringCount ringPlacement ringThickness ringSpread fluteCount fluteDepth fluteWidth spiralTwist spiralRibCount panelCount panelInsetDepth panelShape latheRingCount latheRingSpacing carvingLevel carvingPlacement lowerBandEnabled lowerBandHeight lowerBandCarvingLevel dentilCount beadCount supportStyle braceWidth braceDepth braceBottomSpread braceTopSpread bracePlateEnabled role postBase material materialPreset',
}
const common = 'slots predefinedType params layerSet profileSet untypedBody'
const generalFields = 'position rotation shapeSource contracts ' + common
const typeFields = 'shapeSource paramSchema contracts slots predefinedType params'
function pick(fields: Fields, keys: string) {
  return Object.fromEntries(
    keys
      .split(' ')
      .filter((key) => Object.hasOwn(fields, key))
      .map((key) => [key, fields[key]]),
  )
}
function safeRecipe(source: unknown) {
  const kind = (source as { kind?: string } | undefined)?.kind
  return source === undefined || kind === 'recipe' || kind === 'none'
}
export function structureProperties(node: Node, type?: Node): Array<[string, StepValue]> {
  if (!isStructuralKind(node.type)) return []
  if (isGeneralElement(node)) {
    if (node.placements || node.partOf || node.hostedBy || !safeRecipe(node.shapeSource)) return []
    const definition =
      type?.type === 'element-type' && safeRecipe(type.shapeSource)
        ? pick(type, typeFields)
        : undefined
    if (!node.shapeSource && !definition) return []
    return [
      ['GeneralConstruction', text(JSON.stringify(pick(node, generalFields)))],
      ...(definition
        ? [['ConstructionType', text(JSON.stringify(definition))] as [string, StepValue]]
        : []),
    ]
  }
  if (('source' in node && node.source) || ('surfaceScript' in node && node.surfaceScript))
    return []
  return [
    [
      'NativeConstruction',
      text(JSON.stringify(pick(node, sectionFields[node.type] + ' ' + common))),
    ],
  ]
}

export function readStructure(
  type: string,
  entity: string,
  values: Fields,
  base: Fields,
): { node: Node; definition?: Fields } | undefined {
  if (!isStructuralKind(type) || entity !== 'IFC' + type.toUpperCase()) return
  try {
    if (hasStructuralRecipe(type) && typeof values.NativeConstruction === 'string') {
      const fields = pick(JSON.parse(values.NativeConstruction), sectionFields[type] + ' ' + common)
      if (
        (type === 'slab' && !Array.isArray(fields.polygon)) ||
        (type === 'beam' && (!fields.start || !fields.end)) ||
        (type === 'column' && !fields.position)
      )
        return
      const node = AnyNode.parse({
        ...fields,
        ...base,
        type,
        containedIn: base.parentId,
        shapeSource: { kind: 'native', recipeId: type },
      })
      if (isNativeConstruction(node)) return { node }
    }
    if (typeof values.GeneralConstruction === 'string') {
      const fields = pick(JSON.parse(values.GeneralConstruction), generalFields)
      if (!safeRecipe(fields.shapeSource)) return
      let definition: Fields | undefined
      if (typeof values.ConstructionType === 'string') {
        const data = pick(JSON.parse(values.ConstructionType), typeFields)
        if (!safeRecipe(data.shapeSource)) return
        const checked = ElementTypeNode.parse({ ...data, bimClass: type })
        definition = pick(checked, typeFields)
      }
      if (!definition && !fields.shapeSource) return
      const node = AnyNode.parse({ ...fields, ...base, type, containedIn: base.parentId })
      if (isGeneralElement(node)) return { node, definition }
    }
  } catch {
    // Fall through to the geometric reader for foreign or damaged properties.
  }
}
