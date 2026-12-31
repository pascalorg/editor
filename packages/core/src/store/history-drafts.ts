import { restoreAuthoredDraft } from '../intent/history'
import { editRecord } from '../runtime/record-edits'
import { isElementNode } from '../schema/element-classes'
import type { SceneMaterial, SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { currentSceneEnvironment } from './scene-environment'

/**
 * Nodes an interaction is carrying (a placement or move draft). History never sees the carry:
 * a created draft is left out of every history snapshot, like a fresh-placement subtree, and
 * each field of an adopted node that the carry itself wrote (`runSceneHistoryDraftWrite`) is
 * recorded as it was before that write, for as long as it still holds the carry's value.
 * Other fields, and anything others write meanwhile (including over a carry-written field,
 * which ends the carry's hold on it), record as ordinary steps; undoing one of those steps
 * mid-carry puts back only the carry's own fields.
 */
type SceneHistoryDraft = {
  /** The adopted node before the carry, or null for a draft the carry created. */
  original: AnyNode | null
  parentIndex: number
  attachment: unknown
  /** Fields of the adopted node the carry holds: the value before its writes, and its value. */
  owned: Map<string, OwnedField>
  /** Hosts' `attachments[id]` entries the carry wrote (a surface move on a shelf): before, and its value. */
  hostEntries: Map<AnyNodeId, { baseline: unknown; carried: unknown }>
  /** Holders of this draft: the 3D mover and the 2D move overlay can carry one node together. */
  refs: number
  ended: boolean
  /** A gesture's committing write is running: history sees the draft as it is. */
  suspended: boolean
}

/** Structural equality for node field values (plain data: arrays, objects, primitives). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((key) =>
    sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  )
}

type OwnedField = {
  baseline: { present: boolean; value: unknown }
  carried: unknown
  heldKeys?: string[]
}

const HISTORY_DRAFTS = Symbol('scene-history-drafts')

/** The carried drafts of the current environment's store (scene-environment.ts). */
const sceneHistoryDrafts = () =>
  currentSceneEnvironment().slot(HISTORY_DRAFTS, () => new Map<AnyNodeId, SceneHistoryDraft>())

type NodeMap = Record<AnyNodeId, AnyNode>

const SCENE_INTERACTIONS = Symbol('scene-interactions')
/** What interactions hold beside nodes, in the current environment. */
const sceneInteractions = () =>
  currentSceneEnvironment().slot(SCENE_INTERACTIONS, () => ({
    leases: new Set<symbol>(),
    /** Materials brought by what is carried. */
    materials: new Set<SceneMaterialId>(),
    writers: [] as DraftWriter[],
  }))

/** Told of each commit a carry's own write makes, before anyone else hears of it. */
export type DraftWriter = (ids: Iterable<AnyNodeId>, after: SceneDraftView) => void
type SceneDraftView = { nodes: NodeMap; materials: Record<SceneMaterialId, SceneMaterial> }

/**
 * Someone is in the middle of something the scene may not show yet: a held press, a preview.
 * Nobody replaces the scene until the returned release runs. Edits and history go on.
 */
export function acquireSceneInteraction(): () => void {
  const { leases } = sceneInteractions()
  const lease = Symbol('scene-interaction')
  leases.add(lease)
  return () => {
    leases.delete(lease)
  }
}

/** Whether replacing the scene would pull it from under an interaction. */
export const hasSceneInteraction = (): boolean =>
  hasSceneHistoryDrafts() || sceneInteractions().leases.size > 0

/** What `write` writes is a draft from the start: no commit tells of it but to `writer`. */
export function runAsSceneDraftWrite<T>(writer: DraftWriter, write: () => T): T {
  const { writers } = sceneInteractions()
  writers.push(writer)
  try {
    return write()
  } finally {
    writers.pop()
  }
}
export const sceneDraftWriter = (): DraftWriter | undefined => sceneInteractions().writers.at(-1)

/** Keeps `ids` out of history and saves while no saved node is made of them. */
export function holdDraftMaterials(ids: readonly SceneMaterialId[]): () => void {
  const { materials } = sceneInteractions()
  for (const id of ids) materials.add(id)
  return () => {
    for (const id of ids) materials.delete(id)
  }
}

export function usesSceneMaterial(nodes: NodeMap, id: SceneMaterialId): boolean {
  const reference = `scene:${id}`
  const names = (value: unknown): boolean =>
    value === reference ||
    (!!value && typeof value === 'object' && Object.values(value).some(names))
  return Object.values(nodes).some(names)
}

export function withoutDraftMaterials(
  materials: Record<SceneMaterialId, SceneMaterial>,
  nodes: NodeMap,
): Record<SceneMaterialId, SceneMaterial> {
  const hidden = [...sceneInteractions().materials].filter(
    (id) => materials[id] && !usesSceneMaterial(nodes, id),
  )
  if (hidden.length === 0) return materials
  const kept = { ...materials }
  for (const id of hidden) delete kept[id]
  return kept
}

const faceHostFields = ['roofSegmentId', 'roofFace', 'blockFaceId']
const elementParentFields = ['hostedBy', 'partOf', 'containedIn']

/** Parent, containment and bindings must be restored against the same surviving graph. */
function restoreElementBindings(node: AnyNode, nodes: NodeMap, fallback?: AnyNode): AnyNode {
  if (!isElementNode(node)) return node
  const restored = { ...node }
  const boundParent = node.hostedBy?.hostId ?? node.partOf?.assemblyId ?? node.containedIn
  if (
    isElementNode(fallback) &&
    node.parentId === fallback.parentId &&
    boundParent !== node.parentId
  ) {
    restored.hostedBy = fallback.hostedBy
    restored.partOf = fallback.partOf
    restored.containedIn = fallback.containedIn
  }
  const parent = restored.parentId ? nodes[restored.parentId as AnyNodeId] : undefined
  if (isElementNode(parent)) {
    restored.containedIn = parent.containedIn
    if (restored.hostedBy?.hostId !== parent.id) delete restored.hostedBy
    const assembly = restored.partOf && nodes[restored.partOf.assemblyId]
    if (
      !isElementNode(assembly) ||
      assembly.containedIn !== parent.containedIn ||
      (!restored.hostedBy && assembly.id !== parent.id)
    )
      delete restored.partOf
    restored.parentId =
      restored.hostedBy?.hostId ?? restored.partOf?.assemblyId ?? restored.containedIn
  } else {
    delete restored.hostedBy
    delete restored.partOf
    restored.containedIn =
      parent && ['site', 'building', 'level'].includes(parent.type)
        ? (parent.id as typeof restored.containedIn)
        : null
    restored.parentId = restored.containedIn
  }
  if (restored.supportedBy && restored.supportedBy.nodeId !== 'ground') {
    const support = nodes[restored.supportedBy.nodeId as AnyNodeId]
    if (!support || support.type === 'element-type') delete restored.supportedBy
  }
  return restored
}

const childIdsOf = (node: AnyNode | undefined): AnyNodeId[] =>
  node && 'children' in node && Array.isArray(node.children) ? (node.children as AnyNodeId[]) : []
const attachmentsOf = (node: AnyNode | undefined): Record<string, unknown> | undefined =>
  node && 'attachments' in node && node.attachments && typeof node.attachments === 'object'
    ? (node.attachments as Record<string, unknown>)
    : undefined

/**
 * Registers `id` as a carried draft; returns the call that ends it. A second holder of a node
 * already carried (split view) shares its registration, which ends with its last holder.
 */
export function beginSceneHistoryDraft(
  id: AnyNodeId,
  original: AnyNode | null,
  nodes: NodeMap,
): () => void {
  const drafts = sceneHistoryDrafts()
  const existing = drafts.get(id)
  if (existing && !existing.ended) {
    existing.refs += 1
    return releaseOnce(drafts, id, existing)
  }
  const parent = original?.parentId ? nodes[original.parentId as AnyNodeId] : undefined
  const draft: SceneHistoryDraft = {
    original,
    parentIndex: childIdsOf(parent).indexOf(id),
    attachment: attachmentsOf(parent)?.[id],
    owned: new Map(),
    hostEntries: new Map(),
    refs: 1,
    ended: false,
    suspended: false,
  }
  drafts.set(id, draft)
  return releaseOnce(drafts, id, draft)
}

function releaseOnce(
  drafts: Map<AnyNodeId, SceneHistoryDraft>,
  id: AnyNodeId,
  draft: SceneHistoryDraft,
): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    draft.refs -= 1
    if (draft.refs > 0) return
    draft.ended = true
    if (drafts.get(id) === draft) drafts.delete(id)
  }
}

