import { wallSupportForNodes } from '../lib/opening-floor-datum'
import { itemFrame } from '../procedural-items/node-frames'
import { isKindKnown } from '../registry/registry'
import { surfaceHostOf } from '../registry/surface-host'
import { indexedNodeRecord } from '../runtime/node-queries'
import { ELEMENT_ACTIVATIONS, elementBaseKind, isNativeWall } from '../schema/element-base-kinds'
import { isElementNode, isGeneralElement } from '../schema/element-classes'
import { Binding, PlanBinding, SurfaceBinding } from '../schema/intent'
import type { AnyNode } from '../schema/types'
import { getLevelElevations, getStoredLevelHeight, isLevelNode } from '../services/storey'
import { circulationExtent, circulationFlights, ownsVerticalExtent } from '../systems/circulation'
import { asFollower } from '../systems/wall/wall-top'
import { areSemanticValuesEqual } from '../utils/semantic-equal'
import { ancestorOfKind } from './ancestry'
import {
  bindingEntries,
  boundTop,
  hasElementDatums,
  type IntentFields,
  supportsIntent,
  targetKey,
} from './bindings'
import {
  axisAlong,
  axisDatum,
  axisOffset,
  datumFeatures,
  dependencyFeatures,
  MIN_AXIS_SINE,
} from './datums'
import { derivedParts, heightParameter, type IntentGet } from './derived'
import { underRoof, wallUnderRoof } from './roof-top'
import { surfaceFeatures } from './surface-charts'
import { resolveNodeSurfacePose } from './surface-placement'
import { topFollowOf } from './top-follow'

export type IntentReader = {
  get: IntentGet
  ids(): Iterable<string>
  byKind(type: string): readonly AnyNode[]
  followers(key: string): Iterable<string>
  priorNodes?: Readonly<Record<string, AnyNode>>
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
    const node = get(id)
    if (node?.parentId) pending.push(node.parentId)
    for (const { binding } of bindingEntries(node)) pending.push(binding.target)
  }
  return false
}
export function hasBuildingBase(node: AnyNode, get: IntentGet) {
  return (
    isElementNode(node) &&
    elementBaseKind(node.type, ELEMENT_ACTIVATIONS)?.traits.includes('verticalTravel') &&
    get(node.containedIn ?? '')?.type === 'building'
  )
}

export function validateBindings(reader: IntentReader, node: AnyNode, resolved = false): void {
  if (!supportsIntent(node)) return
  const fields = node as typeof node & IntentFields
  const base = hasElementDatums(node) ? node.base : undefined
  const top = boundTop(node)
  if (base !== undefined) Binding.parse(base)
  if (
    base &&
    isElementNode(node) &&
    !hasBuildingBase(node, reader.get) &&
    !ownsVerticalExtent(node) &&
    base.target !== node.containedIn
  )
    throw new Error('Base binding must target containedIn')
  if (top !== undefined) Binding.parse(top)
  if (fields.planBinding !== undefined) PlanBinding.parse(fields.planBinding)
  if (fields.surfaceBinding !== undefined) {
    SurfaceBinding.parse(fields.surfaceBinding)
    if (base || top || fields.planBinding)
      throw new Error('Surface binding cannot share pose ownership')
  }
  for (const { binding, feature, path } of bindingEntries(node)) {
    if (wouldCycle(reader.get, node.id, binding.target)) throw new BindingCycleError()
    const target = reader.get(binding.target)
    if (path === 'surfaceBinding' && target && !isKindKnown(target)) {
      const before = reader.previous?.(node.id) as (AnyNode & IntentFields) | undefined
      if (!reader.previous || areSemanticValuesEqual(before?.surfaceBinding, binding)) continue
    }
    if (
      !target ||
      !(
        path === 'surfaceBinding' ? surfaceFeatures(target, reader.get) : datumFeatures(target)
      ).includes(feature)
    )
      throw new Error(`Invalid binding target: ${node.id}.${path}`)
    if (
      ancestorOfKind(reader.get, node, 'building') !==
      ancestorOfKind(reader.get, target, 'building')
    )
      throw new Error('Binding target belongs to another building')
    if (path === 'surfaceBinding') continue
    if (feature === 'surface' && !ownsVerticalExtent(node))
      throw new Error('Incompatible surface datum')
    if (path.startsWith('planBinding') !== (feature === 'axis'))
      throw new Error('Incompatible datum feature')
    const declared = topFollowOf(node)
    if (path === 'top' && declared && !declared.datum(node, target, feature))
      throw new Error('Invalid binding target')
    if (feature === 'underside') {
      if (path !== 'top' || !declared) throw new Error('Incompatible datum feature')
      continue
    }
    if (path === 'top' && declared && !derivedParts(node, reader.get).top) continue
    if (resolved && !Number.isFinite(binding.value)) throw new Error('Unresolved binding')
  }
}

