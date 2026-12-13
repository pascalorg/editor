import type { ElementLike } from '@pascal-app/core'
import {
  type AnyNode,
  type AnyNodeId,
  type AssemblyPartSpec,
  bimClassOf,
  canDetachPart,
  createElementTransformResolver,
  detachPart,
  ELEMENT_CLASSES,
  type ElementTypeNode,
  type ExtentHandle,
  type CanonicalHandleDescriptor as HandleDescriptor,
  overridePlacement,
  type ParamAction,
  type ParametricDescriptor,
  type ParamField,
  type ParamGroup,
  type ParamSpec,
  type ParamValue,
  type ParamValues,
  type PlacementRow,
  type PlacementTable,
  type SceneApi,
  setRepetition,
  useScene,
} from '@pascal-app/core'
import { elementParamSchema, partParams, rowParams } from './params'

type Get = (id: AnyNodeId) => AnyNode | undefined

/** What the inspector and handles edit: the node, one placement row, or one part of a row. */
export type ElementTarget = {
  node: ElementLike
  row?: PlacementRow
  part?: AssemblyPartSpec
  /** The type whose schema and identity apply: the part's type for a part, else the element's. */
  type?: ElementTypeNode
  schema: ParamSpec[]
  params: Record<string, ParamValue>
}

const typeNode = (get: Get, id?: AnyNodeId) => {
  const value = id ? get(id) : undefined
  return value?.type === 'element-type' ? value : undefined
}

/**
 * Resolves a `nodeId#placementId[/partId]` address against `node`. An address that names
 * another node, a missing or suppressed row, or a detached part targets the node itself; so
 * does `nodeId/partId`, whose part has no row to carry an override.
 */
export function resolveElementTarget(
  node: ElementLike,
  subId: string | null | undefined,
  get: Get,
): ElementTarget {
  const type = typeNode(get, node.typeId)
  const nodeTarget: ElementTarget = {
    node,
    type,
    schema: elementParamSchema(type, node.shapeSource ?? type?.shapeSource),
    params: rowParams(type, node, undefined),
  }
  if (!subId) return nodeTarget
  const [owner, partId] = subId.split('/')
  const [nodeId, placementId] = owner!.split('#')
  if (nodeId !== node.id || placementId === undefined) return nodeTarget
  const row = node.placements?.rows.find((r) => r.placementId === placementId)
  if (!row || row.suppressed) return nodeTarget
  const base = rowParams(type, node, row)
  if (partId === undefined) return { ...nodeTarget, row, params: base }
  const part = type?.parts?.find((p) => p.partId === partId)
  if (!part || row.detachedParts?.includes(partId)) return nodeTarget
  const partType = typeNode(get, part.typeId)
  return {
    node,
    row,
    part,
    type: partType,
    schema: elementParamSchema(partType, part.shape ?? partType?.shapeSource),
    params: partParams(base, part, partType, row),
  }
}

const getter =
  (sceneApi: SceneApi): Get =>
  (id) =>
    sceneApi.get(id)

export function addressOf(target: ElementTarget) {
  return {
    nodeId: target.node.id,
    placementId: target.row?.placementId,
    partId: target.part?.partId,
  }
}

/** The node fields that show `values` on the target without committing them. */
function previewPatch(
  target: ElementTarget,
  values: Record<string, ParamValue>,
): Partial<ElementLike> {
  const { node, row, part } = target
  if (!(row && node.placements)) return { params: { ...node.params, ...values } }
  const rows = node.placements.rows.map((r) => {
    if (r.placementId !== row.placementId) return r
    if (!part) return { ...r, paramOverrides: { ...r.paramOverrides, ...values } }
    const entry = r.partOverrides?.[part.partId]
    return {
      ...r,
      partOverrides: {
        ...r.partOverrides,
        [part.partId]: { ...entry, paramOverrides: { ...entry?.paramOverrides, ...values } },
      },
    }
  })
  return { placements: { ...node.placements, rows } as PlacementTable }
}

