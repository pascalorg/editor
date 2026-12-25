import type { NodePatch } from '../lib/structure-kernel'
import type { PortLink } from '../schema/port-link'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneApi } from './types'

/**
 * What one placement makes of the document, before anything is written. `create` returns it,
 * the preview draws it, validation reads it and the commit writes it in one atomic change through
 * the final-graph planner, so preview and commit can never disagree.
 */
export type PlacementEditPlan<N = AnyNode> = {
  /** The placed node. */
  node: N & AnyNode
  /** Other new nodes with stable ids; a node may name the placed node or another create as parent. */
  creates?: readonly { node: AnyNode; parentId: string | null }[]
  /** Field changes to existing nodes. */
  changes?: readonly { id: string; data: Partial<AnyNode> }[]
  /** Complete reciprocal port rows on existing participants, including any prior mates. */
  links?: readonly { id: string; links: PortLink[] }[]
  /** Existing nodes that move under another parent, in arrival order. */
  transfers?: readonly { id: string; parentId: string }[]
  /** Existing nodes the placement replaces. */
  removals?: readonly string[]
  /** The drawing ends on what was there (it joined it, or closed a room): nothing goes on from it. */
  complete?: boolean
  /** What becomes of the rooms: worked out when read, to tell what is shown from what is written. */
  readonly rooms?: readonly NodePatch[]
  /** What the commit selects; the placed node when absent. */
  selection?: readonly string[]
}

// Edits of an existing selection have no primary create.
type EditPlan = Omit<PlacementEditPlan, 'node'> & { node?: AnyNode }

/** The document changes of a plan, creations ordered so each parent exists first. */
export function placementEditChanges(plan: EditPlan): {
  create: { node: AnyNode; parentId?: AnyNodeId }[]
  update: { id: AnyNodeId; data: Partial<AnyNode> }[]
  delete: AnyNodeId[]
} {
  const created = [
    ...(plan.node ? [{ node: plan.node, parentId: plan.node.parentId ?? null }] : []),
    ...(plan.creates ?? []),
  ]
  const ids = new Set(created.map((entry) => entry.node.id))
  if (ids.size !== created.length) throw Error('A placement creates the same node twice.')
  const removed = new Set(plan.removals ?? [])
  const ordered: typeof created = []
  const placed = new Set<string>()
  const visit = (entry: (typeof created)[number], trail: Set<string>) => {
    if (placed.has(entry.node.id)) return
    if (trail.has(entry.node.id)) throw Error('A placement creates a parent cycle.')
    trail.add(entry.node.id)
    const parent = entry.parentId && created.find((other) => other.node.id === entry.parentId)
    if (parent) visit(parent, trail)
    placed.add(entry.node.id)
    ordered.push(entry)
  }
  for (const entry of created) visit(entry, new Set())
  const update = new Map<string, Partial<AnyNode>>()
  for (const { id, data } of plan.changes ?? []) {
    if (ids.has(id) || removed.has(id)) throw Error(`A placement both creates and changes "${id}".`)
    update.set(id, { ...update.get(id), ...data } as Partial<AnyNode>)
  }
  for (const { id, links } of plan.links ?? []) {
    if (ids.has(id) || removed.has(id) || 'links' in (update.get(id) ?? {}))
      throw Error(`Conflicting placement links for "${id}".`)
    update.set(id, { ...update.get(id), links } as Partial<AnyNode>)
  }
  for (const { id, parentId } of plan.transfers ?? []) {
    if (ids.has(id) || removed.has(id)) throw Error(`A placement both creates and moves "${id}".`)
    update.set(id, { ...update.get(id), parentId } as Partial<AnyNode>)
  }
  return {
    create: ordered.map(({ node, parentId }) => ({
      node: { ...node, parentId } as AnyNode,
      ...(parentId ? { parentId: parentId as AnyNodeId } : {}),
    })),
    update: [...update].map(([id, data]) => ({ id: id as AnyNodeId, data })),
    delete: [...removed].filter((id) => !ids.has(id)) as AnyNodeId[],
  }
}

/** A plan as a transient preview: new nodes as drafts, changes as overrides, removals hidden. */
export function placementEditPreview(plan: EditPlan): {
  draftNodes: AnyNode[]
  overrides: Record<string, Record<string, unknown>>
} {
  const changes = placementEditChanges(plan)
  const overrides: Record<string, Record<string, unknown>> = {}
  for (const { id, data } of changes.update) overrides[id] = { ...data }
  for (const id of changes.delete) overrides[id] = { ...overrides[id], visible: false }
  return { draftNodes: changes.create.map(({ node }) => node), overrides }
}

/** A plan's selection after commit. */
export function placementEditSelection(plan: PlacementEditPlan): string[] {
  return [...(plan.selection ?? [plan.node.id])]
}

/** Writes a plan through a scene adapter in one atomic change. */
export function writePlacementEditPlan(sceneApi: SceneApi, plan: EditPlan): void {
  const changes = placementEditChanges(plan)
  if (sceneApi.applyChanges) {
    sceneApi.applyChanges(changes)
    return
  }
  if (plan.links?.length) throw Error('This scene cannot atomically link a placement.')
  if (changes.delete.length) throw Error('This scene cannot remove nodes in a placement.')
  // Creates first: a transfer can move a node into a parent the plan creates.
  if (sceneApi.createMany && changes.create.length) sceneApi.createMany(changes.create)
  else for (const op of changes.create) sceneApi.upsert(op.node, op.parentId)
  for (const { id, data } of changes.update) sceneApi.update(id, data)
}