/** Materialize an authored freeze before losing the last usable target. */
export function freezeBindings(
  node: AnyNode,
  lost: ReadonlySet<string>,
  get: IntentGet,
  previous?: Readonly<Record<string, AnyNode>>,
  source = node,
): NodePatch | undefined {
  if (!lost.size) return undefined
  const fields = node as AnyNode & IntentFields
  const data: Record<string, unknown> = {},
    removeFields: string[] = []
  for (const field of ['base', 'top'] as const)
    if (
      (field === 'top' ? boundTop(node) : isElementNode(node)) &&
      fields[field] &&
      lost.has(fields[field].target)
    ) {
      removeFields.push(field)
      if (field === 'base' && 'position' in node) data.position = node.position
      if (field === 'base' && isNativeWall(node) && node.base?.value != null) {
        const parent = node.parentId ? get(node.parentId) : undefined
        const ids = parent && 'children' in parent ? (parent.children ?? []) : []
        const nodes = indexedNodeRecord(
          get,
          (kind) =>
            ids.flatMap((id) => {
              const sibling = get(id)
              return sibling?.type === kind ? [sibling] : []
            }),
          () => ids,
        )
        const unbound = { ...node, base: undefined, supportOffset: undefined }
        data.supportOffset = node.base.value - wallSupportForNodes(unbound, nodes).elevation
      }
      if (field === 'top') {
        if (isGeneralElement(node)) data.params = node.params
        const released = topFollowOf(node)?.release(source, previous ?? {})
        if (released) {
          const { top, ...rest } = released as IntentFields
          Object.assign(data, rest)
          if (top) {
            data.top = top
            removeFields.pop()
          }
        }
      }
    }
  if (fields.surfaceBinding && lost.has(fields.surfaceBinding.target)) {
    removeFields.push('surfaceBinding', 'surfaceRotation')
    if ('position' in node) data.position = node.position
    if ('rotation' in node) data.rotation = node.rotation
    // Shelf storage is floor-relative when unbound. Preserve its resolved pose
    // while returning to that representation after a surface disappears.
    if (node.type === 'shelf') {
      const unbound = { ...node, surfaceBinding: undefined }
      const nodes = indexedNodeRecord(
        get,
        () => [],
        () => [],
      )
      const local = itemFrame(unbound, {
        nodes,
        parent: node.parentId ? (get(node.parentId) ?? null) : null,
        builtinOnly: true,
      })
      data.position = node.position.map((value, axis) => 2 * value - local.position[axis]!)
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

export type IntentFollowerPreview = {
  followers: Set<string>
  rigid: Map<string, [number, number, number]>
}

/** A declared composite surface can depend on its child geometry. */
function followersOfHosts(
  reader: IntentReader,
  node: AnyNode | undefined,
  enqueue: (id: string) => void,
  isPartOf = (_host: AnyNode | undefined) => true,
) {
  let parentId = node?.parentId
  const ancestors = new Set<string>()
  while (parentId && !ancestors.has(parentId)) {
    ancestors.add(parentId)
    const host = reader.get(parentId)
    if (isPartOf(host))
      for (const follower of reader.followers(targetKey(parentId, '*'))) enqueue(follower)
    parentId = host?.parentId
  }
}

function collectAffectedIds(reader: IntentReader, changedIds: Iterable<string>): Set<string> {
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
    followersOfHosts(reader, node, enqueue)
    for (const follower of reader.followers(targetKey(id, 'ancestor'))) enqueue(follower)
    if (node && surfaceHostOf(node)?.supportScope) {
      levels ??= reader.byKind('level')
      const buildings = new Set([
        ancestorOfKind(reader.get, reader.get(id), 'building'),
        ancestorOfKind(reader.previous ?? reader.get, reader.previous?.(id) ?? node, 'building'),
      ])
      for (const building of buildings) {
        if (expandedBuildings.has(building)) continue
        expandedBuildings.add(building)
        for (const level of levels)
          if (
            surfaceHostOf(node)?.supportScope === 'site' ||
            ancestorOfKind(reader.get, level, 'building') === building
          )
            dependents(level.id)
      }
    }
  }
  return affected
}

/**
 * Pure non-writing follower lookup from the reverse index for transient drag feedback.
 * Excludes the seed `changedIds` themselves so callers receive only affected followers.
 */
export function listIntentFollowers(
  reader: IntentReader,
  changedIds: Iterable<string>,
): Set<string> {
  const seeds = new Set(changedIds)
  if (!seeds.size) return new Set()
  const affected = collectAffectedIds(reader, seeds)
  for (const id of seeds) affected.delete(id)
  return affected
}

/** What sets how high a storey or a floor lies. */
const PLANE_FIELDS = ['height', 'baseElevation', 'level', 'elevation', 'thickness'] as const

const movesPlane = (node: AnyNode, patch: Readonly<Record<string, unknown>>) =>
  PLANE_FIELDS.some(
    (key) =>
      key in patch && !areSemanticValuesEqual((node as Record<string, unknown>)[key], patch[key]),
  )

/**
 * Lists followers from the reverse index without writing to the document and computes
 * pure translation deltas for rigid followers (e.g. columns or elements bound to a
 * dragged grid axis). Deformable followers (e.g. walls or elements whose top stretches)
 * are included in `followers` for tinting only and omitted from `rigid`.
 */
function collectPreviewFollowers(
  reader: IntentReader,
  changedIds: Iterable<string>,
  overrides: ReadonlyMap<string, Record<string, unknown>>,
): Set<string> {
  const seeds = new Set(changedIds)
  if (!seeds.size) return new Set()
  const affected = new Set<string>(seeds)
  const pending = [...seeds]
  const enqueue = (id: string) => {
    if (!affected.has(id)) {
      affected.add(id)
      pending.push(id)
    }
  }
  const dependentsFor = (id: string, features: readonly string[]) => {
    for (const feature of features)
      for (const follower of reader.followers(targetKey(id, feature))) enqueue(follower)
  }
  let levels: readonly AnyNode[] | undefined
  for (let i = 0; i < pending.length; i++) {
    const id = pending[i]!
    const node = reader.get(id) ?? reader.previous?.(id)
    const patch = overrides.get(id)
    const carries = !!node && !!surfaceHostOf(node)?.supportScope
    // What stands on a storey or a floor follows its height: not its outline, nor what cuts it.
    if (carries && patch && !movesPlane(node, patch)) continue
    // A level height-only drag moves this level's `top` and levels strictly above it,
    // without moving this level's own floor (`elevation`/`frame`).
    const isLevelHeightOnly =
      isLevelNode(node) &&
      patch !== undefined &&
      Object.keys(patch).every((key) => key === 'height')
    if (isLevelHeightOnly) {
      dependentsFor(id, ['top'])
      levels ??= reader.byKind('level')
      const building = ancestorOfKind(reader.get, node, 'building')
      for (const level of levels) {
        if (
          isLevelNode(level) &&
          level.id !== id &&
          level.level > node.level &&
          ancestorOfKind(reader.get, level, 'building') === building
        ) {
          dependentsFor(level.id, dependencyFeatures)
        }
      }
      continue
    }
    dependentsFor(id, dependencyFeatures)
    // A storey carries what is on it, and a roof its skylights: neither is made of them.
    const sitsOn =
      !!node &&
      (elementBaseKind(node.type)?.frame === 'feature' ||
        ('surfaceBinding' in node && !!node.surfaceBinding))
    if (!sitsOn)
      followersOfHosts(
        reader,
        node,
        enqueue,
        (host) => !(host && surfaceHostOf(host)?.supportScope),
      )
    if (carries) {
      levels ??= reader.byKind('level')
      const building = ancestorOfKind(reader.get, node, 'building')
      for (const level of levels) {
        if (
          surfaceHostOf(node)?.supportScope === 'site' ||
          ancestorOfKind(reader.get, level, 'building') === building
        ) {
          dependentsFor(level.id, dependencyFeatures)
        }
      }
    }
  }
  for (const id of seeds) affected.delete(id)
  return affected
}

/** Resolve deforming members over a sparse proposed view. Never publish follower
 * patches back into the input channel, where they could outlive their source. */
export function previewIntentOverrides(
  reader: IntentReader,
  overrides: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  liveBaseElevation?: Parameters<typeof circulationExtent>[2],
) {
  const overrideEntries = Object.entries(overrides)
  const patches = new Map(overrideEntries)
  const related: Record<string, Record<string, unknown>> = {}
  const get = (id: string) => {
    const node = reader.get(id)
    return node && patches.has(id) ? ({ ...node, ...patches.get(id) } as AnyNode) : node
  }
  const nodes = indexedNodeRecord(get, reader.byKind, reader.ids, true)
  // A storey or a floor that goes up or down passes another part of what climbs through it, as
  // tall as that still is.
  const planesMove = overrideEntries.some(([id, patch]) => {
    const before = reader.get(id)
    return !!before && !!surfaceHostOf(before)?.supportScope && movesPlane(before, patch)
  })
  // One that moves itself stands on another floor, or under other parts of a roof, where it is taken.
  const carried = overrideEntries.flatMap(([id, patch]) =>
    ('position' in patch || 'start' in patch || 'end' in patch) &&
    !('base' in patch || 'top' in patch)
      ? [id]
      : [],
  )
  let elevations: ReturnType<typeof getLevelElevations> | undefined
  for (const id of [...collectPreviewFollowers(reader, patches.keys(), patches), ...carried]) {
    const node = get(id)
    if (underRoof(node)) {
      elevations ??= getLevelElevations(nodes)
      related[id] = { ...wallUnderRoof(node, nodes, elevations) }
      continue
    }
    if (!ownsVerticalExtent(node)) continue
    const extent = circulationExtent(node, nodes, liveBaseElevation)
    // One whose height comes out as it stands follows nothing: shown again, it would have every
    // floor it passes cut again on each pointer move.
    const same = (value: number | undefined, next: number) =>
      value !== undefined && Math.abs(value - next) < 1e-9
    if (
      planesMove ||
      (node.base && !same(node.base.value, extent.base)) ||
      (node.top && !same(node.top.value, extent.top))
    )
      related[id] = {
        ...(node.base && { base: { ...node.base, value: extent.base } }),
        ...(node.top && { top: { ...node.top, value: extent.top } }),
      }
    for (const part of circulationFlights(node, nodes, liveBaseElevation)) {
      const flight = get(part.id) as Record<string, unknown> | undefined
      const moved = Object.entries(part.data).some(
        ([key, value]) => !areSemanticValuesEqual(flight?.[key], value),
      )
      if (moved && !patches.has(part.id)) related[part.id] = part.data
    }
  }
  return related
}

export function previewIntentFollowers(
  reader: IntentReader,
  changedIds: Iterable<string>,
  overrides: ReadonlyMap<string, Record<string, unknown>>,
): IntentFollowerPreview {
  const followers = collectPreviewFollowers(reader, changedIds, overrides)
  const rigid = new Map<string, [number, number, number]>()
  if (!followers.size || !overrides.size) return { followers, rigid }

  const previewGet: IntentGet = (id) => {
    const base = reader.get(id)
    const patch = overrides.get(id)
    if (!(base && patch)) return base
    return { ...base, ...patch } as AnyNode
  }

  let previewElevations: ReturnType<typeof getLevelElevations> | undefined
  let baseElevations: ReturnType<typeof getLevelElevations> | undefined
  const elevationOf = (node: AnyNode, get: IntentGet, cache: 'base' | 'preview'): number => {
    let map = cache === 'base' ? baseElevations : previewElevations
    if (!map) {
      const record = indexedNodeRecord(
        get,
        (kind) => reader.byKind(kind).map((entry) => get(entry.id) ?? entry),
        () => reader.ids(),
      )
      map = getLevelElevations(record)
      if (cache === 'base') baseElevations = map
      else previewElevations = map
    }
    return map.get(ancestorOfKind(get, node, 'level') ?? '')?.baseY ?? 0
  }
  const verticalTarget = (
    follower: AnyNode,
    binding: Binding,
    defaultFeature: string,
    get: IntentGet,
    cache: 'base' | 'preview',
  ): number | null => {
    const target = get(binding.target)
    if (!target) return null
    return (
      elevationOf(target, get, cache) +
      ((binding.feature ?? defaultFeature) === 'top' && target.type === 'level'
        ? getStoredLevelHeight(target)
        : 0) +
      binding.offset -
      elevationOf(follower, get, cache)
    )
  }

  const shown = indexedNodeRecord(previewGet, reader.byKind, reader.ids, true)
  for (const id of followers) {
    const original = reader.get(id)
    if (!original || !supportsIntent(original) || !('position' in original)) continue
    // What hangs on a wall whose far end moves stays as it is.
    const binding = 'surfaceBinding' in original ? original.surfaceBinding : undefined
    const host = binding && previewGet(binding.target)
    if (binding && host && surfaceFeatures(host, previewGet).includes(binding.feature)) {
      const { parentId } = original
      const turned = 'surfaceRotation' in original ? original.surfaceRotation : 0
      const pose = resolveNodeSurfacePose(original, binding, parentId, shown, turned)
      const was = [original.position, 'rotation' in original ? original.rotation : []].flat()
      const now = [pose.position, pose.rotation].flat()
      if (now.every((value, axis) => Math.abs(value - was[axis]!) < 1e-6)) {
        followers.delete(id)
        continue
      }
    }

    if (ownsVerticalExtent(original)) continue
    let nextX = original.position[0]
    let nextY = original.position[1]
    let nextZ = original.position[2]

    // If vertical height changes, the follower deforms (tint only, rebuild on commit).
    const baseBinding = hasElementDatums(original) ? original.base : undefined
    const topBinding = hasElementDatums(original) ? original.top : undefined
    if (baseBinding) {
      const nextBase = verticalTarget(original, baseBinding, 'elevation', previewGet, 'preview')
      if (nextBase !== null && Number.isFinite(nextBase)) nextY = nextBase
    }
    if (topBinding) {
      const beforeTop = verticalTarget(original, topBinding, 'top', reader.get, 'base')
      const afterTop = verticalTarget(original, topBinding, 'top', previewGet, 'preview')
      const beforeHeight = beforeTop !== null ? beforeTop - original.position[1] : null
      const afterHeight = afterTop !== null ? afterTop - nextY : null
      if (
        beforeHeight !== null &&
        afterHeight !== null &&
        Math.abs(afterHeight - beforeHeight) > 1e-6
      ) {
        continue
      }
    }

    const plan = 'planBinding' in original ? original.planBinding : undefined
    if (plan) {
      try {
        const a = axisDatum(previewGet(plan.primary.target))
        if (plan.secondary) {
          const b = axisDatum(previewGet(plan.secondary.target))
          const det = a.n[0] * b.n[1] - a.n[1] * b.n[0]
          if (Math.abs(det) >= MIN_AXIS_SINE) {
            const ca = plan.primary.offset + a.p[0] * a.n[0] + a.p[1] * a.n[1]
            const cb = plan.secondary.offset + b.p[0] * b.n[0] + b.p[1] * b.n[1]
            nextX = (ca * b.n[1] - a.n[1] * cb) / det
            nextZ = (a.n[0] * cb - ca * b.n[0]) / det
          }
        } else if (plan.along !== undefined) {
          nextX = a.p[0] + plan.along * a.d[0] + plan.primary.offset * a.n[0]
          nextZ = a.p[1] + plan.along * a.d[1] + plan.primary.offset * a.n[1]
        }
      } catch {
        continue
      }
    }

    const dx = nextX - original.position[0]
    const dy = nextY - original.position[1]
    const dz = nextZ - original.position[2]
    if (
      Number.isFinite(dx) &&
      Number.isFinite(dy) &&
      Number.isFinite(dz) &&
      Math.abs(dx) + Math.abs(dy) + Math.abs(dz) > 1e-9
    ) {
      rigid.set(id, [dx, dy, dz])
    }
  }

  return { followers, rigid }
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
  const affected = collectAffectedIds(reader, changedIds)
  const patches: NodePatch[] = [],
    resolved = new Map<string, AnyNode>(),
    active = new Set<string>(),
    done = new Set<string>()
  const get: IntentGet = (id) => resolved.get(id) ?? reader.get(id)
  const supportNodes = indexedNodeRecord(
    get,
    (kind) => reader.byKind(kind),
    () => reader.ids(),
    true,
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
    const entries = bindingEntries(original)
    if (affected.has(id) || entries.length) reader.evaluated?.(id)
    active.add(id)
    if (original.parentId) visit(original.parentId)
    for (const { binding } of entries) visit(binding.target)
    if (!entries.length && !ownsVerticalExtent(original)) {
      active.delete(id)
      return
    }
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
    if (ownsVerticalExtent(original)) {
      const extent = circulationExtent(original, supportNodes)
      if (original.base) data.base = { ...original.base, value: extent.base }
      if (original.top) data.top = { ...original.top, value: extent.top }
      if (reader.previous) patches.push(...circulationFlights(original, supportNodes))
    } else if (hasElementDatums(original) && original.base) {
      const value = vertical(original.base, 'elevation')
      data.base = { ...original.base, value }
      position[1] = value
    }
    if (isGeneralElement(original) && original.top) {
      const value = vertical(original.top, 'top'),
        key = heightParameter(original, get)
      if (!key) throw new Error('Top binding requires a numeric axis: y parameter')
      if (value < position[1]) throw new Error('Top binding is below the base')
      data.top = { ...original.top, value }
      data.params = { ...original.params, [key]: value - position[1] }
    }
    const link = boundTop(original)
    const follow = topFollowOf(original)
    if (link && follow) {
      const { value: cached, ...choice } = link
      const base =
        isNativeWall(original) && !original.base
          ? wallSupportForNodes(asFollower(original), supportNodes).elevation
          : position[1]
      if (link.feature === 'underside') {
        elevation(original)
        // A shaped top materializes the profile. A volume reads its faces in place.
        const shown = underRoof(original)
          ? wallUnderRoof(original, supportNodes, elevations, base)
          : follow.roofHeight(original, get(link.target)!, supportNodes) === null
            ? null
            : {}
        if (underRoof(original) && original.endHeightOffset !== undefined)
          removeFields.push('endHeightOffset')
        if (shown) Object.assign(data, { top: choice }, shown)
        else {
          const previous = reader.priorNodes?.[id]
          const source =
            underRoof(original) && original.topProfile
              ? original
              : previous && boundTop(previous)?.target === link.target
                ? previous
                : undefined
          if (!source) throw new Error('No roof to attach to')
          const released = freezeBindings(
            original,
            new Set([link.target]),
            get,
            reader.priorNodes,
            source,
          )
          Object.assign(data, released?.data)
          removeFields.push(...(released?.removeFields ?? []))
        }
      } else if (isNativeWall(original)) {
        const value = vertical(link, 'top')
        if (value < base) throw new Error('Top binding is below the base')
        data.top = { ...choice, value }
        data.height = value - base
        if (original.topProfile !== undefined) removeFields.push('topProfile')
      } else if (cached !== undefined) data.top = choice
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
    if (
      'surfaceBinding' in original &&
      original.surfaceBinding &&
      isKindKnown(get(original.surfaceBinding.target)!)
    ) {
      const pose = resolveNodeSurfacePose(
        original,
        original.surfaceBinding,
        original.parentId,
        supportNodes,
        original.surfaceRotation ?? 0,
      )
      position = pose.position
      data.rotation = pose.rotation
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