const IDENTITY_KEYS = ['name', 'class', 'elementType'] as const
const repetitionKeys = (node: ElementLike): string[] => {
  const generator = node.placements?.generator
  if (!generator || generator.kind === 'explicit') return []
  return generator.kind === 'grid' ? ['countX', 'countZ'] : ['count']
}

function fieldFor(spec: ParamSpec): ParamField<ParamValues> {
  switch (spec.kind) {
    case 'number':
      return {
        key: spec.id,
        label: spec.label,
        kind: 'number',
        min: spec.min,
        max: spec.max,
        step: spec.step,
        unit: spec.unit,
        default: typeof spec.default === 'number' ? spec.default : undefined,
      }
    case 'boolean':
      return {
        key: spec.id,
        label: spec.label,
        kind: 'boolean',
        default: typeof spec.default === 'boolean' ? spec.default : undefined,
      }
    case 'enum':
      return { key: spec.id, label: spec.label, kind: 'enum', options: spec.options ?? [] }
    case 'string':
      return { key: spec.id, label: spec.label, kind: 'text' }
  }
}

export function groupsFor(target: ElementTarget): ParamGroup<ParamValues>[] {
  // A parameter wins a key it shares with an identity or repetition row.
  const isParam = (key: string) => target.schema.some((spec) => spec.id === key)
  const identity: ParamField<ParamValues>[] = [
    { key: 'name', kind: 'text', readOnly: !!target.part },
    { key: 'class', kind: 'text', readOnly: true },
    ...(target.type ? [{ key: 'elementType', kind: 'text', readOnly: true } as const] : []),
  ]
  const groups: ParamGroup<ParamValues>[] = [
    // i18n-ignore: translated at display time by the editor inspector descriptor
    { label: 'Identity', fields: identity.filter((field) => !isParam(field.key)) },
  ]
  for (const scope of ['type', 'instance'] as const) {
    const specs = target.schema.filter((spec) => (spec.scope ?? 'instance') === scope)
    if (!specs.length) continue
    groups.push({
      // i18n-ignore: translated at display time by the editor inspector descriptor
      label: scope === 'type' ? 'Type parameters' : 'Instance parameters',
      fields: specs.map((spec) => ({
        ...fieldFor(spec),
        ...(target.type && target.params[spec.id] !== (target.type.params[spec.id] ?? spec.default)
          ? {
              overridden: true,
              resetOverride: () => resetElementParameter(target, spec.id),
            }
          : {}),
      })),
    })
  }
  const repetition = repetitionKeys(target.node).filter((key) => !isParam(key))
  if (repetition.length > 0)
    groups.push({
      // i18n-ignore: translated at display time by the editor inspector descriptor
      label: 'Repetition',
      fields: repetition.map((key) => ({ key, kind: 'number', min: 0, step: 1 })),
    })
  return groups
}

function identityValue(target: ElementTarget, key: string): string | undefined {
  const { node, row, part, type } = target
  if (key === 'name') {
    if (part) return `${row?.name ?? row?.placementId} / ${part.partId}`
    return (row ? row.name : node.name) ?? ''
  }
  if (key === 'class') return ELEMENT_CLASSES[part?.bimClass ?? bimClassOf(node)].label
  if (key === 'elementType') return type ? (type.name ?? type.id) : undefined
  return undefined
}

function targetValue(target: ElementTarget, key: string): unknown {
  if (target.schema.some((spec) => spec.id === key))
    return target.params[key] ?? target.schema.find((spec) => spec.id === key)!.default
  if ((IDENTITY_KEYS as readonly string[]).includes(key)) return identityValue(target, key)
  const generator = target.node.placements?.generator
  if (generator && generator.kind !== 'explicit' && key in generator)
    return (generator as Record<string, unknown>)[key]
  return undefined
}

export function resetElementParameter(target: ElementTarget, key: string): void {
  useScene.transaction(() => {
    const live = useScene.getState().nodes[target.node.id]
    if (!live) return
    if (target.row)
      overridePlacement(useScene.document, addressOf(target), { paramOverrides: { [key]: null } })
    else {
      const params = { ...(live as ElementLike).params }
      delete params[key]
      useScene.getState().updateNode(live.id, { params } as Partial<AnyNode>)
    }
  })
}

