import { wallSupportForNodes } from '../lib/opening-floor-datum'
import { indexedNodeRecord } from '../runtime/node-queries'
import { isElementNode } from '../schema/element-classes'
import { Binding, PlanBinding } from '../schema/intent'
import type { AnyNode } from '../schema/types'
import { getLevelElevations, getStoredLevelHeight } from '../services/storey'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { bindingEntries, type IntentFields, supportsIntent, targetKey } from './bindings'
import {
  axisAlong,
  axisDatum,
  axisOffset,
  datumFeatures,
  dependencyFeatures,
  MIN_AXIS_SINE,
} from './datums'
import { heightParameter, type IntentGet } from './derived'

export type IntentReader = {
  get: IntentGet
  ids(): Iterable<string>
  byKind(type: string): readonly AnyNode[]
  followers(key: string): Iterable<string>
  previous?: IntentGet
  evaluated?: (id: string) => void
}
export type NodePatch = { id: string; data: Partial<AnyNode>; removeFields?: string[] }
export class BindingCycleError extends Error {
  constructor() {
    super('Binding cycle')
    this.name = 'BindingCycleError'
  }
}
export function wouldCycle(get: IntentGet, follower: string, target: string): boolean {
  const pending = [target],
    seen = new Set<string>()
  while (pending.length) {
    const id = pending.pop()!
    if (id === follower) return true
    if (seen.has(id)) continue
    seen.add(id)
    for (const { binding } of bindingEntries(get(id))) pending.push(binding.target)
  }
  return false
}
export function ancestorOfKind(
  get: IntentGet,
  node: AnyNode | undefined,
  kind: string,
): string | undefined {
  const seen = new Set<string>()
  while (node && !seen.has(node.id)) {
    if (node.type === kind) return node.id
    seen.add(node.id)
    node = node.parentId ? get(node.parentId) : undefined
  }
  return undefined
}

export function validateBindings(reader: IntentReader, node: AnyNode, resolved = false): void {
  if (!supportsIntent(node)) return
  const fields = node as typeof node & IntentFields
  const base = isElementNode(node) ? node.base : undefined
  const top = isElementNode(node) || node.type === 'wall' ? node.top : undefined
  if (base !== undefined) Binding.parse(base)
  if (base && isElementNode(node) && base.target !== node.containedIn)
    throw new Error('Base binding must target containedIn')
  if (top !== undefined) Binding.parse(top)
  if (fields.planBinding !== undefined) PlanBinding.parse(fields.planBinding)
  for (const { binding, feature, path } of bindingEntries(node)) {
    if (wouldCycle(reader.get, node.id, binding.target)) throw new BindingCycleError()
    const target = reader.get(binding.target)
    if (!target || !datumFeatures(target).includes(feature))
      throw new Error(`Invalid binding target: ${node.id}.${path}`)
    if (
      ancestorOfKind(reader.get, node, 'building') !==
      ancestorOfKind(reader.get, target, 'building')
    )
      throw new Error('Binding target belongs to another building')
    if (path.startsWith('planBinding') !== (feature === 'axis'))
      throw new Error('Incompatible datum feature')
    if (resolved && !Number.isFinite(binding.value)) throw new Error('Unresolved binding')
  }
}

/** Materialize an authored freeze before losing the last usable target. */
export function freezeBindings(
  node: AnyNode,
  lost: ReadonlySet<string>,
  get: IntentGet,
): NodePatch | undefined {
  if (!lost.size) return undefined
  const fields = node as AnyNode & IntentFields
  const data: Record<string, unknown> = {},
    removeFields: string[] = []
  for (const field of ['base', 'top'] as const)
    if (
      (isElementNode(node) || (node.type === 'wall' && field === 'top')) &&
      fields[field] &&
      lost.has(fields[field].target)
    ) {
      removeFields.push(field)
      if (field === 'base' && 'position' in node) data.position = node.position
      if (field === 'top') {
        if (isElementNode(node)) data.params = node.params
        if (node.type === 'wall') data.height = node.height
      }
    }
  if ('showOnLevels' in node && node.showOnLevels?.some((id) => lost.has(id)))
    data.showOnLevels = node.showOnLevels.filter((id) => !lost.has(id))
  const plan = 'planBinding' in node ? node.planBinding : undefined
  if (
    plan &&
    (lost.has(plan.primary.target) || (plan.secondary && lost.has(plan.secondary.target)))
  ) {
    const remaining = [plan.primary, plan.secondary].find(
      (binding) => binding && !lost.has(binding.target),
    )
    if (remaining && 'position' in node) {
      const axis = axisDatum(get(remaining.target))
      data.planBinding = {
        primary: { ...remaining, offset: axisOffset(axis, node.position) },
        along: axisAlong(axis, node.position),
      }
    } else removeFields.push('planBinding')
    if ('position' in node) data.position = node.position
  }
  return removeFields.length || Object.keys(data).length
    ? { id: node.id, data: data as Partial<AnyNode>, removeFields }
    : undefined
}

