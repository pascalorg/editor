import { planWallDeletion } from '../../commands/structure/plan-wall-deletion'
import type { StructurePlan } from '../../commands/structure/shared'
import {
  planSceneOperationGraph,
  settleSceneEdit,
  wallJoinsFor,
} from '../../document/operation-graph'
import { getWallEffectiveHeightForNodes } from '../../hooks/spatial-grid/spatial-grid-manager'
import { remapWallRow } from '../../ingress/wall-incidences'
import { withoutFloorStepOverrideKeys } from '../../lib/floor-step-finish'
import { wouldCreateHierarchyCycle } from '../../lib/hierarchy'
import { isSpaceDetectionPaused } from '../../lib/space-detection'
import { deletedSurfaceSupportPatch } from '../../lib/surface-support-references'
import { nodeRegistry } from '../../registry/registry'
import {
  assertElementWriteShape,
  validateRegisteredRelations,
} from '../../registry/validate-relations'
import { queryNodes, queryWalls } from '../../runtime/node-queries'
import { changedNodeKeys, editRecord } from '../../runtime/record-edits'
import {
  type AnyNode,
  type AnyNodeId,
  constructionBranch,
  createDefaultGuttersForSegment,
  createDefaultRidgeVentsForSegment,
  type DownspoutNode,
  DownspoutNode as DownspoutNodeSchema,
  defaultDownspoutMetadata,
  type GutterEaveSide,
  type GutterEdgeExclusion,
  type GutterNode,
  generateId,
  getDefaultGutterSide,
  isAutoGutterEnabled,
  isAutoRidgeVentEnabled,
  isDefaultDownspoutNode,
  isDefaultGutterNode,
  isDefaultRidgeVentNode,
  parseNode,
  type RoofSegmentNode,
  type WallNode,
} from '../../schema'
import type { Collection, CollectionId } from '../../schema/collections'
import { nodeSchemaForKind } from '../../schema/compiled-node-parsers'
import { hasNativeTrait, isNativeConstruction } from '../../schema/element-base-kinds'
import { downspoutLink, downspoutMount, outletLink } from '../../schema/nodes/downspout'
import { roofVentType } from '../../schema/nodes/roof-vent'
import { Provenance } from '../../schema/provenance'
import { pruneChangedPortLinks, removeDeletedPortLinks } from '../../services/port-links'
import {
  planAutomaticDownspouts,
  resolveAutomaticDownspoutLength,
} from '../../systems/roof/automatic-downspout'
import { levelWalls } from '../../systems/wall/wall-authoring'
import { constrainWallCurveOffsetToAvoidIntersections } from '../../systems/wall/wall-curve'
import { applyWallJoinPatch, planWallJoinEdit } from '../../systems/wall/wall-join-edit'
import {
  areWallStylesCompatible,
  areWallsCollinearAcrossPoint,
  buildMergedWallAttachmentUpdates,
  mergedWallTop,
  mergeWallFaceRegions,
  planMergedZoneReferences,
  resolveMergedWallEndpoints,
  type WallAttachmentUpdate,
} from '../../systems/wall/wall-merge'
import { areSemanticValuesEqual } from '../../utils/semantic-equal'
import {
  convertDerivedPlateHoleWrites,
  DERIVED_WRITER_TOKEN,
  type DerivedWriteOptions,
  derivedDeletionIntent,
  derivedDetachPatch,
  filterDerivedNodeWrites,
  isDerivedNode,
} from '../derived-node-guard'
import {
  activeSceneCommitNodeIds,
  addActiveSceneCommitNodeIds,
  noteDerivedNodeWrites,
  runWithSceneCommitNodeIds,
} from '../history-control'
import { currentSceneEnvironment } from '../scene-environment'
import type { SceneState } from '../use-scene'

type AnyContainerNode = AnyNode & { children: string[] }
type NodeCreateOp = {
  node: AnyNode
  parentId?: AnyNodeId
  /** Collections the node joins, for any kind; an item's own `collectionIds` otherwise. */
  collectionIds?: CollectionId[]
}
type NodeUpdateOp = { id: AnyNodeId; data: Partial<AnyNode> }
type NodeDeleteOp = AnyNodeId

/**
 * What a derived write of `updates` changes, for the commit that carries it: a node, and the fields whose
 * value differs from the node's own. A write that sets what is already there changes nothing, so it is
 * not noted and cannot mark a later authored edit of that field as derived.
 */
function changedDerivedFields(
  nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  updates: NodeUpdateOp[],
) {
  return updates.flatMap(({ id, data }) => {
    const node = nodes[id] as Record<string, unknown> | undefined
    if (!node) return []
    const fields = Object.keys(data).filter(
      (field) => !areSemanticValuesEqual(node[field], (data as Record<string, unknown>)[field]),
    )
    return fields.length ? [{ id, fields }] : []
  })
}
type WallMergePlan = {
  primaryWallId: AnyNodeId
  secondaryWallId: AnyNodeId
  mergedStart: [number, number]
  mergedEnd: [number, number]
  mergedChildren: WallNode['children']
  mergedTop: Pick<WallNode, 'height' | 'endHeightOffset'>
  mergedFaceRegions: WallNode['faceRegions']
  attachmentUpdates: WallAttachmentUpdate[]
  zoneUpdates: Array<{ id: AnyNodeId; data: Partial<AnyNode> }>
}

const DEFAULT_RIDGE_VENT_REFRESH_FIELDS = new Set<string>([
  'roofSystem',
  'roofType',
  'width',
  'depth',
  'pitch',
  'overhang',
  'gableOverhang',
  'wallThickness',
  'shingleThickness',
  'gambrelLowerWidthRatio',
  'mansardSteepWidthRatio',
  'dutchHipWidthRatio',
  'dutchWaistLengthRatio',
  'dutchGabletRake',
])

const DEFAULT_GUTTER_REFRESH_FIELDS = new Set<string>([
  'metadata',
  'position',
  'rotation',
  'roofType',
  'width',
  'depth',
  'wallHeight',
  'pitch',
  'overhang',
  'gableOverhang',
  'wallThickness',
  'trim',
])

type ZodCheckLike = {
  _zod?: {
    def?: {
      check?: string
      value?: unknown
      inclusive?: boolean
      format?: string
    }
  }
}

type ZodSchemaDefLike = {
  type?: string
  innerType?: ZodSchemaLike
  shape?: Record<string, ZodSchemaLike>
  options?: readonly ZodSchemaLike[]
  items?: readonly ZodSchemaLike[]
  rest?: ZodSchemaLike | null
  element?: ZodSchemaLike
  checks?: readonly ZodCheckLike[]
  defaultValue?: unknown
  values?: readonly unknown[]
  entries?: Record<string, unknown>
}

type ZodSchemaLike = {
  _zod?: {
    def?: ZodSchemaDefLike
    bag?: {
      minimum?: number
      maximum?: number
      exclusiveMinimum?: number
      exclusiveMaximum?: number
    }
    values?: Set<unknown>
  }
  def?: ZodSchemaDefLike
  shape?: Record<string, ZodSchemaLike>
  minValue?: number | null
  maxValue?: number | null
}

type NumericLimit = {
  value: number
  inclusive: boolean
}

type NumericConstraints = {
  min?: NumericLimit
  max?: NumericLimit
  integer: boolean
}

type NumericSanitizeIssue = {
  path: PropertyKey[]
  from: number
  to?: number
  action: 'clamped' | 'dropped' | 'rounded'
}

type NumericSanitizeResult = {
  value: unknown
  issues: NumericSanitizeIssue[]
  omit?: boolean
}

const NUMBER_FORMAT_BOUNDS: Record<string, [number, number] | undefined> = {
  safeint: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  int32: [-2147483648, 2147483647],
  uint32: [0, 4294967295],
  float32: [-3.4028234663852886e38, 3.4028234663852886e38],
}

const INTEGER_NUMBER_FORMATS = new Set(['safeint', 'int32', 'uint32'])

function getSchemaDef(schema: ZodSchemaLike | null | undefined): ZodSchemaDefLike | undefined {
  return schema?._zod?.def ?? schema?.def
}

function getSchemaDefault(schema: ZodSchemaLike): unknown {
  const def = getSchemaDef(schema)
  if (!(def?.type === 'default' || def?.type === 'prefault')) return undefined
  return def.defaultValue
}

function unwrapSchema(schema: ZodSchemaLike | null | undefined): ZodSchemaLike | null {
  let current = schema ?? null
  while (current) {
    const def = getSchemaDef(current)
    if (
      !(
        def?.type === 'default' ||
        def?.type === 'prefault' ||
        def?.type === 'optional' ||
        def?.type === 'nullable' ||
        def?.type === 'catch' ||
        def?.type === 'readonly' ||
        def?.type === 'nonoptional'
      )
    ) {
      return current
    }
    current = def.innerType ?? null
  }

  return null
}

function getObjectShape(schema: ZodSchemaLike | null | undefined) {
  const unwrapped = unwrapSchema(schema)
  const def = getSchemaDef(unwrapped)
  if (def?.type !== 'object') return null

  return unwrapped?.shape ?? def.shape ?? null
}

function getNodeSchemaForCandidate(candidate: AnyNode): ZodSchemaLike | null {
  const schema = nodeSchemaForKind(candidate.type)
  return schema ? (constructionBranch(schema, candidate) as unknown as ZodSchemaLike) : null
}

function applyLowerLimit(current: NumericLimit | undefined, candidate: NumericLimit): NumericLimit {
  if (!current) return candidate
  if (candidate.value > current.value) return candidate
  if (candidate.value === current.value && !candidate.inclusive) return candidate
  return current
}

function applyUpperLimit(current: NumericLimit | undefined, candidate: NumericLimit): NumericLimit {
  if (!current) return candidate
  if (candidate.value < current.value) return candidate
  if (candidate.value === current.value && !candidate.inclusive) return candidate
  return current
}

function getNumberConstraints(schema: ZodSchemaLike): NumericConstraints {
  const unwrapped = unwrapSchema(schema) ?? schema
  const def = getSchemaDef(unwrapped)
  const constraints: NumericConstraints = { integer: false }

  const minValue = unwrapped.minValue
  if (typeof minValue === 'number') {
    constraints.min = applyLowerLimit(constraints.min, { value: minValue, inclusive: true })
  }

  const maxValue = unwrapped.maxValue
  if (typeof maxValue === 'number') {
    constraints.max = applyUpperLimit(constraints.max, { value: maxValue, inclusive: true })
  }

  for (const check of def?.checks ?? []) {
    const checkDef = check._zod?.def
    if (!checkDef) continue

    if (checkDef.check === 'greater_than' && typeof checkDef.value === 'number') {
      constraints.min = applyLowerLimit(constraints.min, {
        value: checkDef.value,
        inclusive: checkDef.inclusive !== false,
      })
    } else if (checkDef.check === 'less_than' && typeof checkDef.value === 'number') {
      constraints.max = applyUpperLimit(constraints.max, {
        value: checkDef.value,
        inclusive: checkDef.inclusive !== false,
      })
    } else if (checkDef.check === 'number_format' && checkDef.format) {
      constraints.integer ||= INTEGER_NUMBER_FORMATS.has(checkDef.format)
      const bounds = NUMBER_FORMAT_BOUNDS[checkDef.format]
      if (bounds) {
        constraints.min = applyLowerLimit(constraints.min, {
          value: bounds[0],
          inclusive: true,
        })
        constraints.max = applyUpperLimit(constraints.max, {
          value: bounds[1],
          inclusive: true,
        })
      }
    }
  }

  const bag = unwrapped._zod?.bag
  if (typeof bag?.minimum === 'number') {
    constraints.min = applyLowerLimit(constraints.min, { value: bag.minimum, inclusive: true })
  }
  if (typeof bag?.exclusiveMinimum === 'number') {
    constraints.min = applyLowerLimit(constraints.min, {
      value: bag.exclusiveMinimum,
      inclusive: false,
    })
  }
  if (typeof bag?.maximum === 'number') {
    constraints.max = applyUpperLimit(constraints.max, { value: bag.maximum, inclusive: true })
  }
  if (typeof bag?.exclusiveMaximum === 'number') {
    constraints.max = applyUpperLimit(constraints.max, {
      value: bag.exclusiveMaximum,
      inclusive: false,
    })
  }

  return constraints
}

