import { settleSceneEdit } from '../document/operation-graph'
import { roofBehavior } from '../node-behaviors/roof-relations'
import { queryNodes } from '../runtime/node-queries'
import { draftOf } from '../runtime/reader'
import type { AnyNode, Collection, SceneMaterial } from '../schema'
import { hasNativeTrait } from '../schema/element-base-kinds'
import { settleRoofRelations } from '../systems/roof/relationships'
import type { NodeWrite, SceneChanges, SceneNodes } from './types'

const childrenOf = (node: AnyNode | undefined): string[] | null =>
  node && 'children' in node && Array.isArray(node.children) ? (node.children as string[]) : null

/**
 * A node with a patch applied. A field the patch sets to `undefined` is removed, as the store's
 * updateNode removes it: optional fields encode a mode by their absence.
 */
function patched(node: AnyNode, data: Partial<AnyNode>): AnyNode {
  const merged: Record<string, unknown> = { ...node, ...data }
  for (const [key, value] of Object.entries(data)) if (value === undefined) delete merged[key]
  return merged as AnyNode
}

/**
 * The scene after a write's operations in their order, without a store: each create attached to its
 * parent, each reparent moved between both parents' `children`, each delete taking everything under
 * it. A create is written as given; parse it first for its schema's defaults.
 */
export function applySceneWrites(
  nodes: SceneNodes,
  writes: readonly NodeWrite[],
  stage: 'final' | 'roof-preview' = 'final',
): Record<string, AnyNode> {
  const next = draftOf(nodes as Record<string, AnyNode>)
  const setChildren = (parentId: string | null | undefined, edit: (ids: string[]) => string[]) => {
    const parent = parentId ? next[parentId] : undefined
    const children = childrenOf(parent)
    if (parent && children) next[parent.id] = { ...parent, children: edit(children) } as AnyNode
  }
  const detach = (parentId: string | null | undefined, id: string) =>
    setChildren(parentId, (ids) => ids.filter((child) => child !== id))
  const attach = (parentId: string | null | undefined, id: string) =>
    setChildren(parentId, (ids) => (ids.includes(id) ? ids : [...ids, id]))
  const changed = new Set<string>()
  const roofChanges = new Set<string>()
  const remove = (id: string) => {
    changed.add(id)
    const node = next[id]
    if (node && (hasNativeTrait(node, 'roofSurface') || roofBehavior(node)?.remove))
      roofChanges.add(id)
    delete next[id]
    for (const child of childrenOf(node) ?? []) remove(child)
  }
  for (const write of writes) {
    changed.add(write.op === 'create' ? write.node.id : write.id)
    if (write.op === 'create') {
      const { node, parentId } = write
      next[node.id] = parentId ? ({ ...node, parentId } as AnyNode) : node
      attach(parentId ?? node.parentId, node.id)
    } else if (write.op === 'update') {
      const current = next[write.id]
      if (!current) continue
      const data = write.data as Partial<AnyNode>
      if (data.parentId !== undefined && data.parentId !== current.parentId) {
        if (hasNativeTrait(current, 'canopy')) roofChanges.add(write.id)
        detach(current.parentId, write.id)
        attach(data.parentId, write.id)
      }
      next[write.id] = patched(current, data)
    } else if (write.op === 'delete') {
      detach(next[write.id]?.parentId, write.id)
      remove(write.id)
    }
  }
  // A roof-level move changes the storey of every member. A drop deletion
  // changes its surviving gutter even when no gutter patch was supplied.
  // Keep headless saves and previews in step with live transaction projections.
  let roofs: AnyNode[] | undefined
  if (stage === 'roof-preview' && roofChanges.size)
    settleRoofRelations(
      (id) => nodes[id],
      (id) => next[id],
      roofChanges,
      (id, fields) => {
        next[id] = patched(next[id]!, fields as Partial<AnyNode>)
      },
      () => {
        roofs ??= queryNodes(next, { type: 'roof' })
        return roofs.map((roof) => roof.id)
      },
    )
  // Seating previews precede identity and parent validation. Only settle the complete patch.
  if (stage === 'roof-preview') return next
  return settleSceneEdit(nodes, next, changed).nodes
}