/** No scene scan on edits: callers maintain the target-feature index. */
export function resolveIntent(reader: IntentReader, changedIds: Iterable<string>): NodePatch[] {
  const steps = resolveIntentSteps(reader, changedIds)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

export function* resolveIntentSteps(
  reader: IntentReader,
  changedIds: Iterable<string>,
): Generator<void, NodePatch[]> {
  const affected = new Set(changedIds),
    pending = [...affected]
  const enqueue = (id: string) => {
    if (!affected.has(id)) {
      affected.add(id)
      pending.push(id)
    }
  }
  const dependents = (id: string) => {
    for (const feature of dependencyFeatures)
      for (const follower of reader.followers(targetKey(id, feature))) enqueue(follower)
  }
  let levels: readonly AnyNode[] | undefined
  const expandedBuildings = new Set<string | undefined>()
  for (let i = 0; i < pending.length; i++) {
    const id = pending[i]!,
      node = reader.get(id) ?? reader.previous?.(id)
    dependents(id)
    if (
      node?.type === 'level' ||
      node?.type === 'building' ||
      node?.type === 'slab' ||
      node?.type === 'site'
    ) {
      levels ??= reader.byKind('level')
      const buildings = new Set([
        ancestorOfKind(reader.get, reader.get(id), 'building'),
        ancestorOfKind(reader.previous ?? reader.get, reader.previous?.(id) ?? node, 'building'),
      ])
      for (const building of buildings) {
        if (expandedBuildings.has(building)) continue
        expandedBuildings.add(building)
        for (const level of levels)
          if (node?.type === 'site' || ancestorOfKind(reader.get, level, 'building') === building)
            dependents(level.id)
      }
    }
  }
  const patches: NodePatch[] = [],
    resolved = new Map<string, AnyNode>(),
    active = new Set<string>(),
    done = new Set<string>()
  const get: IntentGet = (id) => resolved.get(id) ?? reader.get(id)
  const supportNodes = indexedNodeRecord(
    get,
    (kind) => reader.byKind(kind),
    () => reader.ids(),
  )
  let elevations: ReturnType<typeof getLevelElevations> | undefined
  const elevation = (node: AnyNode): number => {
    if (!elevations) {
      elevations = getLevelElevations(supportNodes)
    }
    return elevations.get(ancestorOfKind(get, node, 'level') ?? '')?.baseY ?? 0
  }
  const visit = (id: string) => {
    if (active.has(id)) throw new BindingCycleError()
    if (done.has(id)) return
    const original = reader.get(id)
    done.add(id)
    if (!original) return
    reader.evaluated?.(id)
    const entries = bindingEntries(original)
    if (!entries.length) return
    active.add(id)
    for (const { binding } of entries) if (affected.has(binding.target)) visit(binding.target)
    validateBindings({ ...reader, get }, original)
    if (!supportsIntent(original)) throw new Error('This node does not support intent bindings')
    const data: Record<string, unknown> = {},
      removeFields: string[] = []
    let position: [number, number, number] =
      'position' in original ? [...original.position] : [0, 0, 0]
    const vertical = (binding: Binding, defaultFeature: string) => {
      const target = get(binding.target)!
      return (
        elevation(target) +
        ((binding.feature ?? defaultFeature) === 'top' && target.type === 'level'
          ? getStoredLevelHeight(target)
          : 0) +
        binding.offset -
        elevation(original)
      )
    }
    if (isElementNode(original) && original.base) {
      const value = vertical(original.base, 'elevation')
      data.base = { ...original.base, value }
      position[1] = value
    }
    if (isElementNode(original) && original.top) {
      const value = vertical(original.top, 'top'),
        key = heightParameter(original, get)
      if (!key) throw new Error('Top binding requires a numeric axis: y parameter')
      if (value < position[1]) throw new Error('Top binding is below the base')
      data.top = { ...original.top, value }
      data.params = { ...original.params, [key]: value - position[1] }
    }
    if (original.type === 'wall' && original.top) {
      const value = vertical(original.top, 'top')
      const base = wallSupportForNodes(original, supportNodes).elevation
      if (value < base) throw new Error('Top binding is below the base')
      data.top = { ...original.top, value }
      data.height = value - base
    }
    if ('planBinding' in original && original.planBinding) {
      let plan: PlanBinding = original.planBinding
      const a = axisDatum(get(plan.primary.target))
      if (plan.secondary) {
        const b = axisDatum(get(plan.secondary.target))
        const det = a.n[0] * b.n[1] - a.n[1] * b.n[0]
        if (Math.abs(det) < MIN_AXIS_SINE) {
          const before = reader.previous?.(id) as (AnyNode & IntentFields) | undefined
          if (!before || !areSemanticValuesEqual(before.planBinding, original.planBinding))
            throw new Error('Binding axes must be at least one degree apart')
          plan = {
            primary: { ...plan.primary, offset: axisOffset(a, position) },
            along: axisAlong(a, position),
          }
        } else {
          const ca = plan.primary.offset + a.p[0] * a.n[0] + a.p[1] * a.n[1]
          const cb = plan.secondary.offset + b.p[0] * b.n[0] + b.p[1] * b.n[1]
          position[0] = (ca * b.n[1] - a.n[1] * cb) / det
          position[2] = (a.n[0] * cb - ca * b.n[0]) / det
        }
      }
      if (!plan.secondary) {
        if (plan.along === undefined) throw new Error('Single axis binding requires along')
        position[0] = a.p[0] + plan.along * a.d[0] + plan.primary.offset * a.n[0]
        position[2] = a.p[1] + plan.along * a.d[1] + plan.primary.offset * a.n[1]
      } else if (plan.along !== undefined) throw new Error('Two axis binding cannot have along')
      data.planBinding = {
        ...plan,
        primary: { ...plan.primary, value: plan.primary.offset },
        ...(plan.secondary
          ? { secondary: { ...plan.secondary, value: plan.secondary.offset } }
          : {}),
      }
    }
    if ('position' in original) data.position = position
    for (const key of Object.keys(data))
      if (areSemanticValuesEqual(data[key], (original as unknown as Record<string, unknown>)[key]))
        delete data[key]
    if (Object.keys(data).length || removeFields.length) {
      patches.push({
        id,
        data: data as Partial<AnyNode>,
        ...(removeFields.length ? { removeFields } : {}),
      })
      resolved.set(id, { ...original, ...data } as AnyNode)
    }
    active.delete(id)
  }
  for (const id of affected) {
    visit(id)
    yield
  }
  return patches
}