function nextAbove(value: number) {
  return value === 0 ? Number.EPSILON : value + Math.abs(value) * Number.EPSILON
}

function nextBelow(value: number) {
  return value === 0 ? -Number.EPSILON : value - Math.abs(value) * Number.EPSILON
}

function clampNumber(value: number, constraints: NumericConstraints) {
  let next = value
  let rounded = false
  let clamped = false

  if (constraints.integer && !Number.isInteger(next)) {
    next = Math.round(next)
    rounded = true
  }

  if (constraints.min) {
    const min = constraints.min.inclusive ? constraints.min.value : nextAbove(constraints.min.value)
    if (next < min) {
      next = min
      clamped = true
    }
  }

  if (constraints.max) {
    const max = constraints.max.inclusive ? constraints.max.value : nextBelow(constraints.max.value)
    if (next > max) {
      next = max
      clamped = true
    }
  }

  return {
    value: next,
    action: clamped ? 'clamped' : rounded ? 'rounded' : undefined,
  } satisfies { value: number; action?: NumericSanitizeIssue['action'] }
}

function getFiniteFallbackNumber(fallback: unknown, constraints: NumericConstraints) {
  if (typeof fallback !== 'number' || !Number.isFinite(fallback)) return undefined
  return clampNumber(fallback, constraints).value
}

function sanitizeNumber(
  schema: ZodSchemaLike | null,
  value: number,
  fallback: unknown,
  path: PropertyKey[],
): NumericSanitizeResult {
  const constraints = schema ? getNumberConstraints(schema) : { integer: false }

  if (!Number.isFinite(value)) {
    const replacement = getFiniteFallbackNumber(fallback, constraints)
    if (replacement === undefined) {
      return {
        value,
        omit: true,
        issues: [{ path, from: value, action: 'dropped' }],
      }
    }

    return {
      value: replacement,
      issues: [{ path, from: value, to: replacement, action: 'dropped' }],
    }
  }

  const clamped = clampNumber(value, constraints)
  if (!Object.is(clamped.value, value)) {
    return {
      value: clamped.value,
      issues: [
        {
          path,
          from: value,
          to: clamped.value,
          action: clamped.action ?? 'clamped',
        },
      ],
    }
  }

  return { value, issues: [] }
}

function sanitizeNumericValue(
  schema: ZodSchemaLike | null,
  value: unknown,
  fallback: unknown,
  path: PropertyKey[],
): NumericSanitizeResult {
  const defaultFallback = schema ? getSchemaDefault(schema) : undefined
  const effectiveFallback = fallback === undefined ? defaultFallback : fallback
  const unwrapped = unwrapSchema(schema)
  const def = getSchemaDef(unwrapped)

  if (def?.type === 'number') {
    if (typeof value !== 'number') return { value, issues: [] }
    return sanitizeNumber(unwrapped, value, effectiveFallback, path)
  }

  if (typeof value === 'number') {
    return sanitizeNumber(null, value, effectiveFallback, path)
  }

  if (def?.type === 'tuple' && Array.isArray(value)) {
    const fallbackItems = Array.isArray(effectiveFallback) ? effectiveFallback : []
    const next = [...value]
    const issues: NumericSanitizeIssue[] = []

    for (let index = 0; index < next.length; index += 1) {
      const itemSchema = def.items?.[index] ?? def.rest ?? null
      const child = sanitizeNumericValue(itemSchema, next[index], fallbackItems[index], [
        ...path,
        index,
      ])
      issues.push(...child.issues)

      if (child.omit) {
        return { value, omit: true, issues }
      }

      next[index] = child.value
    }

    return { value: issues.length > 0 ? next : value, issues }
  }

  if (def?.type === 'array' && Array.isArray(value)) {
    const fallbackItems = Array.isArray(effectiveFallback) ? effectiveFallback : []
    const next: unknown[] = []
    const issues: NumericSanitizeIssue[] = []
    let omitted = false

    for (let index = 0; index < value.length; index += 1) {
      const child = sanitizeNumericValue(def.element ?? null, value[index], fallbackItems[index], [
        ...path,
        index,
      ])
      issues.push(...child.issues)
      if (child.omit) {
        omitted = true
        continue
      }
      next.push(child.value)
    }

    return { value: issues.length > 0 || omitted ? next : value, issues }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const shape = def?.type === 'object' ? (unwrapped?.shape ?? def.shape ?? {}) : {}
    const fallbackObject =
      effectiveFallback &&
      typeof effectiveFallback === 'object' &&
      !Array.isArray(effectiveFallback)
        ? (effectiveFallback as Record<string, unknown>)
        : {}
    const input = value as Record<string, unknown>
    const next: Record<string, unknown> = { ...input }
    const issues: NumericSanitizeIssue[] = []

    for (const key of Object.keys(input)) {
      const child = sanitizeNumericValue(shape[key] ?? null, input[key], fallbackObject[key], [
        ...path,
        key,
      ])
      issues.push(...child.issues)

      if (child.omit) {
        delete next[key]
      } else {
        next[key] = child.value
      }
    }

    return { value: issues.length > 0 ? next : value, issues }
  }

  return { value, issues: [] }
}

function formatNumericValue(value: number) {
  if (Number.isNaN(value)) return 'NaN'
  if (value === Infinity) return 'Infinity'
  if (value === -Infinity) return '-Infinity'
  return String(value)
}

export function numericSanitizeIssuesToMessage(
  issues: NumericSanitizeIssue[] | null | undefined,
): string {
  if (!Array.isArray(issues)) return ''

  try {
    return issues
      .map((issue) => {
        const path = Array.isArray(issue?.path)
          ? issue.path.map(String).join('.') || '<root>'
          : '<unknown>'
        const to = issue?.to === undefined ? '' : ` -> ${formatNumericValue(issue.to)}`
        return `${path}: ${formatNumericValue(issue?.from)} ${issue?.action ?? 'sanitized'}${to}`
      })
      .join('; ')
  } catch {
    return '<diagnostic unavailable>'
  }
}

function warnSanitizedNodeMutation(
  mutation: 'create' | 'update',
  nodeId: AnyNodeId,
  issues: NumericSanitizeIssue[],
) {
  let message = '<diagnostic unavailable>'
  try {
    message = numericSanitizeIssuesToMessage(issues)
  } catch {
    // Reporting must never interrupt a node mutation.
  }

  try {
    console.warn(`[Scene] Sanitized invalid numeric node ${mutation}`, nodeId, message)
  } catch {
    // A broken diagnostic sink must not interrupt a node mutation either.
  }
}

/**
 * Source ids cannot be repaired the way the numeric fallback repairs a value:
 * any fix would drop or rewrite them (D5). A write that sets an invalid
 * `provenance` throws, whatever the node's kind (a plain plugin kind never
 * reaches a schema that knows the field), so the mutation applies nothing.
 */
function assertProvenanceWrite(nodeId: string, value: unknown): void {
  if (value === undefined) return
  const parsed = Provenance.safeParse(value)
  if (parsed.success) return
  const issue = parsed.error.issues[0]
  const at = ['provenance', ...(issue?.path ?? [])].join('.')
  throw new Error(`Node "${nodeId}": provenance refused at ${at}: ${issue?.message}`)
}

/**
 * A strict kind parses everything but `provenance`, which core checks on write
 * and carries verbatim: a stored over-cap value (kept at load) must not make
 * the node uneditable, and a schema that never declared the base field must
 * not drop it.
 */
function parseStrict(schema: { parse: (value: unknown) => unknown }, candidate: AnyNode): AnyNode {
  if (!Object.hasOwn(candidate, 'provenance')) return schema.parse(candidate) as AnyNode
  const { provenance, ...rest } = candidate as AnyNode & { provenance?: unknown }
  const parsed = schema.parse(rest) as AnyNode
  return provenance === undefined ? parsed : ({ ...parsed, provenance } as AnyNode)
}

function parseCreatedNode(node: AnyNode, parentId: AnyNodeId | null): AnyNode {
  assertElementWriteShape(node)
  if (node.type === 'element-type' && parentId !== null)
    throw new Error('Element types cannot be parented')
  const candidate = node.type === 'element-type' ? node : { ...node, parentId }
  if (
    isNativeConstruction(candidate) &&
    !candidate.containedIn &&
    parentId &&
    /^(level|building|site)_/.test(parentId)
  )
    candidate.containedIn =
      parentId as import('../../schema/nodes/element').ElementLike['containedIn']
  assertProvenanceWrite(candidate.id, (candidate as { provenance?: unknown }).provenance)
  const registered = nodeRegistry.forNode(candidate)?.schema
  // Generated definitions must reject invalid geometry instead of retaining a failed parse.
  if (registered?.meta?.()?.strictMutations === true) return parseStrict(registered, candidate)
  const parsed = parseNode(candidate)
  if (parsed.success) return parsed.data

  const schema = getNodeSchemaForCandidate(candidate)
  const sanitized = sanitizeNumericValue(schema, candidate, undefined, [])

  if (sanitized.issues.length === 0) {
    return candidate as AnyNode
  }

  warnSanitizedNodeMutation('create', node.id, sanitized.issues)

  return sanitized.value as AnyNode
}

// An explicit `key: undefined` in update data REMOVES the key: optional
// fields like wall.height encode a mode by their absence (absent =
// plane-bound top), and zod's safeParse echoes explicit-undefined keys, so
// a plain spread would leave a lingering own key that breaks `'height' in
// node` checks.
function mergeNodeUpdate(currentNode: AnyNode, patch: Partial<AnyNode>): AnyNode {
  const merged: Record<string, unknown> = { ...currentNode, ...patch }
  for (const key of Object.keys(patch)) {
    if ((patch as Record<string, unknown>)[key] === undefined) delete merged[key]
  }
  return merged as AnyNode
}

function editsPath(node: AnyNode | undefined, data: Partial<AnyNode>) {
  return (
    hasNativeTrait(node, 'joins') &&
    isNativeConstruction(node) &&
    Object.keys(data).every((key) => key === 'start' || key === 'end' || key === 'supportSlabId')
  )
}
function parseUpdatedNode(currentNode: AnyNode, data: Partial<AnyNode>): AnyNode {
  // Only a write of the field is checked: a stored over-cap value stays editable.
  if (Object.hasOwn(data, 'provenance'))
    assertProvenanceWrite(currentNode.id, (data as { provenance?: unknown }).provenance)
  const candidate = mergeNodeUpdate(currentNode, data)
  assertElementWriteShape(candidate)
  // Graph links survive schemas that omit children; only an explicit patch may change them.
  const preserveChildren = (updated: AnyNode): AnyNode =>
    !Object.hasOwn(data, 'children') &&
    'children' in currentNode &&
    Array.isArray(currentNode.children)
      ? ({ ...updated, children: currentNode.children } as AnyNode)
      : updated
  const registered = nodeRegistry.forNode(currentNode)?.schema
  // Generated definitions must reject invalid geometry instead of retaining a failed parse.
  if (registered?.meta?.()?.strictMutations === true)
    return preserveChildren(parseStrict(registered, candidate))
  // Retain references to unchanged nested structures on endpoint moves.
  // The transaction validates the native branch and the final relationships.
  if (
    editsPath(currentNode, data) &&
    [(candidate as WallNode).start, (candidate as WallNode).end].every(
      (p) => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]),
    )
  )
    return candidate
  const parsed = parseNode(candidate)
  if (parsed.success) return preserveChildren(parsed.data)

  const schema = getNodeSchemaForCandidate(candidate)
  const sanitized = sanitizeNumericValue(schema, data, currentNode, [])

  if (sanitized.issues.length === 0) {
    return candidate
  }

  warnSanitizedNodeMutation('update', currentNode.id, sanitized.issues)

  return mergeNodeUpdate(currentNode, sanitized.value as Partial<AnyNode>)
}

