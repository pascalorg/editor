import type {
  AssemblyPartSpec,
  ElementLike,
  ElementTypeNode,
  ParamSpec,
  ParamValue,
  PlacementRow,
} from '../schema/nodes/element'

type Params = Record<string, ParamValue>

/** Width, depth and height of a box-like recipe: centred in X/Z, resting at Y=0. */
const boxDimensions = (width: number, depth: number, height: number): readonly ParamSpec[] =>
  (
    [
      ['width', width, 'x', 'center'],
      ['depth', depth, 'z', 'center'],
      ['height', height, 'y', 'min'],
    ] as const
  ).map(([id, value, axis, anchor]) => ({
    id,
    kind: 'number',
    scope: 'instance',
    default: value,
    min: 0.01,
    step: 0.01,
    unit: 'm',
    axis,
    anchor,
  }))

/** The dimensions each recipe reads, with the builder's own fallbacks (`recipes.ts`). */
const RECIPE_DIMENSIONS: Readonly<Record<string, readonly ParamSpec[]>> = {
  'pascal:box': boxDimensions(1, 1, 1),
  'pascal:equipment-rack': boxDimensions(0.6, 1.2, 2.2),
  'pascal:cable-tray': boxDimensions(0.3, 3, 0.1),
  'pascal:extruded-profile': boxDimensions(1, 1, 1),
}

/** The recipe's dimensions, when its box reads them: a round or contract profile does not. */
function recipeDimensions(
  type: ElementTypeNode | undefined,
  shape?: ElementTypeNode['shapeSource'],
) {
  if (shape?.kind !== 'recipe' || shape.version !== 1) return []
  if (shape.recipeId === 'pascal:extruded-profile') {
    const profile = type?.params.profile ?? 'rectangle'
    if (profile !== 'rectangle' || type?.contracts?.hostsOpening?.length) return []
  }
  return RECIPE_DIMENSIONS[shape.recipeId] ?? []
}

/** A type's declared parameters, plus the dimensions its recipe reads that it does not declare. */
export function elementParamSchema(
  type: ElementTypeNode | undefined,
  shape: ElementTypeNode['shapeSource'] | undefined,
): ParamSpec[] {
  const own = type?.paramSchema ?? []
  return [
    ...own,
    ...recipeDimensions(type, shape).filter((spec) => !own.some((p) => p.id === spec.id)),
  ]
}

const defaults = (type?: ElementTypeNode): Params =>
  Object.fromEntries(type?.paramSchema.map((p) => [p.id, p.default]) ?? [])

/** Type defaults, type, node and row overrides, in that order. */
export function rowParams(
  type: ElementTypeNode | undefined,
  node: ElementLike,
  row: PlacementRow | undefined,
): Params {
  return { ...defaults(type), ...type?.params, ...node.params, ...row?.paramOverrides }
}

/** A composite part's parameters: its type, the bindings it reads from the row, its overrides. */
export function partParams(
  base: Params,
  part: AssemblyPartSpec,
  partType: ElementTypeNode | undefined,
  row: PlacementRow | undefined,
): Params {
  const bindings = Object.fromEntries(
    Object.entries(part.paramBindings ?? {}).flatMap(([key, source]) =>
      source in base ? [[key, base[source]!]] : [],
    ),
  )
  return {
    ...defaults(partType),
    ...partType?.params,
    ...bindings,
    ...row?.partOverrides?.[part.partId]?.paramOverrides,
  }
}