/** Writes `values` to the target as one undo step: row and part edits are placement overrides. */
export function commitElementTarget(target: ElementTarget, values: ParamValues): void {
  const { node, row } = target
  const params: Record<string, ParamValue> = {}
  let name: string | undefined
  const counts: Record<string, number> = {}
  for (const [key, value] of Object.entries(values)) {
    if (target.schema.some((spec) => spec.id === key)) params[key] = value as ParamValue
    else if (key === 'name' && !target.part) name = String(value)
    else if (repetitionKeys(node).includes(key))
      counts[key] = Math.max(0, Math.round(Number(value)))
  }
  const hasParams = Object.keys(params).length > 0
  useScene.transaction(() => {
    const doc = useScene.document
    if (row && (hasParams || name !== undefined))
      overridePlacement(doc, addressOf(target), {
        ...(hasParams ? { paramOverrides: params } : {}),
        ...(name !== undefined ? { name: name === '' ? null : name } : {}),
      })
    else if (hasParams || name !== undefined)
      useScene.getState().updateNode(node.id, {
        ...(hasParams ? { params: { ...node.params, ...params } } : {}),
        ...(name !== undefined ? { name } : {}),
      } as Partial<AnyNode>)
    const generator = node.placements?.generator
    if (generator && generator.kind !== 'explicit' && Object.keys(counts).length > 0)
      setRepetition(doc, node.id, { ...generator, ...counts })
  })
}

/** Detaches the target row or part into a standalone element and returns its id. */
export function detachElementTarget(target: ElementTarget): AnyNodeId {
  return useScene.transaction(() => detachPart(useScene.document, addressOf(target))).node.id
}

export const elementParametrics: ParametricDescriptor<ElementLike> = {
  groups: [],
  target: {
    groups: (node, { sceneApi, subId }) =>
      groupsFor(resolveElementTarget(node, subId, getter(sceneApi))),
    value: (node, key, { sceneApi, subId }) =>
      targetValue(resolveElementTarget(node, subId, getter(sceneApi)), key),
    preview: (node, patch, { sceneApi, subId }) => {
      const target = resolveElementTarget(node, subId, getter(sceneApi))
      const values = Object.fromEntries(
        Object.entries(patch).filter(([key]) => target.schema.some((spec) => spec.id === key)),
      ) as Record<string, ParamValue>
      return Object.keys(values).length > 0 ? previewPatch(target, values) : null
    },
    commit: (node, patch, { sceneApi, subId }) =>
      commitElementTarget(resolveElementTarget(node, subId, getter(sceneApi)), patch),
    actions: (node, { sceneApi, subId, select }): ParamAction<ElementLike>[] => {
      const target = resolveElementTarget(node, subId, getter(sceneApi))
      // Offered only when core would detach it, never as a click that throws.
      if (!(target.row && canDetachPart(useScene.document, addressOf(target)).ok)) return []
      return [
        {
          // i18n-ignore: translated at display time by the editor inspector descriptor
          label: 'Detach part',
          onClick: (live) =>
            select(detachElementTarget(resolveElementTarget(live, subId, getter(sceneApi)))),
        },
      ]
    },
  },
}

// ─── Standard resize handles ─────────────────────────────────────────

const HANDLE_OFFSET = 0.15
const AXES = { x: 0, y: 1, z: 2 } as const

/** Extent of a dimension along its axis, from its anchor: centred, from 0, or up to 0. */
export function extent(spec: ParamSpec, value: number): [number, number] {
  if (spec.anchor === 'min') return [0, value]
  if (spec.anchor === 'max') return [-value, 0]
  return [-value / 2, value / 2]
}

/** The row or part frame in the element's own frame, column-major. */
function targetFrame(target: ElementTarget, get: Get): Float64Array {
  const local: ElementLike = {
    ...target.node,
    parentId: null,
    hostedBy: undefined,
    position: [0, 0, 0],
    rotation: [0, 0, 0],
  }
  return createElementTransformResolver({
    get: (id) => (id === local.id ? local : get(id)),
    query: () => [],
  }).resolve(addressOf(target))
}