export function shouldRefreshDefaultRidgeVents(data: Partial<AnyNode>) {
  return Object.keys(data).some((key) => DEFAULT_RIDGE_VENT_REFRESH_FIELDS.has(key))
}

function refreshDefaultRidgeVentsForSegment(
  nextNodes: Record<AnyNodeId, AnyNode>,
  segment: RoofSegmentNode,
  addedRoots: AnyNodeId[],
): AnyNodeId[] {
  const childIds = Array.isArray(segment.children) ? (segment.children as AnyNodeId[]) : []
  if (!isAutoRidgeVentEnabled(segment, nextNodes)) return []

  const defaultIds = childIds.filter((childId) =>
    isDefaultRidgeVentNode(nextNodes[childId], segment.id),
  )
  const first = defaultIds[0] && nextNodes[defaultIds[0]]
  let typeId = first && 'typeId' in first ? first.typeId : undefined
  const defaultIdSet = new Set(defaultIds)
  for (const id of defaultIds) {
    delete nextNodes[id]
  }

  const nextVents = createDefaultRidgeVentsForSegment(segment)
  const created: AnyNodeId[] = []
  // A flat roof can acquire its first ridge in this edit.
  if (nextVents.length && !typeId) {
    const type = roofVentType(
      'ridge-vent',
      (id) => nextNodes[id],
      queryNodes(nextNodes, { type: 'element-type' }),
    )
    typeId = type.id
    if (!nextNodes[type.id]) {
      nextNodes[type.id] = type
      addedRoots.push(type.id)
      created.push(type.id)
    }
  }
  for (const vent of nextVents) {
    created.push(vent.id)
    nextNodes[vent.id as AnyNodeId] = {
      ...vent,
      typeId,
      parentId: segment.id,
    } as AnyNode
  }

  nextNodes[segment.id as AnyNodeId] = {
    ...segment,
    children: [
      ...childIds.filter((childId) => !defaultIdSet.has(childId)),
      ...nextVents.map((vent) => vent.id as AnyNodeId),
    ],
  } as AnyNode

  return created
}

export function shouldRefreshDefaultGutters(data: Partial<AnyNode>) {
  return Object.keys(data).some((key) => DEFAULT_GUTTER_REFRESH_FIELDS.has(key))
}

function getLeanToGutterExclusions(
  nodes: Record<AnyNodeId, AnyNode>,
  segmentId: RoofSegmentNode['id'],
): GutterEdgeExclusion[] {
  return Object.values(nodes).flatMap((node) => {
    if (
      node.type !== 'lean-to-extension' ||
      node.connectionMode !== 'auto' ||
      node.hostRoofSegmentId !== segmentId ||
      !node.hostRoofEdge
    ) {
      return []
    }
    const range = node.hostRoofEdgeRange ?? [0, 1]
    return [{ side: node.hostRoofEdge, from: range[0], to: range[1] }]
  })
}

function addLeanToHostRoofId(
  node: AnyNode | undefined,
  nodes: Record<AnyNodeId, AnyNode>,
  roofIds: Set<AnyNodeId>,
) {
  if (node?.type !== 'lean-to-extension' || !node.hostRoofSegmentId) return
  const segment = nodes[node.hostRoofSegmentId as AnyNodeId]
  const roofId =
    segment?.type === 'roof-segment'
      ? (segment.parentId as AnyNodeId | null)
      : (node.hostRoofId as AnyNodeId | undefined)
  if (roofId && nodes[roofId]?.type === 'roof') roofIds.add(roofId)
}

type DefaultGutterRefreshResult = {
  dirtyIds: AnyNodeId[]
  deletedIds: AnyNodeId[]
}

// When an eave carries several default gutter runs on the same side (e.g. a run
// split by a lean-to exclusion), reuse the existing node whose plan position is
// closest to the desired run rather than an arbitrary queue order — otherwise
// the runs swap positions and their downspouts follow the wrong segment.
function takeNearestGutterId(
  candidateIds: AnyNodeId[],
  desired: GutterNode,
  nodes: Record<AnyNodeId, AnyNode>,
): AnyNodeId | undefined {
  if (candidateIds.length === 0) return undefined
  let bestIndex = 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let i = 0; i < candidateIds.length; i++) {
    const node = nodes[candidateIds[i]!]
    const position =
      node && 'position' in node ? (node.position as number[] | undefined) : undefined
    const dx = (position?.[0] ?? 0) - desired.position[0]
    const dz = (position?.[2] ?? 0) - desired.position[2]
    const distance = dx * dx + dz * dz
    if (distance < bestDistance) {
      bestDistance = distance
      bestIndex = i
    }
  }
  return candidateIds.splice(bestIndex, 1)[0]
}

function refreshDefaultGuttersForSegment(
  nextNodes: Record<AnyNodeId, AnyNode>,
  segment: RoofSegmentNode,
  roofSegments: readonly RoofSegmentNode[],
): DefaultGutterRefreshResult {
  const childIds = Array.isArray(segment.children) ? (segment.children as AnyNodeId[]) : []
  const existingIds = childIds.filter((childId) =>
    isDefaultGutterNode(nextNodes[childId], segment.id),
  )
  if (!isAutoGutterEnabled(segment, nextNodes) && existingIds.length === 0) {
    return { dirtyIds: [], deletedIds: [] }
  }

  const existingBySide = new Map<GutterEaveSide, AnyNodeId[]>()
  for (const id of existingIds) {
    const side = getDefaultGutterSide(nextNodes[id], segment.id)
    if (!side) continue
    const ids = existingBySide.get(side) ?? []
    ids.push(id)
    existingBySide.set(side, ids)
  }

  const desiredGutters = isAutoGutterEnabled(segment, nextNodes)
    ? createDefaultGuttersForSegment(
        segment,
        roofSegments,
        getLeanToGutterExclusions(nextNodes, segment.id),
      )
    : []
  const desiredChildIds: AnyNodeId[] = []
  const dirtyIds: AnyNodeId[] = []

  for (const desired of desiredGutters) {
    const side = getDefaultGutterSide(desired, segment.id)
    if (!side) continue
    const matchingIds = existingBySide.get(side)
    const existingId = matchingIds
      ? takeNearestGutterId(matchingIds, desired, nextNodes)
      : undefined

    if (existingId) {
      const existing = nextNodes[existingId] as GutterNode
      nextNodes[existingId] = {
        ...existing,
        parentId: segment.id,
        roofSegmentId: segment.id,
        position: desired.position,
        rotation: desired.rotation,
        length: desired.length,
      } as AnyNode
      desiredChildIds.push(existingId)
      dirtyIds.push(existingId)
      continue
    }

    const desiredId = desired.id as AnyNodeId
    nextNodes[desiredId] = { ...desired, parentId: segment.id } as AnyNode
    desiredChildIds.push(desiredId)
    dirtyIds.push(desiredId)
  }

  const retainedIdSet = new Set(desiredChildIds)
  const deletedIds = existingIds.filter((id) => !retainedIdSet.has(id))
  const deletedGutterIds = new Set(deletedIds)
  for (const nodeId of childIds) {
    const node = nextNodes[nodeId]
    if (
      node?.type === 'downspout' &&
      downspoutMount(node).gutterId &&
      deletedGutterIds.has(downspoutMount(node).gutterId as AnyNodeId)
    ) {
      deletedIds.push(nodeId)
    }
  }

  const deletedIdSet = new Set(deletedIds)
  for (const id of deletedIds) delete nextNodes[id]

  // Replaying an already settled update must not move retained gutters
  // past their downspouts. Only a newly created run needs a new slot.
  const present = new Set(childIds)
  nextNodes[segment.id as AnyNodeId] = {
    ...segment,
    children: [
      ...childIds.filter((childId) => !deletedIdSet.has(childId)),
      ...desiredChildIds.filter((childId) => !present.has(childId)),
    ],
  } as AnyNode

  return { dirtyIds, deletedIds }
}

function getRoofSegments(
  nextNodes: Record<AnyNodeId, AnyNode>,
  segment: RoofSegmentNode,
): RoofSegmentNode[] {
  const roof = segment.parentId ? nextNodes[segment.parentId as AnyNodeId] : undefined
  if (!(roof && roof.type === 'roof')) return [segment]
  return (roof.children ?? [])
    .map((childId) => nextNodes[childId as AnyNodeId])
    .filter((node): node is RoofSegmentNode => node?.type === 'roof-segment')
}