/**
 * The scene after an operation's changes, without a store: for checks and previews. Same order as
 * the store's applyNodeChanges — updates, creates, then deletes — so an opening moved off a wall
 * being replaced is no longer among that wall's children when it goes.
 */
export function applySceneChanges(
  nodes: SceneNodes,
  changes: SceneChanges | undefined,
  stage: 'final' | 'roof-preview' = 'final',
): Record<string, AnyNode> {
  return applySceneWrites(
    nodes,
    [
      ...(changes?.update ?? []).map(({ id, data }) => ({ op: 'update' as const, id, data })),
      ...(changes?.create ?? []).map(({ node, parentId }) => ({
        op: 'create' as const,
        node,
        parentId,
      })),
      ...(changes?.delete ?? []).map((id) => ({ op: 'delete' as const, id })),
    ],
    stage,
  )
}

/**
 * An operation's changes as a write list, creates first: the store makes a new node before it
 * updates it, so an update of a node the same changes create reaches it.
 */
export const writesOf = ({ create, update, delete: deleted }: SceneChanges): NodeWrite[] => [
  ...(create ?? []).map(({ node, parentId }) => ({ op: 'create' as const, node, parentId })),
  ...(update ?? []).map(({ id, data }) => ({ op: 'update' as const, id, data })),
  ...(deleted ?? []).map((id) => ({ op: 'delete' as const, id })),
]

type Creation = NonNullable<SceneChanges['create']>[number]

// Folding a reparent into a create can leave an opening ahead of its new wall. Defer only
// blocked entries, releasing siblings in insertion order as soon as their parent is emitted.
function parentFirst(pending: Map<string, Creation>) {
  const stack = [...pending.values()].reverse()
  const waiting = new Map<string, Creation[]>()
  const ordered: Creation[] = []
  while (stack.length) {
    const entry = stack.pop()!
    const parent = entry.parentId ?? entry.node.parentId
    if (parent && pending.has(parent)) {
      const siblings = waiting.get(parent) ?? []
      siblings.push(entry)
      waiting.set(parent, siblings)
      continue
    }
    ordered.push(entry)
    pending.delete(entry.node.id)
    const children = waiting.get(entry.node.id)
    if (children) for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!)
  }
  // Preserve malformed cycles in input order for the host to diagnose.
  return pending.size ? ordered.concat([...pending.values()]) : ordered
}

/** What settling reads off a node's parent. Settled for one parent, it contradicts the next. */
const PARENT_RELATIONS = ['containedIn', 'partOf', 'hostedBy'] as const

function reparented(node: AnyNode, data: Partial<AnyNode>): AnyNode {
  const stale = PARENT_RELATIONS.filter((field) => !(field in data))
  return patched(node, {
    ...Object.fromEntries(stale.map((field) => [field, undefined])),
    ...data,
  } as Partial<AnyNode>)
}

/**
 * Several operations' changes, in order, as one set that lands the scene where applying them one
 * by one does — whether a surface applies creates, updates or deletes first: a batch is one undo
 * step. Updates to a node the batch created are folded into its creation, and a node created then
 * deleted never appears; updates only reach nodes that existed before, deletes come last.
 * Because `SceneChanges` is a flat `{ create, update, delete }` bag applied updates-before-creates
 * without initial scene state, detaching and reattaching an already-existing child around a newly
 * created sibling on an already-existing parent preserves membership and `parentId` but not the
 * intermediate `children` permutation (reordering on batch-created parents is preserved).
 */