export const transformPoint = (m: Float64Array, p: readonly number[]) =>
  [0, 1, 2].map((i) => m[i]! * p[0]! + m[4 + i]! * p[1]! + m[8 + i]! * p[2]! + m[12 + i]!) as [
    number,
    number,
    number,
  ]
const transformDirection = (m: Float64Array, d: readonly number[]) =>
  [0, 1, 2].map((i) => m[i]! * d[0]! + m[4 + i]! * d[1]! + m[8 + i]! * d[2]!) as [
    number,
    number,
    number,
  ]

/** XYZ Euler of a column-major rigid frame (the three.js decomposition). */
function eulerXYZ(m: Float64Array): [number, number, number] {
  const m13 = Math.max(-1, Math.min(1, m[8]!))
  const y = Math.asin(m13)
  if (Math.abs(m13) < 0.9999999) return [Math.atan2(-m[9]!, m[10]!), y, Math.atan2(-m[4]!, m[0]!)]
  return [Math.atan2(m[6]!, m[5]!), y, 0]
}

function dimensionHandle(
  spec: ParamSpec & { axis: 'x' | 'y' | 'z' },
  subId: string | null,
  sceneApi: SceneApi,
): ExtentHandle<ElementLike> {
  const get = getter(sceneApi)
  const resolve = (node: ElementLike) => resolveElementTarget(node, subId, get)
  const numeric = (target: ElementTarget, id: string) => {
    const value = target.params[id] ?? target.schema.find((s) => s.id === id)?.default
    return typeof value === 'number' ? value : 0
  }
  const axisIndex = AXES[spec.axis]
  const direction = spec.anchor === 'max' ? -1 : 1
  return {
    kind: 'extent',
    axis: spec.axis,
    anchor: spec.anchor ?? 'center',
    direction,
    min: spec.min ?? 0.01,
    ...(spec.max !== undefined ? { max: spec.max } : {}),
    currentValue: (node) => numeric(resolve(node), spec.id),
    apply: (node, value) => previewPatch(resolve(node), { [spec.id]: value }),
    commit: (node, patch) => {
      const live = { ...node, ...patch } as ElementLike
      commitElementTarget(resolve(node), { [spec.id]: numeric(resolve(live), spec.id) })
    },
    dragAxis: (node) => {
      const unit = [0, 0, 0]
      unit[axisIndex] = 1
      return transformDirection(targetFrame(resolve(node), get), unit)
    },
    placement: {
      position: (node) => {
        const target = resolve(node)
        // The arrow sits past the edge it drags, centred on the other dimensions.
        const point = [0, 0, 0]
        for (const other of target.schema) {
          if (other.kind !== 'number' || !other.axis || other.axis === spec.axis) continue
          const [lo, hi] = extent(other, numeric(target, other.id))
          point[AXES[other.axis]] = (lo + hi) / 2
        }
        const [lo, hi] = extent(spec, numeric(target, spec.id))
        point[axisIndex] = direction > 0 ? hi + HANDLE_OFFSET : lo - HANDLE_OFFSET
        return transformPoint(targetFrame(target, get), point)
      },
      rotation: (node) => eulerXYZ(targetFrame(resolve(node), get)),
    },
  }
}

/** One standard resize arrow per number parameter that declares an axis, on the selected target. */
export function elementHandles(
  node: ElementLike,
  sceneApi?: SceneApi,
  target?: { subId: string | null },
): HandleDescriptor<ElementLike>[] {
  if (!sceneApi) return []
  const subId = target?.subId ?? null
  return resolveElementTarget(node, subId, getter(sceneApi))
    .schema.filter(
      (spec): spec is ParamSpec & { axis: 'x' | 'y' | 'z' } =>
        spec.kind === 'number' && spec.axis !== undefined,
    )
    .map((spec) => dimensionHandle(spec, subId, sceneApi))
}