/**
 * Runs a gesture's committing write with `id` visible to history, so whichever co-owner of the
 * gesture drops it (the 3D mover or the 2D move overlay) records the change.
 */
export function withSceneHistoryDraftSuspended<T>(id: string | undefined, write: () => T): T {
  const draft = id ? sceneHistoryDrafts().get(id as AnyNodeId) : undefined
  if (!(id && draft)) return write()
  // Visible to history for this write, but still the carry's: its own restore can revert it.
  const wasSuspended = draft.suspended
  draft.suspended = true
  try {
    return write()
  } finally {
    draft.suspended = wasSuspended
  }
}

/** A host's attachment entry for `id`, or ABSENT. */
const ABSENT = Symbol('absent')
function hostEntry(nodes: NodeMap, hostId: AnyNodeId, id: AnyNodeId): unknown {
  const attachments = attachmentsOf(nodes[hostId])
  return attachments && Object.hasOwn(attachments, id) ? attachments[id] : ABSENT
}

/** `host` with its attachment entry for `id` set to `value` (ABSENT removes it). */
function withHostEntry(host: AnyNode, id: AnyNodeId, value: unknown): AnyNode {
  const { [id]: _previous, ...rest } = attachmentsOf(host) ?? {}
  return {
    ...host,
    attachments: value === ABSENT ? rest : { ...rest, [id]: value },
  } as AnyNode
}