export function mergeSceneChanges(
  sets: readonly SceneChanges[],
): Required<Omit<SceneChanges, 'materials'>> & Pick<SceneChanges, 'materials'> {
  const created = new Map<string, Creation>()
  const updated = new Map<string, Partial<AnyNode>>()
  const deleted = new Set<string>()
  const collections: Record<string, Collection | null> = {}
  const materials = new Map<string, SceneMaterial>()
  const detachCreatedParent = (parentId: string | null | undefined, childId: string) => {
    const parentEntry = parentId ? created.get(parentId) : undefined
    const children = parentEntry ? childrenOf(parentEntry.node) : null
    if (!parentEntry || !children?.includes(childId)) return
    created.set(parentEntry.node.id, {
      ...parentEntry,
      node: { ...parentEntry.node, children: children.filter((c) => c !== childId) } as AnyNode,
    })
  }
  const attachCreatedParent = (parentId: string | null | undefined, childId: string) => {
    const parentEntry = parentId ? created.get(parentId) : undefined
    const children = parentEntry ? childrenOf(parentEntry.node) : null
    if (!parentEntry || !children || children.includes(childId)) return
    created.set(parentEntry.node.id, {
      ...parentEntry,
      node: { ...parentEntry.node, children: [...children, childId] } as AnyNode,
    })
  }
  const dropCreated = (id: string) => {
    const entry = created.get(id)
    detachCreatedParent(entry?.parentId ?? entry?.node.parentId, id)
    created.delete(id)
    for (const childId of childrenOf(entry?.node) ?? []) {
      if (created.has(childId)) dropCreated(childId)
      else {
        updated.delete(childId)
        deleted.add(childId)
      }
    }
    for (const [childId, childEntry] of [...created])
      if ((childEntry.parentId ?? childEntry.node.parentId) === id) dropCreated(childId)
    for (const [uid, udata] of [...updated]) {
      if (udata.parentId === id) {
        updated.delete(uid)
        deleted.add(uid)
      }
    }
  }
  for (const set of sets) {
    Object.assign(collections, set.collections)
    for (const material of set.materials ?? []) materials.set(material.id, material)
    for (const { id, data } of set.update ?? []) {
      const entry = created.get(id)
      if (entry) {
        const prevParentId = entry.parentId ?? entry.node.parentId
        const nextParentId = 'parentId' in data ? (data.parentId ?? undefined) : entry.parentId
        const moves =
          'parentId' in data && data.parentId !== undefined && data.parentId !== prevParentId
        if (moves) {
          detachCreatedParent(prevParentId, id)
          for (const [parentId, parentEntry] of [...created]) {
            if (parentId !== data.parentId && childrenOf(parentEntry.node)?.includes(id)) {
              detachCreatedParent(parentId, id)
            }
          }
          if (typeof data.parentId === 'string') attachCreatedParent(data.parentId, id)
        }
        created.set(id, {
          node: moves ? reparented(entry.node, data) : patched(entry.node, data),
          ...(nextParentId !== undefined ? { parentId: nextParentId as string } : {}),
        })
      } else {
        const prev = updated.get(id)
        if ('parentId' in data && data.parentId !== undefined) {
          if (typeof prev?.parentId === 'string' && prev.parentId !== data.parentId) {
            detachCreatedParent(prev.parentId, id)
          }
          for (const [parentId, parentEntry] of [...created]) {
            if (parentId !== data.parentId && childrenOf(parentEntry.node)?.includes(id)) {
              detachCreatedParent(parentId, id)
            }
          }
          if (typeof data.parentId === 'string') attachCreatedParent(data.parentId, id)
        }
        updated.set(id, { ...prev, ...data } as Partial<AnyNode>)
      }
    }
    for (const entry of set.create ?? []) {
      created.set(entry.node.id, entry)
      attachCreatedParent(entry.parentId ?? entry.node.parentId, entry.node.id)
    }
    for (const id of set.delete ?? []) {
      if (created.has(id)) {
        dropCreated(id)
        continue
      }
      for (const [parentId, parentEntry] of [...created]) {
        if (childrenOf(parentEntry.node)?.includes(id)) detachCreatedParent(parentId, id)
      }
      updated.delete(id)
      deleted.add(id)
    }
  }
  return {
    create: parentFirst(created),
    update: [...updated].map(([id, data]) => ({ id, data })),
    delete: [...deleted],
    collections,
    ...(materials.size ? { materials: [...materials.values()] } : {}),
  }
}