function refreshDefaultDownspoutsForRoof(
  nextNodes: Record<AnyNodeId, AnyNode>,
  roofSegments: readonly RoofSegmentNode[],
): DefaultGutterRefreshResult {
  const gutters = roofSegments.flatMap((segment) => {
    const current = nextNodes[segment.id as AnyNodeId]
    if (current?.type !== 'roof-segment') return []
    return (current.children ?? [])
      .map((childId) => nextNodes[childId as AnyNodeId])
      .filter(
        (node): node is GutterNode =>
          node?.type === 'gutter' && isDefaultGutterNode(node, current.id),
      )
  })
  const gutterById = new Map<string, GutterNode>(gutters.map((gutter) => [gutter.id, gutter]))
  const downspouts = roofSegments
    .flatMap((segment) => (segment.children ?? []).map((id) => nextNodes[id as AnyNodeId]))
    .filter(
      (node): node is DownspoutNode =>
        node?.type === 'downspout' && gutterById.has(downspoutMount(node).gutterId ?? ''),
    )
  const generated = downspouts.filter((downspout) => {
    if (!isDefaultDownspoutNode(downspout)) return false
    const { gutterId, outletId } = downspoutMount(downspout)
    const gutter = gutterId ? gutterById.get(gutterId) : undefined
    return gutter?.outlets.some(
      (outlet) => outlet.id === outletId && outlet.generatedBy === 'default-downspout',
    )
  })
  const generatedIds = new Set(generated.map((downspout) => downspout.id))
  const manual = downspouts.filter((downspout) => !generatedIds.has(downspout.id))
  const placements = planAutomaticDownspouts({
    segments: roofSegments,
    gutters,
    downspouts: manual,
  })
  const segmentById = new Map<string, RoofSegmentNode>(
    roofSegments.map((segment) => [segment.id, segment]),
  )
  const availableByGutter = new Map<string, DownspoutNode[]>()
  for (const downspout of generated) {
    const { gutterId } = downspoutMount(downspout)
    if (!gutterId) continue
    const available = availableByGutter.get(gutterId) ?? []
    available.push(downspout)
    availableByGutter.set(gutterId, available)
  }

  const retainedIds = new Set<AnyNodeId>()
  const retainedOutletIds = new Set<string>()
  const dirtyIds = new Set<AnyNodeId>()
  const deletedIds: AnyNodeId[] = []
  const linksByGutter = new Map(
    gutters.map((g) => [
      g.id,
      (g.links ?? []).filter((l) => !generatedIds.has(l.target as DownspoutNode['id'])),
    ]),
  )
  const outletsByGutter = new Map(gutters.map((gutter) => [gutter.id, [...(gutter.outlets ?? [])]]))

  for (const placement of placements) {
    const gutter = gutterById.get(placement.gutterId)
    if (!gutter?.roofSegmentId) continue
    const segment = segmentById.get(gutter.roofSegmentId)
    if (!segment) continue
    const outlets = outletsByGutter.get(gutter.id) ?? []
    const available = availableByGutter.get(gutter.id) ?? []
    let bestIndex = -1
    let bestDistance = Number.POSITIVE_INFINITY
    for (let index = 0; index < available.length; index++) {
      const candidate = available[index]!
      const outlet = outlets.find((entry) => entry.id === downspoutMount(candidate).outletId)
      const distance = outlet ? Math.abs(outlet.offset - placement.offset) : 0
      if (distance < bestDistance) {
        bestDistance = distance
        bestIndex = index
      }
    }

    const existing = bestIndex >= 0 ? available.splice(bestIndex, 1)[0] : undefined
    const outletId = (existing && downspoutMount(existing).outletId) ?? generateId('outlet')
    const outletIndex = outlets.findIndex((outlet) => outlet.id === outletId)
    const outlet = {
      id: outletId,
      offset: placement.offset,
      diameter: 0.07,
      generatedBy: 'default-downspout' as const,
    }
    if (outletIndex >= 0) outlets[outletIndex] = { ...outlets[outletIndex]!, ...outlet }
    else outlets.push(outlet)
    outletsByGutter.set(gutter.id, outlets)
    retainedOutletIds.add(outletId)

    const length = resolveAutomaticDownspoutLength(nextNodes, segment, gutter, placement.offset)
    const downspout = existing
      ? ({
          ...existing,
          parentId: segment.id,
          links: [downspoutLink(gutter.id, outletId)],
          length: existing.lengthMode === 'manual' ? existing.length : length,
          lengthMode: existing.lengthMode === 'manual' ? 'manual' : 'to-ground',
        } as DownspoutNode)
      : DownspoutNodeSchema.parse({
          name: 'Downspout',
          parentId: segment.id,
          links: [downspoutLink(gutter.id, outletId)],
          length,
          lengthMode: 'to-ground',
          diameter: outlet.diameter,
          metadata: defaultDownspoutMetadata(),
        })
    nextNodes[downspout.id as AnyNodeId] = downspout as AnyNode
    linksByGutter.get(gutter.id)!.push(outletLink(downspout.id, outletId))
    retainedIds.add(downspout.id as AnyNodeId)
    dirtyIds.add(downspout.id as AnyNodeId)

    const currentSegment = nextNodes[segment.id as AnyNodeId]
    if (currentSegment?.type === 'roof-segment') {
      nextNodes[segment.id as AnyNodeId] = {
        ...currentSegment,
        children: Array.from(new Set([...(currentSegment.children ?? []), downspout.id])),
      } as AnyNode
      dirtyIds.add(segment.id as AnyNodeId)
    }
  }

  for (const [gutterId, outlets] of outletsByGutter) {
    const gutter = nextNodes[gutterId as AnyNodeId]
    if (gutter?.type !== 'gutter') continue
    nextNodes[gutterId as AnyNodeId] = {
      ...gutter,
      links: linksByGutter.get(gutter.id)!,
      outlets: outlets.filter(
        (outlet) => outlet.generatedBy !== 'default-downspout' || retainedOutletIds.has(outlet.id),
      ),
    } as AnyNode
    dirtyIds.add(gutterId as AnyNodeId)
  }

  for (const downspout of generated) {
    const downspoutId = downspout.id as AnyNodeId
    if (retainedIds.has(downspoutId)) continue
    const { gutterId, outletId } = downspoutMount(downspout)
    const gutter = gutterId ? nextNodes[gutterId as AnyNodeId] : undefined
    if (gutter?.type === 'gutter' && outletId) {
      nextNodes[gutter.id as AnyNodeId] = {
        ...gutter,
        outlets: (gutter.outlets ?? []).filter((outlet) => outlet.id !== outletId),
      } as AnyNode
      dirtyIds.add(gutter.id as AnyNodeId)
    }
    const parent = downspout.parentId ? nextNodes[downspout.parentId as AnyNodeId] : undefined
    if (parent?.type === 'roof-segment') {
      nextNodes[parent.id as AnyNodeId] = {
        ...parent,
        children: (parent.children ?? []).filter((childId) => childId !== downspout.id),
      } as AnyNode
      dirtyIds.add(parent.id as AnyNodeId)
    }
    delete nextNodes[downspoutId]
    deletedIds.push(downspoutId)
  }

  return { dirtyIds: [...dirtyIds], deletedIds }
}

function refreshDefaultGuttersForRoof(
  nextNodes: Record<AnyNodeId, AnyNode>,
  segment: RoofSegmentNode,
): DefaultGutterRefreshResult {
  const roofSegments = getRoofSegments(nextNodes, segment)
  const dirtyIds: AnyNodeId[] = []
  const deletedIds: AnyNodeId[] = []
  for (const roofSegment of roofSegments) {
    const current = nextNodes[roofSegment.id as AnyNodeId]
    if (current?.type !== 'roof-segment') continue
    const result = refreshDefaultGuttersForSegment(nextNodes, current, roofSegments)
    dirtyIds.push(...result.dirtyIds)
    deletedIds.push(...result.deletedIds)
  }
  const downspoutResult = refreshDefaultDownspoutsForRoof(nextNodes, roofSegments)
  dirtyIds.push(...downspoutResult.dirtyIds)
  deletedIds.push(...downspoutResult.deletedIds)
  return { dirtyIds, deletedIds }
}

function collectDefaultGutterRefresh(
  result: DefaultGutterRefreshResult,
  dirtyIds: Set<AnyNodeId>,
  deletedIds: Set<AnyNodeId>,
) {
  for (const id of result.dirtyIds) dirtyIds.add(id)
  for (const id of result.deletedIds) deletedIds.add(id)
}

function refreshDefaultGuttersForRoofIds(
  nextNodes: Record<AnyNodeId, AnyNode>,
  roofIds: Iterable<AnyNodeId>,
  dirtyIds: Set<AnyNodeId>,
  deletedIds: Set<AnyNodeId>,
) {
  for (const roofId of new Set(roofIds)) {
    const roof = nextNodes[roofId]
    if (roof?.type !== 'roof') continue
    const segment = (roof.children ?? [])
      .map((childId) => nextNodes[childId as AnyNodeId])
      .find((child): child is RoofSegmentNode => child?.type === 'roof-segment')
    if (!segment) continue
    collectDefaultGutterRefresh(
      refreshDefaultGuttersForRoof(nextNodes, segment),
      dirtyIds,
      deletedIds,
    )
  }
}

// One frame's pending dirty marks per scene environment, so a detached scene's update never
// cancels (or receives) the editor's.
type PendingDirtyMarks = { frame: number | null; ids: Set<AnyNodeId> }
const PENDING_DIRTY_MARKS = Symbol('pending-dirty-marks')
const pendingDirtyMarks = () =>
  currentSceneEnvironment().slot<PendingDirtyMarks>(PENDING_DIRTY_MARKS, () => ({
    frame: null,
    ids: new Set(),
  }))

/** The current environment's authored updates whose deferred dirty intent has not reached render systems yet. */
export function getPendingNodeUpdateCount(): number {
  return pendingDirtyMarks().ids.size
}

function buildWallMergePlans(
  nodes: Record<AnyNodeId, AnyNode>,
  idsToDelete: AnyNodeId[],
): WallMergePlan[] {
  const deletedWalls = idsToDelete
    .map((id) => nodes[id])
    .filter((node): node is WallNode => hasNativeTrait(node, 'joins'))
  const skippedWallIds = new Set(idsToDelete)
  const usedWallIds = new Set<AnyNodeId>()
  const mergePlans: WallMergePlan[] = []

  for (const deletedWall of deletedWalls) {
    for (const port of ['start', 'end'] as const) {
      const junction = deletedWall[port]
      const candidates = deletedWall.links.flatMap((link) => {
        if (link.port !== port || link.targetPort === 'through') return []
        const node = nodes[link.target]
        return hasNativeTrait(node, 'joins') &&
          !skippedWallIds.has(node.id) &&
          !usedWallIds.has(node.id)
          ? [node]
          : []
      })

      if (candidates.length !== 2) {
        continue
      }

      const sortedCandidates = [...candidates].sort((a, b) => {
        const attachmentDiff = (b.children?.length ?? 0) - (a.children?.length ?? 0)
        if (attachmentDiff !== 0) {
          return attachmentDiff
        }
        return a.id.localeCompare(b.id)
      })
      const [primary, secondary] = sortedCandidates
      if (
        !(
          primary &&
          secondary &&
          areWallStylesCompatible(primary, secondary) &&
          areWallsCollinearAcrossPoint(primary, secondary, junction)
        )
      ) {
        continue
      }

      const { start, end } = resolveMergedWallEndpoints(primary, secondary, junction)
      // A heal that would repaint a room, overflow a side's regions or kink a slope leaves the
      // walls split.
      const mergedTop = mergedWallTop(primary, secondary, junction, (wall, t) =>
        getWallEffectiveHeightForNodes(wall, nodes, t),
      )
      const mergedFaceRegions = mergeWallFaceRegions([primary, secondary], start, end)
      const zoneUpdates = planMergedZoneReferences(nodes, primary, secondary, start, end)
      if (!(mergedTop && mergedFaceRegions && zoneUpdates)) continue
      const mergedChildren = Array.from(
        new Set([...(primary.children ?? []), ...(secondary.children ?? [])]),
      ) as WallNode['children']
      const attachmentUpdates = buildMergedWallAttachmentUpdates(
        primary,
        secondary,
        primary.id,
        start,
        end,
        nodes,
      )

      mergePlans.push({
        primaryWallId: primary.id,
        secondaryWallId: secondary.id,
        mergedStart: start,
        mergedEnd: end,
        mergedChildren,
        mergedTop,
        mergedFaceRegions: mergedFaceRegions.length > 0 ? mergedFaceRegions : undefined,
        attachmentUpdates,
        zoneUpdates,
      })
      usedWallIds.add(primary.id)
      usedWallIds.add(secondary.id)
    }
  }

  return mergePlans
}