function heldHostEntries(
  draft: SceneHistoryDraft,
  id: AnyNodeId,
  nodes: NodeMap,
): Array<[AnyNodeId, { baseline: unknown; carried: unknown }]> {
  return [...draft.hostEntries].filter(
    ([hostId, entry]) => nodes[hostId] && sameValue(hostEntry(nodes, hostId, id), entry.carried),
  )
}

export function hasSceneHistoryDrafts(): boolean {
  return sceneHistoryDrafts().size > 0 || sceneInteractions().materials.size > 0
}

/**
 * Records a carry's own write: each field it changed on an adopted draft is held with the value
 * it had before (kept from an earlier carry write while the carry still held it) and the value
 * the carry wrote. A write back to that earlier value ends the hold.
 */
export function noteSceneHistoryDraftWrite(before: NodeMap, after: NodeMap): void {
  for (const [id, draft] of sceneHistoryDrafts()) {
    const previous = before[id] as Record<string, unknown> | undefined
    const next = after[id] as Record<string, unknown> | undefined
    if (!(draft.original && previous && next)) continue
    const hosts = new Set<AnyNodeId>(
      [
        previous.parentId,
        next.parentId,
        draft.original.parentId,
        ...draft.hostEntries.keys(),
      ].filter((hostId): hostId is AnyNodeId => typeof hostId === 'string'),
    )
    for (const hostId of hosts) {
      const was = hostEntry(before, hostId, id)
      const now = hostEntry(after, hostId, id)
      if (sameValue(was, now)) continue
      const held = draft.hostEntries.get(hostId)
      const baseline = held && sameValue(held.carried, was) ? held.baseline : was
      if (sameValue(baseline, now)) draft.hostEntries.delete(hostId)
      else draft.hostEntries.set(hostId, { baseline, carried: now })
    }
    if (previous === next) continue
    for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
      if (sameValue(previous[key], next[key])) continue
      const held =
        key === 'metadata'
          ? heldFields(draft, before[id]!).find(([name]) => name === key)?.[1]
          : draft.owned.get(key)
      const baseline =
        held && sameValue(held.carried, previous[key])
          ? held.baseline
          : { present: Object.hasOwn(previous, key), value: previous[key] }
      if (baseline.present === Object.hasOwn(next, key) && sameValue(baseline.value, next[key])) {
        draft.owned.delete(key)
      } else {
        draft.owned.set(key, { baseline, carried: next[key] })
      }
    }
  }
}

