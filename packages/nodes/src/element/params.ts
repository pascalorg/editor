import type {
  AssemblyPartSpec,
  ElementNode,
  ElementShapeSource,
  ElementTypeNode,
  ParamSpec,
  ParamValue,
  PlacementRow,
} from '@pascal-app/core'

type Params = Record<string, ParamValue>

/** The minimal box recipe's dimensions: centred in X/Z, resting at Y=0. */
const BOX_PARAMS: readonly ParamSpec[] = [
  {
    id: 'width',
    kind: 'number',
    default: 1,
    min: 0.01,
    step: 0.01,
    unit: 'm',
    axis: 'x',
    anchor: 'center',
  },
  {
    id: 'depth',
    kind: 'number',
    default: 1,
    min: 0.01,
    step: 0.01,
    unit: 'm',
    axis: 'z',
    anchor: 'center',
  },
  {
    id: 'height',
    kind: 'number',
    default: 1,
    min: 0.01,
    step: 0.01,
    unit: 'm',
    axis: 'y',
    anchor: 'min',
  },
]

export const isBoxShape = (
  shape?: ElementShapeSource,
): shape is Extract<ElementShapeSource, { kind: 'recipe' }> =>
  shape?.kind === 'recipe' && shape.recipeId === 'pascal:box' && shape.version === 1

/** A type's declared parameters, plus the dimensions its recipe reads that it does not declare. */
export function elementParamSchema(
  type: ElementTypeNode | undefined,
  shape: ElementShapeSource | undefined,
): ParamSpec[] {
  const own = type?.paramSchema ?? []
  if (!isBoxShape(shape)) return [...own]
  return [...own, ...BOX_PARAMS.filter((spec) => !own.some((p) => p.id === spec.id))]
}

const defaults = (type?: ElementTypeNode): Params =>
  Object.fromEntries(type?.paramSchema.map((p) => [p.id, p.default]) ?? [])

/** Type defaults, type, node and row overrides, in that order. */
export function rowParams(
  type: ElementTypeNode | undefined,
  node: ElementNode,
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