const createNodesActionImpl = (
  set: (fn: (state: SceneState) => Partial<SceneState>) => void,
  get: () => SceneState,
  ops: NodeCreateOp[],
  options?: DerivedWriteOptions,
) => {
  if (get().readOnly) return
  ops = filterDerivedNodeWrites(get().nodes, { create: ops }, options).create
  if (!ops.length) return
  if (options?.derivedWriter === DERIVED_WRITER_TOKEN)
    noteDerivedNodeWrites(ops.map((op) => ({ id: op.node.id })))
  const extraNodesToMarkDirty = new Set<AnyNodeId>()
  const extraNodesToClearDirty = new Set<AnyNodeId>()
  set((state) => {
    const nextNodes = editRecord(state.nodes)
    const nextRootIds = [...state.rootNodeIds]
    const nextCollections = editRecord(state.collections)

    // A standalone creation can only carry joins within its own fragment.
    // Connecting to an existing peer requires a paired update in applyNodeChanges.
    const arrivals = new Map(ops.map(({ node }) => [node.id, node.id]))
    for (const { node, parentId, collectionIds } of ops) {
      const effectiveParentId = parentId ?? (node.parentId as AnyNodeId | null) ?? null

      const newNode = joinCollections(
        nextCollections,
        parseCreatedNode(
          hasNativeTrait(node, 'joins') && node.links?.length
            ? { ...node, links: remapWallRow(node.links, arrivals, true) }
            : node,
          effectiveParentId,
        ),
        collectionIds,
      )
      if (wouldCreateHierarchyCycle(newNode.id, effectiveParentId, nextNodes)) {
        throw new Error(
          `invalid hierarchy: placing "${newNode.id}" under "${effectiveParentId}" would create a cycle`,
        )
      }

      nextNodes[newNode.id] = newNode

      // 2. Update the Parent's children list. We append to ANY container
      // parent (kind has `children` in its schema) — if the field is
      // present but undefined (e.g. an old saved scene from before the
      // kind gained children), we initialise to `[]` first so the
      // reparenting goes through. Without this, hosting items on an
      // old shelf (v1, before `children` was added) silently no-ops:
      // the item is reparented to the shelf but the shelf's children
      // array is never updated, so `ParametricNodeRenderer` doesn't
      // mount it and the item "disappears".
      if (effectiveParentId && nextNodes[effectiveParentId]) {
        const parent = nextNodes[effectiveParentId]
        if ('children' in parent) {
          const existing = (parent as { children?: unknown }).children
          const children = Array.isArray(existing) ? (existing as AnyNodeId[]) : []
          nextNodes[effectiveParentId] = {
            ...parent,
            children: Array.from(new Set([...children, newNode.id])) as any,
          }
        }
      } else if (!effectiveParentId) {
        // 3. Handle Root nodes
        if (!nextRootIds.includes(newNode.id)) {
          nextRootIds.push(newNode.id)
        }
      }
    }

    const refreshedRoofIds = new Set<AnyNodeId>()
    for (const { node } of ops) {
      const created = nextNodes[node.id as AnyNodeId]
      if (created?.type === 'roof-segment' && created.parentId) {
        refreshedRoofIds.add(created.parentId as AnyNodeId)
      }
      addLeanToHostRoofId(created, nextNodes, refreshedRoofIds)
    }
    refreshDefaultGuttersForRoofIds(
      nextNodes,
      refreshedRoofIds,
      extraNodesToMarkDirty,
      extraNodesToClearDirty,
    )

    addActiveSceneCommitNodeIds([...extraNodesToMarkDirty, ...extraNodesToClearDirty])

    const joined = Object.entries(nextCollections).some(
      ([id, collection]) => state.collections[id as CollectionId] !== collection,
    )
    return {
      nodes: nextNodes,
      rootNodeIds: nextRootIds,
      ...(joined && { collections: nextCollections }),
    }
  })

  // 4. System Sync
  ops.forEach(({ node, parentId }) => {
    get().markDirty(node.id)
    if (parentId) get().markDirty(parentId)
    else if (node.parentId) get().markDirty(node.parentId as AnyNodeId)
  })
  for (const id of extraNodesToMarkDirty) get().markDirty(id)
  for (const id of extraNodesToClearDirty) get().clearDirty(id)
}

/**
 * A created node joins the collections it is given, or an item those its mirror
 * names, so a duplicate or a same-project paste stays a member; ids of
 * collections this scene lacks (a paste from another project) are dropped.
 * Writes the joined collections into `collections` and returns the node, an
 * item with its mirror set to what it joined.
 */
export function joinCollections(
  collections: Record<CollectionId, Collection>,
  node: AnyNode,
  requested = node.type === 'item' ? node.collectionIds : undefined,
): AnyNode {
  const collectionIds = (requested ?? []).filter((id) => collections[id])
  for (const id of collectionIds) {
    const collection = collections[id]!
    if (!collection.nodeIds.includes(node.id))
      collections[id] = { ...collection, nodeIds: [...collection.nodeIds, node.id] }
  }
  if (node.type !== 'item' || sameIds(node.collectionIds ?? [], collectionIds)) return node
  return { ...node, collectionIds }
}

function sameIds(left: readonly CollectionId[], right: readonly CollectionId[]) {
  return left.length === right.length && left.every((id, index) => right[index] === id)
}

/** The collections `id` belongs to: membership lives on the collection for every kind. */
export function collectionIdsOf(
  collections: Readonly<Record<CollectionId, Collection>>,
  id: AnyNodeId,
): CollectionId[] {
  return (Object.values(collections) as Collection[])
    .filter((collection) => collection.nodeIds.includes(id))
    .map((collection) => collection.id)
}

/** Membership lives on the collection; only items mirror it, so every collection is checked. */
function removeFromCollections(collections: Record<CollectionId, Collection>, id: AnyNodeId) {
  for (const [collectionId, collection] of Object.entries(collections) as [
    CollectionId,
    Collection,
  ][]) {
    if (collection.nodeIds.includes(id))
      collections[collectionId] = {
        ...collection,
        nodeIds: collection.nodeIds.filter((nodeId) => nodeId !== id),
      }
  }
}

const applyNodeChangesActionImpl = (
  set: (fn: (state: SceneState) => Partial<SceneState>) => void,
  get: () => SceneState,
  changes: { create?: NodeCreateOp[]; update?: NodeUpdateOp[]; delete?: NodeDeleteOp[] },
  options?: DerivedWriteOptions,
) => {
  if (get().readOnly) return
  changes = convertDerivedPlateHoleWrites(get().nodes, changes, options)
  changes = filterDerivedNodeWrites(get().nodes, changes, options)
  if (!changes.create?.length && !changes.update?.length && !changes.delete?.length) return
  if (options?.derivedWriter === DERIVED_WRITER_TOKEN)
    noteDerivedNodeWrites([
      ...(changes.create ?? []).map((op) => ({ id: op.node.id })),
      ...changedDerivedFields(get().nodes, changes.update ?? []),
      ...(changes.delete ?? []).filter((id) => get().nodes[id]).map((id) => ({ id })),
    ])

  const createOps = changes.create ?? []
  const deletionIntent =
    options?.derivedWriter === DERIVED_WRITER_TOKEN
      ? []
      : derivedDeletionIntent(get().nodes, changes.delete ?? [])
  const updateOps = [...(changes.update ?? []), ...deletionIntent]
  const deleteOps = changes.delete ?? []
  const nodesToMarkDirty = new Set<AnyNodeId>()
  const nodesToClearDirty = new Set<AnyNodeId>()
  const parentsToMarkDirty = new Set<AnyNodeId>()

  set((state) => {
    let nextNodes = editRecord(state.nodes)
    const nextCollections = editRecord(state.collections)
    const nextRootIds = [...state.rootNodeIds]
    let resolvedRootIds = nextRootIds
    const roofsToRefresh = new Set<AnyNodeId>()

    // Stage identities first. A transfer can target a parent created later in
    // this gesture, and a disappearing parent must not collect the departing child.
    const transfers = updateOps.filter(
      ({ id, data }) => data.parentId !== undefined && data.parentId !== state.nodes[id]?.parentId,
    )
    for (const { node, parentId, collectionIds } of createOps) {
      const parent = parentId ?? (node.parentId as AnyNodeId | null) ?? null
      nextNodes[node.id] = joinCollections(
        nextCollections,
        parseCreatedNode(node, parent),
        collectionIds,
      )
    }
    for (const { id, data } of updateOps) {
      const currentNode = nextNodes[id]
      if (!currentNode) continue
      addLeanToHostRoofId(currentNode, nextNodes, roofsToRefresh)
      const updatedNode = parseUpdatedNode(currentNode, data)
      addLeanToHostRoofId(updatedNode, nextNodes, roofsToRefresh)

      if (data.parentId !== undefined && data.parentId !== currentNode.parentId) {
        const newParentId = data.parentId as AnyNodeId | null
        if (wouldCreateHierarchyCycle(id, newParentId, nextNodes)) {
          throw new Error(
            `invalid hierarchy: placing "${id}" under "${newParentId}" would create a cycle`,
          )
        }
        const oldParentId = currentNode.parentId as AnyNodeId | null
        if (oldParentId && nextNodes[oldParentId]) {
          const oldParent = nextNodes[oldParentId] as AnyContainerNode
          nextNodes[oldParent.id] = {
            ...oldParent,
            children: oldParent.children.filter((childId) => childId !== id),
          } as AnyNode
          parentsToMarkDirty.add(oldParent.id)
        }

        if (newParentId && nextNodes[newParentId]) {
          const newParent = nextNodes[newParentId] as AnyContainerNode
          nextNodes[newParent.id] = {
            ...newParent,
            children: Array.from(
              new Set([...(Array.isArray(newParent.children) ? newParent.children : []), id]),
            ),
          } as AnyNode
          parentsToMarkDirty.add(newParent.id)
        }
      }

      nextNodes[id] = updatedNode
      if (updatedNode.type === 'roof-segment' && shouldRefreshDefaultRidgeVents(data)) {
        for (const ventId of refreshDefaultRidgeVentsForSegment(
          nextNodes,
          updatedNode,
          nextRootIds,
        )) {
          nodesToMarkDirty.add(ventId)
        }
      }
      const currentSegment = nextNodes[id]
      if (currentSegment?.type === 'roof-segment' && shouldRefreshDefaultGutters(data)) {
        if (currentSegment.parentId) roofsToRefresh.add(currentSegment.parentId as AnyNodeId)
      }
      nodesToMarkDirty.add(id)
    }

    for (const { node, parentId } of createOps) {
      const effectiveParentId = parentId ?? (node.parentId as AnyNodeId | null) ?? null
      const newNode = nextNodes[node.id]!
      if (wouldCreateHierarchyCycle(newNode.id, effectiveParentId, nextNodes)) {
        throw new Error(
          `invalid hierarchy: placing "${newNode.id}" under "${effectiveParentId}" would create a cycle`,
        )
      }

      nodesToMarkDirty.add(newNode.id as AnyNodeId)
      if (newNode.type === 'roof-segment' && effectiveParentId) {
        roofsToRefresh.add(effectiveParentId)
      }
      addLeanToHostRoofId(newNode, nextNodes, roofsToRefresh)

      if (effectiveParentId && nextNodes[effectiveParentId]) {
        const parent = nextNodes[effectiveParentId]
        if ('children' in parent && Array.isArray(parent.children)) {
          nextNodes[effectiveParentId] = {
            ...parent,
            children: Array.from(new Set([...parent.children, newNode.id])) as any,
          }
          parentsToMarkDirty.add(effectiveParentId)
        }
      } else if (!effectiveParentId && !nextRootIds.includes(newNode.id as AnyNodeId)) {
        nextRootIds.push(newNode.id as AnyNodeId)
      }
    }

    const allIdsToDelete = new Set<AnyNodeId>()
    const collectDelete = (id: AnyNodeId) => {
      if (allIdsToDelete.has(id)) return
      allIdsToDelete.add(id)
      const node = nextNodes[id]
      if (node && 'children' in node && Array.isArray(node.children)) {
        for (const childId of node.children) {
          collectDelete(childId as AnyNodeId)
        }
      }
    }

    for (const id of deleteOps) {
      collectDelete(id)
    }

    for (const id of allIdsToDelete) {
      const node = nextNodes[id]
      addLeanToHostRoofId(node, nextNodes, roofsToRefresh)
      if (node?.type === 'roof-segment' && node.parentId) {
        roofsToRefresh.add(node.parentId as AnyNodeId)
      }
    }

    for (const id of allIdsToDelete) {
      const node = nextNodes[id]
      if (!node) continue

      const parentId = node.parentId as AnyNodeId | null
      if (parentId && nextNodes[parentId] && !allIdsToDelete.has(parentId)) {
        const parent = nextNodes[parentId] as AnyContainerNode
        if (parent.children) {
          nextNodes[parent.id] = {
            ...parent,
            children: parent.children.filter((childId) => childId !== id),
          } as AnyNode
          parentsToMarkDirty.add(parent.id)
        }
      }

      resolvedRootIds = resolvedRootIds.filter((rootId) => rootId !== id)

      removeFromCollections(nextCollections, id)

      delete nextNodes[id]
      // A mark left on a deleted node would sit in the dirty set for good,
      // as `deleteNodes` notes: a preview may have marked it before the drop.
      nodesToClearDirty.add(id)
    }

    if (transfers.length) {
      const placement = (node: AnyNode, nodes: typeof nextNodes, roots: readonly string[]) => {
        const parent = node.parentId ? (nodes[node.parentId] as AnyContainerNode) : undefined
        return {
          node,
          position: parent
            ? (parent.children as string[]).indexOf(node.id)
            : roots.indexOf(node.id),
        }
      }
      const final = planSceneOperationGraph(state, nextNodes, {
        creates: createOps.map(({ node }) =>
          placement(nextNodes[node.id]!, nextNodes, resolvedRootIds),
        ),
        deletes: [...allIdsToDelete]
          .filter((id) => state.nodes[id])
          .map((id) => placement(state.nodes[id]!, state.nodes, state.rootNodeIds)),
        updates: updateOps.map((op) => op.id).filter((id) => state.nodes[id] && nextNodes[id]),
        childLists: new Set(
          [
            ...parentsToMarkDirty,
            ...updateOps.filter((op) => 'children' in op.data).map((op) => op.id),
          ].filter((id) => nextNodes[id] && state.nodes[id]),
        ),
      })
      nextNodes = final.nodes as typeof nextNodes
      resolvedRootIds = final.rootNodeIds as AnyNodeId[]
      for (const id of final.changed) nodesToMarkDirty.add(id as AnyNodeId)
    }
    for (const id of removeDeletedPortLinks(nextNodes, allIdsToDelete)) nodesToMarkDirty.add(id)
    refreshDefaultGuttersForRoofIds(nextNodes, roofsToRefresh, nodesToMarkDirty, nodesToClearDirty)

    addActiveSceneCommitNodeIds([
      ...allIdsToDelete,
      ...nodesToMarkDirty,
      ...nodesToClearDirty,
      ...parentsToMarkDirty,
    ])

    return { nodes: nextNodes, rootNodeIds: resolvedRootIds, collections: nextCollections }
  })

  // A store subscriber may already have deleted a node this write touched (the
  // structure sync merging a room away): nothing is left to rebuild there.
  for (const id of nodesToMarkDirty) {
    if (get().nodes[id]) get().markDirty(id)
  }
  for (const id of nodesToClearDirty) {
    get().clearDirty(id)
  }
  for (const id of parentsToMarkDirty) {
    if (get().nodes[id]) get().markDirty(id)
  }
}