/**
 * The fields the carry still holds on an adopted draft: those whose live value is still the
 * carry's. A foreign write over one ends the hold (until the carry writes it again).
 */
function heldFields(draft: SceneHistoryDraft, live: AnyNode): Array<[string, OwnedField]> {
  const values = live as unknown as Record<string, unknown>
  return [...draft.owned].flatMap(([key, field]): Array<[string, OwnedField]> => {
    if (sameValue(values[key], field.carried)) return [[key, field]]
    if (key !== 'metadata') return []
    const current = values[key] as Record<string, unknown> | undefined
    const carried = field.carried as Record<string, unknown> | undefined
    const baseline = (field.baseline.present ? field.baseline.value : {}) as
      | Record<string, unknown>
      | undefined
    if (!(current && carried && baseline)) return []
    // Metadata writers commonly spread the current record before adding their own key.
    // Retain ownership of unchanged carry keys without masking that writer's additions.
    const heldKeys = [...new Set([...Object.keys(baseline), ...Object.keys(carried)])].filter(
      (name) =>
        !sameValue(baseline[name], carried[name]) && sameValue(current[name], carried[name]),
    )
    if (heldKeys.length === 0) return []
    const restored = { ...current }
    for (const name of heldKeys) {
      if (Object.hasOwn(baseline, name)) restored[name] = baseline[name]
      else delete restored[name]
    }
    return [[key, { baseline: { present: true, value: restored }, carried: current, heldKeys }]]
  })
}

/**
 * Updates that put an adopted draft's held fields back to their values before the carry,
 * leaving everything others wrote. A parent that no longer exists is never restored.
 */
export function sceneHistoryDraftRevertUpdates(
  nodes: NodeMap,
  ids: Iterable<AnyNodeId>,
): Array<{ id: AnyNodeId; data: Record<string, unknown> }> {
  const updates: Array<{ id: AnyNodeId; data: Record<string, unknown> }> = []
  for (const id of ids) {
    const draft = sceneHistoryDrafts().get(id)
    const live = nodes[id]
    if (!(draft?.original && live)) continue
    const held = heldFields(draft, live)
    const heldHosts = heldHostEntries(draft, id, nodes)
    // Nothing of the carry is on it: its bindings are not the carry's to repair.
    if (held.length + heldHosts.length === 0) continue
    const data: Record<string, unknown> = {}
    for (const [key, { baseline }] of held) {
      if (key === 'parentId' && baseline.value && !nodes[baseline.value as AnyNodeId]) continue
      data[key] = baseline.present ? baseline.value : undefined
    }
    const proposed = { ...live, ...data } as AnyNode
    const restored = restoreElementBindings(proposed, nodes, live) as Record<string, unknown>
    for (const key of ['parentId', ...elementParentFields, 'supportedBy']) {
      if (!sameValue(restored[key], (proposed as Record<string, unknown>)[key]))
        data[key] = restored[key]
    }
    if (Object.keys(data).length > 0) updates.push({ id, data })
    for (const [hostId, { baseline }] of heldHosts) {
      const pending = updates.find((update) => update.id === hostId)
      const host = { ...nodes[hostId]!, ...(pending?.data ?? {}) } as AnyNode
      const attachments = (withHostEntry(host, id, baseline) as { attachments: unknown })
        .attachments
      if (pending) pending.data.attachments = attachments
      else updates.push({ id: hostId, data: { attachments } })
    }
  }
  return updates
}

/**
 * A drop committed these drafts' carried state: nothing the carry wrote is left to revert, so a
 * co-holder's later cancel or cleanup (the 3D mover after a split-view 2D drop) keeps the drop.
 */
export function settleSceneHistoryDrafts(ids: Iterable<AnyNodeId>): void {
  for (const id of ids) {
    const draft = sceneHistoryDrafts().get(id)
    if (!draft) continue
    draft.owned.clear()
    draft.hostEntries.clear()
  }
}

export function clearSceneHistoryDrafts(): void {
  sceneHistoryDrafts().clear()
  sceneInteractions().materials.clear()
}

