import type { DocumentPatch } from '../document/types'
import { equal } from '../document/values'
import type { AnyNode } from '../schema/types'
import { readSceneNodeField } from '../store/scene-annotations'
import { bindingEntries } from './bindings'
import { authoredProjection, derivedParts, type IntentGet, mergeAuthoredParts } from './derived'
import { freezeBindings } from './resolver'

/** A carried draft owns authored fields, not caches or references to deleted targets. */
export function restoreAuthoredDraft(
  node: AnyNode,
  current: AnyNode | undefined,
  get: IntentGet,
): AnyNode {
  const entries = bindingEntries(node)
  if (!entries.length) return node
  const restored = { ...node } as Record<string, unknown>
  if (current)
    for (const [field, mask] of Object.entries(derivedParts(node, get)))
      restored[field] = mergeAuthoredParts(
        field,
        (current as unknown as Record<string, unknown>)[field],
        restored[field],
        mask,
      )
  const lost = new Set(entries.map(({ binding }) => binding.target).filter((id) => !get(id)))
  const freeze = freezeBindings(restored as AnyNode, lost, get)
  if (freeze) {
    Object.assign(restored, freeze.data)
    for (const field of freeze.removeFields ?? []) delete restored[field]
  }
  return equal(current, restored) ? current! : (restored as AnyNode)
}

// A fully derived angle has no authored value. Keep its scalar shape on
// recreation so the surface solver cannot mistake it for an Euler tuple.
function historyNode(node: AnyNode, get: IntentGet) {
  const projected = authoredProjection(node, get)
  if ('rotation' in node && typeof node.rotation === 'number' && !('rotation' in projected))
    projected.rotation = 0
  return projected as AnyNode
}

/** Retain masks with projected values: a later unbind cannot turn placeholders into authored data. */
export function authoredHistoryPatch(
  patch: DocumentPatch,
  beforeGet: IntentGet,
  afterGet: IntentGet,
): DocumentPatch {
  return {
    ...patch,
    nodeCreates: patch.nodeCreates.map((change) => ({
      ...change,
      node: historyNode(change.node, afterGet),
    })),
    nodeDeletes: patch.nodeDeletes.map((change) => ({
      ...change,
      node: historyNode(change.node, beforeGet),
    })),
    nodeUpdates: patch.nodeUpdates.flatMap((update) => {
      const a = beforeGet(update.id),
        b = afterGet(update.id)
      if (!a || !b) return [update]
      const before = historyNode(a, beforeGet),
        after = historyNode(b, afterGet)
      const from = derivedParts(a, beforeGet),
        to = derivedParts(b, afterGet)
      if (!Object.keys(from).length && !Object.keys(to).length) return [update]
      const data: Record<string, unknown> = {},
        removeFields: string[] = []
      for (const field of new Set([
        ...Object.keys(update.data),
        ...update.removeFields,
        ...Object.keys(from),
        ...Object.keys(to),
      ])) {
        const a = readSceneNodeField(before, field),
          b = readSceneNodeField(after, field)
        if (equal(a, b) && equal(from[field], to[field])) continue
        if (b !== undefined) data[field] = b
        else removeFields.push(field)
      }
      return Object.keys(data).length || removeFields.length
        ? [
            {
              id: update.id,
              data: data as Partial<AnyNode>,
              removeFields,
              ...(Object.keys(to).length ? { derived: to } : {}),
            },
          ]
        : []
    }),
  }
}