const updateNodesActionImpl = (
  set: (fn: (state: SceneState) => Partial<SceneState>) => void,
  get: () => SceneState,
  updates: { id: AnyNodeId; data: Partial<AnyNode> }[],
  options?: DerivedWriteOptions,
  deferDirty = true,
) => {
  if (get().readOnly) return
  const converted = convertDerivedPlateHoleWrites(get().nodes, { update: updates }, options)
  if (converted.create?.length || converted.delete?.length) {
    applyNodeChangesActionImpl(set, get, converted, options)
    return
  }
  updates = filterDerivedNodeWrites(get().nodes, { update: converted.update ?? [] }, options).update
  if (!updates.length) return
  if (options?.derivedWriter === DERIVED_WRITER_TOKEN)
    noteDerivedNodeWrites(changedDerivedFields(get().nodes, updates))
  const parentsToUpdate = new Set<AnyNodeId>()
  const extraNodesToUpdate = new Set<AnyNodeId>()
  const extraNodesToDelete = new Set<AnyNodeId>()
  const roofsToRefresh = new Set<AnyNodeId>()

  set((state) => {
    const nextNodes = editRecord(state.nodes)
    const addedRoots: AnyNodeId[] = []

    for (const { id, data } of updates) {
      const currentNode = nextNodes[id]
      if (!currentNode) continue
      addLeanToHostRoofId(currentNode, nextNodes, roofsToRefresh)
      const curveOffset = hasNativeTrait(currentNode, 'joins')
        ? (data as Partial<WallNode>).curveOffset
        : undefined
      const constrainedData =
        hasNativeTrait(currentNode, 'joins') && typeof curveOffset === 'number'
          ? {
              ...data,
              curveOffset: constrainWallCurveOffsetToAvoidIntersections(
                currentNode,
                curveOffset,
                queryWalls(nextNodes, currentNode.parentId),
              ),
            }
          : data
      const updatedNode = parseUpdatedNode(currentNode, constrainedData)
      addLeanToHostRoofId(updatedNode, nextNodes, roofsToRefresh)

      // Handle Reparenting Logic
      if (data.parentId !== undefined && data.parentId !== currentNode.parentId) {
        const newParentId = data.parentId as AnyNodeId | null
        if (wouldCreateHierarchyCycle(id, newParentId, nextNodes)) {
          throw new Error(
            `invalid hierarchy: placing "${id}" under "${newParentId}" would create a cycle`,
          )
        }
        // 1. Remove from old parent
        const oldParentId = currentNode.parentId as AnyNodeId | null
        if (oldParentId && nextNodes[oldParentId]) {
          const oldParent = nextNodes[oldParentId] as AnyContainerNode
          const oldChildren = Array.isArray((oldParent as { children?: unknown }).children)
            ? (oldParent as { children: AnyNodeId[] }).children
            : []
          nextNodes[oldParent.id] = {
            ...oldParent,
            children: oldChildren.filter((childId) => childId !== id),
          } as AnyNode
          parentsToUpdate.add(oldParent.id)
        }

        // 2. Add to new parent. Defensive against parents that don't yet
        // carry a `children` array — older saved scenes can predate the
        // schema field on a particular kind (shelf v1 → v2 added one),
        // and a spread of `undefined` here throws and aborts the entire
        // `set` callback. Initialising to `[]` matches what the schema's
        // default would have produced.
        if (newParentId && nextNodes[newParentId]) {
          const newParent = nextNodes[newParentId] as AnyContainerNode
          const newChildren = Array.isArray((newParent as { children?: unknown }).children)
            ? (newParent as { children: AnyNodeId[] }).children
            : []
          nextNodes[newParent.id] = {
            ...newParent,
            children: Array.from(new Set([...newChildren, id])),
          } as AnyNode
          parentsToUpdate.add(newParent.id)
        }
      }

      // Apply the update
      nextNodes[id] = updatedNode
      if (updatedNode.type === 'roof-segment' && shouldRefreshDefaultRidgeVents(data)) {
        for (const ventId of refreshDefaultRidgeVentsForSegment(
          nextNodes,
          updatedNode,
          addedRoots,
        )) {
          extraNodesToUpdate.add(ventId)
        }
      }
      const currentSegment = nextNodes[id]
      if (currentSegment?.type === 'roof-segment' && shouldRefreshDefaultGutters(data)) {
        if (currentSegment.parentId) roofsToRefresh.add(currentSegment.parentId as AnyNodeId)
      }
    }

    refreshDefaultGuttersForRoofIds(
      nextNodes,
      roofsToRefresh,
      extraNodesToUpdate,
      extraNodesToDelete,
    )

    for (const id of pruneChangedPortLinks(
      nextNodes,
      state.nodes,
      updates.map((u) => u.id),
    ))
      extraNodesToUpdate.add(id as AnyNodeId)
    addActiveSceneCommitNodeIds([
      ...updates.map(({ id }) => id),
      ...parentsToUpdate,
      ...extraNodesToUpdate,
      ...extraNodesToDelete,
    ])

    return {
      nodes: nextNodes,
      ...(addedRoots.length && { rootNodeIds: [...state.rootNodeIds, ...addedRoots] }),
    }
  })

  if (!deferDirty) {
    for (const id of [...updates.map((u) => u.id), ...parentsToUpdate, ...extraNodesToUpdate])
      get().markDirty(id)
    for (const id of extraNodesToDelete) get().clearDirty(id)
    return
  }
  // Batch dirty-marking into a single RAF to avoid redundant callbacks during rapid updates
  const environment = currentSceneEnvironment()
  const pending = pendingDirtyMarks()
  const pendingUpdates = pending.ids
  for (const u of updates) {
    // Visibility is applied by React before the deferred dirty callback. Mark
    // it now so render systems can release collective geometry in that same
    // frame, including when the host uses render-on-demand.
    if (u.data.visible !== undefined) get().markDirty(u.id)
    pendingUpdates.add(u.id)
  }
  for (const pId of parentsToUpdate) {
    pendingUpdates.add(pId)
  }
  for (const id of extraNodesToUpdate) {
    pendingUpdates.add(id)
  }
  for (const id of extraNodesToDelete) {
    get().clearDirty(id)
  }

  const flush = () => {
    pending.frame = null
    // A disposed scene's frame reaches nothing.
    if (environment.disposed) return
    pendingUpdates.forEach((id) => {
      // A node deleted since its update (a room merged away by the same drop)
      // has nothing left to rebuild; marking it would leave it in the set.
      if (get().nodes[id]) get().markDirty(id)
    })
    pendingUpdates.clear()
  }
  if (typeof requestAnimationFrame === 'function') {
    if (pending.frame !== null) cancelAnimationFrame(pending.frame)
    pending.frame = requestAnimationFrame(flush)
  } else if (pending.frame === null) {
    // Headless (a worker, a server) there is no frame: the marks land after the current task.
    pending.frame = -1
    queueMicrotask(flush)
  }
}

/** The scene record a node deletion reads and rewrites. */
export type NodeDeletionScene = Pick<SceneState, 'nodes' | 'rootNodeIds' | 'collections'>

/** What deleting `ids` does to a scene, before anything is committed. */
export type NodeDeletionPlan = NodeDeletionScene & {
  /** Every removed id: the requested ids, their subtrees, kind cascades, merged-away walls. */
  deletedIds: Set<AnyNodeId>
  parentsToMarkDirty: Set<AnyNodeId>
  nodesToMarkDirty: Set<AnyNodeId>
  /** Preview only: existing default gutters and downspouts the refresh may keep or replace. */
  unsettledIds: Set<AnyNodeId>
  /** Preview only: roof segments whose `children` the refresh rewrites. */
  regeneratedHostIds: Set<AnyNodeId>
}

/**
 * The delete store action's planner, without committing: the requested ids,
 * their `children` subtrees and kind `onDeleteCascade` companions, collinear
 * walls merged across a deleted junction, the separators that keep two rooms
 * apart when the wall between them goes, derived-construction deletion intent,
 * neighbour patches, support and unit cleanup, and the default gutter and
 * downspout refresh.
 *
 * The refresh mints gutters, downspouts and outlets with random ids, and which
 * existing defaults it keeps can depend on them. With `mintDefaults: false`
 * (a preview, such as the MCP patch dry run) the refresh does not run: the
 * existing defaults it would touch are listed in `unsettledIds`, and the plan
 * is deterministic and equals the commit for every other existing id. The
 * delete action mints.
 */