/** Created drafts: history excludes them (and their subtrees) like fresh-placement nodes. */
export function createdSceneHistoryDraftIds(): AnyNodeId[] {
  return [...sceneHistoryDrafts()]
    .filter(([, draft]) => !(draft.original || draft.suspended))
    .map(([id]) => id)
}

/** Moves `id` from wherever it lives in `nodes` to `parentId` (at `index`), with `attachment`. */
function placeChild(
  nodes: NodeMap,
  id: AnyNodeId,
  fromParentId: AnyNodeId | null | undefined,
  toParentId: AnyNodeId | null | undefined,
  index: number,
  attachment: unknown,
): void {
  const update = (parentId: AnyNodeId, edit: (node: Record<string, unknown>) => void) => {
    const parent = nodes[parentId]
    if (!parent) return
    const next = { ...parent } as Record<string, unknown>
    edit(next)
    nodes[parentId] = next as AnyNode
  }
  if (fromParentId && fromParentId !== toParentId) {
    update(fromParentId, (parent) => {
      const children = parent.children
      if (Array.isArray(children)) parent.children = children.filter((child) => child !== id)
      const attachments = parent.attachments as Record<string, unknown> | undefined
      if (attachments && Object.hasOwn(attachments, id)) {
        const { [id]: _removed, ...rest } = attachments
        parent.attachments = rest
      }
    })
  }
  if (!toParentId) return
  update(toParentId, (parent) => {
    const children = parent.children
    if (Array.isArray(children) && !children.includes(id)) {
      const next = [...children]
      next.splice(index < 0 ? next.length : Math.min(index, next.length), 0, id)
      parent.children = next
    }
    const attachments = parent.attachments as Record<string, unknown> | undefined
    if (attachment === undefined) {
      if (attachments && Object.hasOwn(attachments, id)) {
        const { [id]: _removed, ...rest } = attachments
        parent.attachments = rest
      }
    } else if (attachments?.[id] !== attachment) {
      parent.attachments = { ...(attachments ?? {}), [id]: attachment }
    }
  })
}

/**
 * Records the carry-owned fields of adopted drafts as they were before the carry. The original
 * parent link is restored only while that parent still exists. `historyNodes` may be `nodes`.
 */
export function withAdoptedDraftsAsOriginal(nodes: NodeMap, historyNodes: NodeMap): NodeMap {
  let result: NodeMap | null = null
  for (const [id, draft] of sceneHistoryDrafts()) {
    if (draft.suspended) continue
    const live = nodes[id]
    const held = draft.original && live ? heldFields(draft, live) : []
    const heldHosts = draft.original && live ? heldHostEntries(draft, id, nodes) : []
    if (!(draft.original && live) || held.length + heldHosts.length === 0) continue
    const heldParent = held.find(([key]) => key === 'parentId')?.[1].baseline
    const originalParentId = heldParent?.value as AnyNodeId | undefined
    const restoreParent =
      Boolean(heldParent) && (!originalParentId || Boolean(nodes[originalParentId]))
    // Other children can be drafts as well, which the nodes kept for history leave out.
    const recorded = { ...(historyNodes[id] ?? live) } as Record<string, unknown>
    for (const [key, { baseline }] of held) {
      if (key === 'parentId' && !restoreParent) continue
      if (baseline.present) recorded[key] = baseline.value
      else delete recorded[key]
    }
    result ??= editRecord(historyNodes)
    result[id] = restoreElementBindings(recorded as AnyNode, result, live)
    if (restoreParent) {
      placeChild(
        result,
        id,
        live.parentId as AnyNodeId | undefined,
        originalParentId,
        originalParentId === draft.original.parentId ? draft.parentIndex : -1,
        originalParentId === draft.original.parentId ? draft.attachment : undefined,
      )
    }
    for (const [hostId, { baseline }] of heldHosts) {
      if (result[hostId]) result[hostId] = withHostEntry(result[hostId]!, id, baseline)
    }
  }
  return result ?? historyNodes
}

/**
 * After an undo or redo, puts back what the carry holds: a created draft (and its subtree)
 * whole, and on an adopted draft only its held fields, as they were just before the jump.
 * Everything else keeps the jumped-to state. Returns null when nothing needs restoring.
 */
