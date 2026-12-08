import type { AnyNode } from '../schema/types'
import { targetKey } from './bindings'
import { datumFeatures } from './datums'
import { freezeBindings, type IntentReader, type NodePatch, resolveIntentSteps } from './resolver'

/** The document's intent boundary: authored delete freezes, then one incremental resolution. */
export function* settleIntentSteps(
  reader: IntentReader,
  changed: Iterable<string>,
): Generator<void, NodePatch[]> {
  const ids = new Set(changed)
  const lost = new Set([...ids].filter((id) => !reader.get(id) && reader.previous?.(id)))
  const patches = new Map<string, NodePatch>()
  const overlay = new Map<string, AnyNode>()
  const get = (id: string) => overlay.get(id) ?? reader.get(id)
  const write = (patch: NodePatch) => {
    const node = { ...get(patch.id), ...patch.data } as AnyNode
    for (const field of patch.removeFields ?? [])
      delete (node as unknown as Record<string, unknown>)[field]
    overlay.set(patch.id, node)
    const prior = patches.get(patch.id)
    patches.set(patch.id, {
      id: patch.id,
      data: { ...prior?.data, ...patch.data } as Partial<AnyNode>,
      removeFields: [
        ...new Set([...(prior?.removeFields ?? []), ...(patch.removeFields ?? [])]),
      ].filter((field) => !(field in patch.data)),
    })
    ids.add(patch.id)
  }
  const followers = new Set<string>()
  for (const id of lost)
    for (const feature of datumFeatures(reader.previous!(id)!))
      for (const follower of reader.followers(targetKey(id, feature)))
        if (!lost.has(follower)) followers.add(follower)
  for (const id of followers) {
    const node = get(id)
    if (node) {
      const freeze = freezeBindings(node, lost, get)
      if (freeze) write(freeze)
    }
    yield
  }
  for (const patch of yield* resolveIntentSteps({ ...reader, get }, ids)) write(patch)
  return [...patches.values()]
}
export function settleIntent(reader: IntentReader, changed: Iterable<string>): NodePatch[] {
  const work = settleIntentSteps(reader, changed)
  let step = work.next()
  while (!step.done) step = work.next()
  return step.value
}
