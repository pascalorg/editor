import {
  type AnyNode,
  ElevatorNode,
  isNativeConstruction,
  StairNode,
  StairSegmentNode,
} from '@pascal-app/core'
import { label, length, text } from './export/ifc-model'
import { type StepValue, typed } from './export/step'

const products = { stair: StairNode, 'stair-segment': StairSegmentNode, elevator: ElevatorNode }
type Kind = keyof typeof products
type Fields = Record<string, unknown>
const dimensions = new Set(
  'width height length depth thickness totalRise shaftBaseY shaftTopY shaftWidth shaftDepth shaftWallThickness cabHeight doorWidth doorHeight radius railingHeight'.split(
    ' ',
  ),
)
// IFC owns containment and the order of parts. Preserve the editable recipe,
// including authored offsets but never a cached elevation.
const omit = new Set(
  'object type id parentId name metadata camera children visible links hostedBy containedIn supportedBy partOf shapeSource typeId contracts placements aperture params planBinding scale bimClass source'.split(
    ' ',
  ),
)
function fields(kind: Kind) {
  return Object.keys(products[kind].shape).filter((key) => !omit.has(key))
}
export function circulationProperties(node: AnyNode): Array<[string, StepValue]> {
  if (!isNativeConstruction(node) || !Object.hasOwn(products, node.type)) return []
  const result: Array<[string, StepValue]> = [['CirculationRecipe', label(node.type)]]
  for (const key of fields(node.type as Kind)) {
    let value = (node as Fields)[key]
    if (value === undefined) continue
    if ((key === 'base' || key === 'top') && value) {
      const { value: _cached, ...binding } = value as Fields
      value = binding
    }
    result.push([
      key,
      typeof value === 'number'
        ? dimensions.has(key)
          ? length(value)
          : typed('IFCREAL', value)
        : text(JSON.stringify(value)),
    ])
  }
  return result
}

export function readCirculationProduct(
  type: string,
  entity: string,
  predefined: string | undefined,
  values: Fields,
  base: Fields,
) {
  if (values.CirculationRecipe !== type || !Object.hasOwn(products, type)) return
  const kind = type as Kind
  const data: Fields = {}
  try {
    for (const key of fields(kind)) {
      const value = values[key]
      if (typeof value === 'number') data[key] = value
      else if (typeof value === 'string') data[key] = JSON.parse(value)
    }
    const expected =
      kind === 'stair'
        ? entity === 'IFCSTAIR'
        : kind === 'elevator'
          ? entity === 'IFCTRANSPORTELEMENT' && predefined === 'ELEVATOR'
          : data.segmentType === 'landing'
            ? entity === 'IFCSLAB' && predefined === 'LANDING'
            : entity === 'IFCSTAIRFLIGHT'
    if (expected) return products[kind].parse({ ...data, ...base })
  } catch {
    // Leave a malformed or unsupported external product for mesh import.
    return
  }
}