export function planNodeDeletion(
  scene: NodeDeletionScene,
  ids: AnyNodeId[],
  {
    mintDefaults = true,
    options,
    wallDeletionPlan,
    wallGraph = scene.nodes,
  }: {
    mintDefaults?: boolean
    options?: DerivedWriteOptions
    /** A caller-owned room-preserving plan; otherwise planned here unless detection is paused. */
    wallDeletionPlan?: StructurePlan
    /** Joined topology before the batch staged transfers or replacement walls. */
    wallGraph?: NodeDeletionScene['nodes']
  } = {},
): NodeDeletionPlan {
  const parentsToMarkDirty = new Set<AnyNodeId>()
  const nodesToMarkDirty = new Set<AnyNodeId>()
  const deletedIds = new Set<AnyNodeId>()
  // A replacement can have already connected a surviving neighbour to a
  // new wall. Healing across that same junction would absorb the neighbour
  // a second time and strand the newly authored incidence.
  const mergePlans = buildWallMergePlans(scene.nodes, ids).filter((plan) =>
    [plan.primaryWallId, plan.secondaryWallId].every((id) => {
      const previous = wallGraph[id]
      const next = scene.nodes[id]
      return (
        previous === next ||
        (hasNativeTrait(previous, 'joins') &&
          hasNativeTrait(next, 'joins') &&
          areSemanticValuesEqual(previous.links, next.links))
      )
    }),
  )
  const requestedDeleteIds = new Set(ids)
  // Deleting derived construction is an intent edit ("this room has no
  // ceiling"), not a refusal — the reconciler must not rebuild it.
  const deletionIntent =
    options?.derivedWriter === DERIVED_WRITER_TOKEN ? [] : derivedDeletionIntent(scene.nodes, ids)
  // A preview names the separators a room-preserving delete adds without random ids.
  let previewCount = 0
  const previewId = (kind: string) => {
    let id: string
    do id = `${kind}_preview${++previewCount}`
    while (id in scene.nodes)
    return id
  }

  const nextNodes = editRecord(scene.nodes)
  const nextCollections = editRecord(scene.collections)
  let nextRootIds = [...scene.rootNodeIds]

  // Collect all ids to delete (the requested ids + all their descendants) before
  // mutating anything, so the recursive walk reads consistent state.
  const allIds = new Set<AnyNodeId>()
  const collect = (id: AnyNodeId) => {
    if (allIds.has(id)) return
    allIds.add(id)
    const node = nextNodes[id]
    const cascadeDeletes = node
      ? nodeRegistry
          .forNode(node)
          ?.parametrics?.onDeleteCascade?.(node, nextNodes, allIds, requestedDeleteIds)
      : null
    if (cascadeDeletes) {
      for (const companionId of cascadeDeletes) collect(companionId)
    }
    if (node && 'children' in node) {
      for (const cid of node.children as AnyNodeId[]) collect(cid)
    }
  }
  for (const id of ids) collect(id)
  if (
    wallDeletionPlan ||
    (options?.derivedWriter !== DERIVED_WRITER_TOKEN && !isSpaceDetectionPaused())
  ) {
    const plan =
      wallDeletionPlan ??
      planWallDeletion(scene.nodes, {
        nodeIds: [...allIds],
        mintId: mintDefaults ? generateId : previewId,
      })
    for (const change of plan.changes) {
      if (change.op === 'delete') collect(change.id)
      else if (change.op === 'update') {
        const current = nextNodes[change.id]
        if (current) nextNodes[change.id] = parseUpdatedNode(current, change.data)
        nodesToMarkDirty.add(change.id)
      } else {
        const node = change.node
        nextNodes[node.id] = node
        nodesToMarkDirty.add(node.id)
        const parent = node.parentId ? nextNodes[node.parentId as AnyNodeId] : undefined
        if (parent && 'children' in parent && Array.isArray(parent.children)) {
          nextNodes[parent.id] = { ...parent, children: [...parent.children, node.id] } as AnyNode
          parentsToMarkDirty.add(parent.id)
        }
      }
    }
  }
  for (const plan of mergePlans) {
    allIds.add(plan.secondaryWallId)
  }
  const affectedRoofIds = new Set<AnyNodeId>()
  for (const id of allIds) {
    const node = nextNodes[id]
    addLeanToHostRoofId(node, nextNodes, affectedRoofIds)
    if (node?.type === 'roof-segment' && node.parentId) {
      affectedRoofIds.add(node.parentId as AnyNodeId)
    }
  }
  for (const id of allIds) deletedIds.add(id)

  // Let each deleted kind undo what it imposed on its neighbours (e.g. an
  // auto-inserted elbow re-extends the duct runs it trimmed back onto the
  // corner it replaced). Read against pre-deletion `nextNodes`; skip
  // patches that target a node also being deleted.
  for (const id of allIds) {
    const node = nextNodes[id]
    if (!node) continue
    const onDelete = nodeRegistry.forNode(node)?.parametrics?.onDelete
    if (!onDelete) continue
    for (const { id: targetId, data } of onDelete(node, nextNodes, allIds, requestedDeleteIds)) {
      if (allIds.has(targetId)) continue
      const target = nextNodes[targetId]
      if (!target) continue
      nextNodes[targetId] = { ...target, ...data } as AnyNode
      nodesToMarkDirty.add(targetId)
    }
  }

  for (const plan of mergePlans) {
    const primaryWall = nextNodes[plan.primaryWallId]
    if (!(primaryWall && hasNativeTrait(primaryWall, 'joins')) || allIds.has(plan.primaryWallId)) {
      continue
    }

    const { faceRegions: _regions, ...keptWall } = primaryWall
    nextNodes[plan.primaryWallId] = {
      ...keptWall,
      ...plan.mergedTop,
      ...(plan.mergedFaceRegions ? { faceRegions: plan.mergedFaceRegions } : {}),
      start: plan.mergedStart,
      end: plan.mergedEnd,
      children: plan.mergedChildren,
    }
    nodesToMarkDirty.add(plan.primaryWallId)

    for (const update of plan.zoneUpdates) {
      if (allIds.has(update.id)) continue
      const zone = nextNodes[update.id]
      if (zone) nextNodes[update.id] = { ...zone, ...update.data } as AnyNode
    }

    for (const update of plan.attachmentUpdates) {
      if (allIds.has(update.id)) continue
      const child = nextNodes[update.id]
      if (!child) continue
      nextNodes[update.id] = { ...child, ...update.data } as AnyNode
      nodesToMarkDirty.add(update.id)
    }
  }

  // Deleting a slab strips `supportSlabId` / `deckSlabId` references from
  // surviving nodes in the same undo commit (mirrors the collectionIds
  // cleanup below), so those nodes re-elect their support / re-derive
  // their rise. Deletion is the ONLY writer — a host merely reshaped away
  // keeps the field and the read path falls back, letting hosting resume
  // if the slab returns.
  const deletedSlabIds = new Set<string>()
  for (const id of allIds) {
    if (hasNativeTrait(nextNodes[id], 'polygon')) deletedSlabIds.add(id)
  }
  if (deletedSlabIds.size > 0) {
    for (const node of queryNodes(nextNodes, {})) {
      const nodeId = node.id
      if (allIds.has(nodeId)) continue
      const patch: { supportSlabId?: undefined; deckSlabId?: undefined } = {}
      const hostId = (node as { supportSlabId?: string }).supportSlabId
      if (hostId && deletedSlabIds.has(hostId)) patch.supportSlabId = undefined
      const deckId = (node as { deckSlabId?: string }).deckSlabId
      if (deckId && deletedSlabIds.has(deckId)) patch.deckSlabId = undefined
      if (Object.keys(patch).length > 0) {
        nextNodes[nodeId] = { ...node, ...patch } as AnyNode
        nodesToMarkDirty.add(nodeId)
      }
    }
  }

  // An independently placed roof survives loss of its supporting curb in
  // its current level frame. Restore the attachment with the same undo.
  if ([...allIds].some((id) => nextNodes[id]?.type === 'roof-segment')) {
    for (const roof of queryNodes(nextNodes, { type: 'roof' })) {
      if (
        !hasNativeTrait(roof, 'canopy') ||
        allIds.has(roof.id) ||
        roof.support?.kind !== 'roof' ||
        !allIds.has(roof.support.roofSegmentId)
      )
        continue
      const { supportedBy: _, ...placed } = roof
      nextNodes[roof.id] = { ...placed, support: { kind: 'level' } }
      nodesToMarkDirty.add(roof.id)
    }
  }

  for (const node of queryNodes(nextNodes, { type: ['fence', 'stair'] })) {
    if (allIds.has(node.id)) continue
    const patch = deletedSurfaceSupportPatch(node, allIds)
    if (!patch) continue
    nextNodes[node.id] = { ...node, ...patch } as AnyNode
    nodesToMarkDirty.add(node.id)
  }

  // A deleted door takes its step paint with it, in the same undo step; every
  // other doorway keeps its own.
  for (const node of queryNodes(nextNodes, { type: 'zone' })) {
    if (node.type !== 'zone' || allIds.has(node.id)) continue
    const pruned = withoutFloorStepOverrideKeys(node, allIds as ReadonlySet<string>)
    if (!pruned) continue
    nextNodes[node.id] = pruned
    nodesToMarkDirty.add(node.id)
  }

  const deletedZoneIds = new Set<string>()
  for (const id of allIds) {
    if (nextNodes[id]?.type === 'zone') deletedZoneIds.add(id)
  }
  if (deletedZoneIds.size > 0) {
    for (const node of queryNodes(nextNodes, { type: 'unit' })) {
      if (node.type !== 'unit' || allIds.has(node.id)) continue
      const members = node.members.filter((id) => !deletedZoneIds.has(id))
      if (members.length === node.members.length) continue
      nextNodes[node.id] = { ...node, members }
      nodesToMarkDirty.add(node.id)
    }
  }

  let orphanParentById: Map<AnyNodeId, AnyNodeId> | undefined
  for (const id of allIds) {
    const node = nextNodes[id]
    if (!node) continue

    // Legacy graphs can link children without a reciprocal parentId.
    let parentId = node.parentId as AnyNodeId | undefined
    if (!parentId) {
      if (!orphanParentById) {
        orphanParentById = new Map()
        for (const candidate of queryNodes(nextNodes, {})) {
          if (!('children' in candidate) || !Array.isArray(candidate.children)) continue
          for (const childId of candidate.children) {
            if (allIds.has(childId as AnyNodeId) && !orphanParentById.has(childId as AnyNodeId)) {
              orphanParentById.set(childId as AnyNodeId, candidate.id)
            }
          }
        }
      }
      parentId = orphanParentById.get(id)
    }
    if (parentId && nextNodes[parentId] && !allIds.has(parentId)) {
      const parent = nextNodes[parentId] as AnyContainerNode
      if (parent.children) {
        nextNodes[parent.id] = {
          ...parent,
          children: parent.children.filter((cid) => cid !== id),
        } as AnyNode
        parentsToMarkDirty.add(parent.id)
      }
    }

    // 2. Remove from root list
    nextRootIds = nextRootIds.filter((rid) => rid !== id)

    // 3. Remove from any collections it belongs to
    removeFromCollections(nextCollections, id)

    // 4. Delete the node itself
    delete nextNodes[id]
  }

  for (const { id, data } of deletionIntent) {
    const zone = nextNodes[id]
    if (!zone) continue
    nextNodes[id] = { ...zone, ...data } as AnyNode
    nodesToMarkDirty.add(id)
  }

  const unsettledIds = new Set<AnyNodeId>()
  const regeneratedHostIds = new Set<AnyNodeId>()
  if (mintDefaults) {
    refreshDefaultGuttersForRoofIds(nextNodes, affectedRoofIds, nodesToMarkDirty, deletedIds)
  } else {
    collectRefreshedDefaults(nextNodes, affectedRoofIds, unsettledIds, regeneratedHostIds)
  }

  const affectedLevels = new Set<string>()
  for (const id of allIds) {
    const prior = wallGraph[id]
    if (
      hasNativeTrait(prior, 'joins') &&
      prior.parentId &&
      nextNodes[prior.parentId] &&
      prior.links.length
    )
      affectedLevels.add(prior.parentId)
  }
  for (const level of affectedLevels) {
    let index = wallJoinsFor(levelWalls(wallGraph, level))
    for (const { primaryWallId: keep, secondaryWallId: absorb } of mergePlans) {
      const merged = nextNodes[keep]
      if (!hasNativeTrait(merged, 'joins') || merged.parentId !== level) continue
      const walls = index.walls
        .filter((w) => w.id !== absorb)
        .map((w) => (w.id === keep ? merged : w))
      index = applyWallJoinPatch(
        index,
        planWallJoinEdit(index, walls, { change: { kind: 'merge', keep, absorb } }).forward,
      )
    }
    const survivors = index.walls.filter((w) => nextNodes[w.id])
    const final = applyWallJoinPatch(index, planWallJoinEdit(index, survivors).forward)
    for (const [id, row] of final.links) {
      const node = nextNodes[id]
      if (!hasNativeTrait(node, 'joins') || areSemanticValuesEqual(node.links, row)) continue
      const prior = wallGraph[id]
      // A split can already have transferred the incidence to a new peer.
      // Its authored row belongs to the final graph, validated after deletion.
      if (hasNativeTrait(prior, 'joins') && !areSemanticValuesEqual(prior.links, node.links))
        continue
      nextNodes[id] = { ...node, links: [...row] }
      nodesToMarkDirty.add(node.id)
    }
  }
  for (const id of removeDeletedPortLinks(nextNodes, allIds)) nodesToMarkDirty.add(id as AnyNodeId)
  return {
    nodes: nextNodes,
    rootNodeIds: nextRootIds,
    collections: nextCollections,
    deletedIds,
    parentsToMarkDirty,
    nodesToMarkDirty,
    unsettledIds,
    regeneratedHostIds,
  }
}