export function withDraftsRestored(
  before: NodeMap,
  after: NodeMap,
  resolved = after,
): NodeMap | null {
  let result: NodeMap | null = null
  for (const [id, draft] of sceneHistoryDrafts()) {
    if (draft.suspended) continue
    const live = before[id]
    if (!live) continue
    if (draft.original) {
      const jumped = after[id]
      if (!jumped) continue
      for (const [hostId, { carried }] of heldHostEntries(draft, id, before)) {
        const host = (result ?? after)[hostId]
        if (!host || sameValue(hostEntry(result ?? after, hostId, id), carried)) continue
        result ??= editRecord(after)
        result[hostId] = withHostEntry(host, id, carried)
      }
      const values = live as unknown as Record<string, unknown>
      const heldEntries = new Map(heldFields(draft, live))
      const held = [...heldEntries]
        .map(([key]) => key)
        .filter(
          (key) => !sameValue(values[key], (jumped as unknown as Record<string, unknown>)[key]),
        )
      if (held.length === 0) continue
      result ??= editRecord(after)
      const restored = { ...jumped } as Record<string, unknown>
      const lostParent = live.parentId && !result[live.parentId as AnyNodeId]
      for (const key of held) {
        // A missing host's binding must not replace the jumped-to parent's valid binding.
        if (
          lostParent &&
          (key === 'parentId' ||
            faceHostFields.includes(key) ||
            (isElementNode(live) && elementParentFields.includes(key)))
        )
          continue
        const heldKeys = heldEntries.get(key)?.heldKeys
        if (heldKeys) {
          const metadata = { ...(restored[key] as Record<string, unknown>) }
          const carried = values[key] as Record<string, unknown>
          for (const name of heldKeys) {
            if (Object.hasOwn(carried, name)) metadata[name] = carried[name]
            else delete metadata[name]
          }
          restored[key] = metadata
          continue
        }
        if (Object.hasOwn(values, key)) restored[key] = values[key]
        else delete restored[key]
      }
      result[id] = restoreAuthoredDraft(
        restoreElementBindings(restored as AnyNode, result, jumped),
        resolved[id],
        (id) => result![id as AnyNodeId],
        before,
      )
      const parentId = live.parentId as AnyNodeId | undefined
      if (held.includes('parentId') && parentId && result[parentId]) {
        const beforeParent = before[parentId]
        placeChild(
          result,
          id,
          jumped.parentId as AnyNodeId | undefined,
          parentId,
          childIdsOf(beforeParent).indexOf(id),
          attachmentsOf(beforeParent)?.[id],
        )
      }
      continue
    }
    const subtree = [id]
    for (let index = 0; index < subtree.length; index++) {
      for (const childId of childIdsOf(before[subtree[index]!])) subtree.push(childId)
    }
    if (subtree.every((nodeId) => after[nodeId] === before[nodeId])) continue
    result ??= editRecord(after)
    for (const nodeId of subtree) result[nodeId] = before[nodeId]!
    let parentId = live.parentId as AnyNodeId | undefined
    const visited = new Set<AnyNodeId>()
    while (parentId && !result[parentId] && !visited.has(parentId)) {
      visited.add(parentId)
      parentId = before[parentId]?.parentId as AnyNodeId | undefined
    }
    if (parentId !== live.parentId) {
      const restored = { ...live, parentId: parentId ?? null } as Record<string, unknown>
      for (const key of faceHostFields) delete restored[key]
      result[id] = restored as AnyNode
    }
    // Parents precede their descendants, so containment follows a carried subtree's new home.
    for (const nodeId of subtree)
      result[nodeId] = restoreAuthoredDraft(
        restoreElementBindings(result[nodeId]!, result),
        resolved[nodeId],
        (id) => result![id as AnyNodeId],
        before,
      )
    parentId = result[id]!.parentId as AnyNodeId | undefined
    const previousParentId = after[id]?.parentId as AnyNodeId | undefined
    const beforeParent = parentId ? before[parentId] : undefined
    placeChild(
      result,
      id,
      previousParentId,
      parentId,
      childIdsOf(beforeParent).indexOf(id),
      attachmentsOf(beforeParent)?.[id],
    )
  }
  return result
}