/**
 * The existing nodes the default gutter refresh of `roofIds` may keep, move or
 * replace: each roof's default gutters and the downspouts on them. Which of
 * them survive depends on the gutters the refresh mints, whose ids are random.
 * `hosts` receives the roof segments whose `children` the refresh rewrites.
 */
function collectRefreshedDefaults(
  nodes: Record<AnyNodeId, AnyNode>,
  roofIds: Iterable<AnyNodeId>,
  out: Set<AnyNodeId>,
  hosts: Set<AnyNodeId>,
) {
  const gutterIds = new Set<AnyNodeId>()
  for (const roofId of new Set(roofIds)) {
    const roof = nodes[roofId]
    if (roof?.type !== 'roof') continue
    for (const segmentId of roof.children ?? []) {
      const segment = nodes[segmentId as AnyNodeId]
      if (segment?.type !== 'roof-segment') continue
      hosts.add(segment.id as AnyNodeId)
      for (const childId of segment.children ?? []) {
        if (isDefaultGutterNode(nodes[childId as AnyNodeId], segment.id)) {
          gutterIds.add(childId as AnyNodeId)
        }
      }
    }
  }
  for (const id of gutterIds) out.add(id)
  if (gutterIds.size > 0) {
    for (const node of queryNodes(nodes, { type: 'downspout' })) {
      if (
        node?.type === 'downspout' &&
        downspoutMount(node).gutterId &&
        gutterIds.has(downspoutMount(node).gutterId as AnyNodeId)
      ) {
        out.add(node.id as AnyNodeId)
      }
    }
  }
}

const deleteNodesActionImpl = (
  set: (fn: (state: SceneState) => Partial<SceneState>) => void,
  get: () => SceneState,
  ids: AnyNodeId[],
  options?: DerivedWriteOptions,
  wallDeletionPlan?: StructurePlan,
  wallGraph?: NodeDeletionScene['nodes'],
) => {
  if (get().readOnly) return
  if (options?.derivedWriter === DERIVED_WRITER_TOKEN)
    noteDerivedNodeWrites(ids.filter((id) => get().nodes[id]).map((id) => ({ id })))
  let deletedIds = new Set<AnyNodeId>()
  let parentsToMarkDirty = new Set<AnyNodeId>()
  let nodesToMarkDirty = new Set<AnyNodeId>()

  set((state) => {
    const plan = planNodeDeletion(state, ids, { options, wallDeletionPlan, wallGraph })
    deletedIds = plan.deletedIds
    parentsToMarkDirty = plan.parentsToMarkDirty
    nodesToMarkDirty = plan.nodesToMarkDirty

    addActiveSceneCommitNodeIds([...deletedIds, ...parentsToMarkDirty, ...nodesToMarkDirty])

    return { nodes: plan.nodes, rootNodeIds: plan.rootNodeIds, collections: plan.collections }
  })

  // Deleted ids must leave the dirty set: every consumer skips missing
  // nodes without clearing them, so a mark on a deleted node would sit in
  // the set (and defeat the consumers' empty-set early exit) forever.
  for (const id of deletedIds) get().clearDirty(id)

  // Only touched parents and dependent nodes need rebuilding; siblings are unchanged.
  for (const parentId of parentsToMarkDirty) get().markDirty(parentId)
  nodesToMarkDirty.forEach((id) => {
    get().markDirty(id)
  })
}

function withRegistryChecks(set: Parameters<typeof createNodesActionImpl>[0]): typeof set {
  return (change) =>
    set((state) => {
      const patch = change(state)
      if (patch.nodes)
        validateRegisteredRelations(
          state.nodes,
          patch.nodes,
          new Set(activeSceneCommitNodeIds() ?? []),
        )
      return patch
    })
}

/** Runs the same deletion hooks and update constraints for headless scene owners. */
export function planSceneNodeChanges(
  snapshot: Pick<SceneState, 'nodes' | 'rootNodeIds' | 'collections'>,
  changes: {
    update?: NodeUpdateOp[]
    delete?: AnyNodeId[]
    wallDeletionPlan?: StructurePlan
    before?: SceneState['nodes']
  },
) {
  const dirtyIds = new Set<AnyNodeId>()
  let state = {
    ...snapshot,
    readOnly: false,
    markDirty: (id: AnyNodeId) => {
      dirtyIds.add(id)
    },
    clearDirty: (id: AnyNodeId) => {
      dirtyIds.delete(id)
    },
  } as SceneState
  const set = (update: (state: SceneState) => Partial<SceneState>) => {
    state = { ...state, ...update(state) }
  }
  if (changes.update?.length)
    updateNodesActionImpl(set, () => state, changes.update, undefined, false)
  const before = changes.before ?? snapshot.nodes
  if (changes.delete?.length)
    deleteNodesActionImpl(
      set,
      () => state,
      changes.delete,
      undefined,
      changes.wallDeletionPlan,
      before,
    )
  // One step of the owner's edit: the edit rules run when the owner settles the whole of it.
  const result = settleSceneEdit(
    before,
    state.nodes,
    changedNodeKeys(before, state.nodes),
    undefined,
    undefined,
    { editRules: false },
  )
  for (const id of result.changed) if (result.nodes[id]) dirtyIds.add(id)
  return {
    nodes: state.nodes === snapshot.nodes ? state.nodes : { ...result.nodes },
    rootNodeIds: state.rootNodeIds,
    collections:
      state.collections === snapshot.collections ? state.collections : { ...state.collections },
    dirtyIds: [...dirtyIds],
    changedIds: [...result.changed] as AnyNodeId[],
  }
}

export const createNodesAction = (
  set: Parameters<typeof createNodesActionImpl>[0],
  get: Parameters<typeof createNodesActionImpl>[1],
  ops: NodeCreateOp[],
  options?: DerivedWriteOptions,
) =>
  runWithSceneCommitNodeIds(
    ops.flatMap(({ node, parentId }) => {
      const effectiveParentId = parentId ?? (node.parentId as AnyNodeId | null)
      return effectiveParentId ? [node.id, effectiveParentId] : [node.id]
    }),
    () => createNodesActionImpl(withRegistryChecks(set), get, ops, options),
  )

export const applyNodeChangesAction = (
  set: Parameters<typeof applyNodeChangesActionImpl>[0],
  get: Parameters<typeof applyNodeChangesActionImpl>[1],
  changes: Parameters<typeof applyNodeChangesActionImpl>[2],
  options?: DerivedWriteOptions,
) =>
  runWithSceneCommitNodeIds(
    [
      ...(changes.create ?? []).flatMap(({ node, parentId }) => {
        const effectiveParentId = parentId ?? (node.parentId as AnyNodeId | null)
        return effectiveParentId ? [node.id, effectiveParentId] : [node.id]
      }),
      ...(changes.update ?? []).map(({ id }) => id),
      ...(changes.delete ?? []),
    ],
    () => applyNodeChangesActionImpl(withRegistryChecks(set), get, changes, options),
  )

export const updateNodesAction = (
  set: Parameters<typeof updateNodesActionImpl>[0],
  get: Parameters<typeof updateNodesActionImpl>[1],
  updates: Parameters<typeof updateNodesActionImpl>[2],
  options?: DerivedWriteOptions,
) =>
  runWithSceneCommitNodeIds(
    updates.map(({ id }) => id),
    () => updateNodesActionImpl(withRegistryChecks(set), get, updates, options),
  )

export const deleteNodesAction = (
  set: Parameters<typeof deleteNodesActionImpl>[0],
  get: Parameters<typeof deleteNodesActionImpl>[1],
  ids: AnyNodeId[],
  options?: DerivedWriteOptions,
) =>
  runWithSceneCommitNodeIds(ids, () =>
    deleteNodesActionImpl(withRegistryChecks(set), get, ids, options),
  )

/**
 * The sanctioned conversion from derived construction to an authored surface:
 * the boundary editors' polygon edit, a 2D reshape, a manual move. Clears the
 * derived markers (and the zone link) in the same update that carries the
 * caller's own change, so the reconciler stops owning the surface from this
 * commit on.
 */
export const detachDerivedNodeAction = (
  set: Parameters<typeof updateNodesActionImpl>[0],
  get: Parameters<typeof updateNodesActionImpl>[1],
  id: AnyNodeId,
  data?: Partial<AnyNode>,
) => {
  const node = get().nodes[id]
  if (!node) return
  // An automatic ceiling draws its room's paint regions; once it is its own it
  // keeps them on itself.
  const zone = node.type === 'ceiling' && node.zoneId ? get().nodes[node.zoneId as AnyNodeId] : null
  const keptRegions =
    node.type === 'ceiling' &&
    isDerivedNode(node) &&
    zone?.type === 'zone' &&
    zone.ceiling?.regions?.length &&
    !(data && 'regions' in data)
      ? { regions: zone.ceiling.regions }
      : {}
  // Spread through a plain record: merging two `Partial<AnyNode>` unions
  // explodes into a union TypeScript cannot represent.
  const patch = {
    ...(data as Record<string, unknown>),
    ...keptRegions,
    ...(isDerivedNode(node) ? (derivedDetachPatch(node) as Record<string, unknown>) : {}),
    ...(hasNativeTrait(node, 'polygon') && isDerivedNode(node)
      ? { associatedZoneIds: node.zoneIds ?? [] }
      : {}),
  } as Partial<AnyNode>
  if (Object.keys(patch).length === 0) return
  const ownerUpdates =
    hasNativeTrait(node, 'polygon') && isDerivedNode(node)
      ? (node.zoneIds ?? []).flatMap((zoneId) => {
          const zone = get().nodes[zoneId as AnyNodeId]
          return zone?.type === 'zone'
            ? [{ id: zone.id, data: { floor: { ...zone.floor, sourceSlabId: node.id } } }]
            : []
        })
      : []
  runWithSceneCommitNodeIds([id, ...ownerUpdates.map(({ id }) => id)], () =>
    updateNodesActionImpl(withRegistryChecks(set), get, [{ id, data: patch }, ...ownerUpdates], {
      derivedWriter: DERIVED_WRITER_TOKEN,
    }),
  )
}

/**
 * What the default gutter refresh of `roofIds` would touch, without running
 * it: the existing default gutters and downspouts it may keep or replace, and
 * the roof segments whose `children` it rewrites. For previews of edits that
 * trigger the refresh (a roof segment update, a delete).
 */
export function previewDefaultGutterRefresh(
  nodes: Record<AnyNodeId, AnyNode>,
  roofIds: Iterable<AnyNodeId>,
): { unsettledIds: Set<AnyNodeId>; regeneratedHostIds: Set<AnyNodeId> } {
  const unsettledIds = new Set<AnyNodeId>()
  const regeneratedHostIds = new Set<AnyNodeId>()
  collectRefreshedDefaults(nodes, roofIds, unsettledIds, regeneratedHostIds)
  return { unsettledIds, regeneratedHostIds }
}
