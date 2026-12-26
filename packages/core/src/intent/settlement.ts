import { spatialOwner } from '../registry/element-host'
import { isKindKnown } from '../registry/registry'
import { indexedNodeRecord } from '../runtime/node-queries'
import type { SurfaceBinding } from '../schema/intent'
import type { AnyNode } from '../schema/types'
import { ownsVerticalExtent, settleCirculation } from '../systems/circulation'
import { targetKey } from './bindings'
import { datumFeatures } from './datums'
import { isFinishEdit } from './finish-edit'
import { freezeBindings, type IntentReader, type NodePatch, resolveIntentSteps } from './resolver'
import {
  evaluateSurface,
  roofSurfaceFeatureAt,
  surfaceCoordinates,
  surfaceFeatures,
} from './surface-charts'

type Get = (id: string) => AnyNode | undefined

/**
 * The binding of a node on a host that changed form, onto the surface of the same sort now at that
 * place: a dormer on a gable's front slope goes to a gambrel's lower one.
 */
function rebound(binding: SurfaceBinding, before: AnyNode | undefined, host: AnyNode, get: Get) {
  if (!before || !surfaceFeatures(before).includes(binding.feature)) return
  const at = evaluateSurface(before, binding.feature, binding.u, binding.v).position
  const feature = roofSurfaceFeatureAt(host, at)
  if (!feature || feature === binding.feature) return
  if (feature.split(':')[0] !== binding.feature.split(':')[0]) return
  const { u, v } = surfaceCoordinates(host, feature, at, get)
  return { ...binding, feature, u, v }
}

/** The document's intent boundary: authored delete freezes, then one incremental resolution. */
export function* settleIntentSteps(
  reader: IntentReader,
  changed: Iterable<string>,
): Generator<void, NodePatch[]> {
  const ids = new Set(
    [...changed].filter((id) => !isFinishEdit(reader.previous?.(id), reader.get(id))),
  )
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
    for (const feature of [...datumFeatures(reader.previous!(id)!), '*'])
      for (const follower of reader.followers(targetKey(id, feature)))
        if (!lost.has(follower)) followers.add(follower)
  let before: Readonly<Record<string, AnyNode>> | undefined
  if (reader.previous) {
    // A new storey has no incoming bindings yet. Its building owns the
    // service range, including open-ended ranges and insertions below grade.
    for (const id of ids) {
      for (const node of [get(id), reader.previous(id)]) {
        if (!node || !(spatialOwner(node, 'storey') || spatialOwner(node, 'building'))) continue
        for (const owner of [node.id, node.parentId]) {
          if (!owner) continue
          for (const follower of reader.followers(targetKey(owner, 'frame')))
            if (ownsVerticalExtent(get(follower))) followers.add(follower)
        }
      }
    }
    const nodes = indexedNodeRecord(get, reader.byKind, reader.ids, true)
    const previous = reader.previous
    before = indexedNodeRecord(
      previous,
      (kind) => [
        ...reader
          .byKind(kind)
          .map((n) => previous(n.id))
          .filter((n): n is AnyNode => !!n),
        ...[...lost].map(previous).filter((n): n is AnyNode => n?.type === kind),
      ],
      reader.ids,
      true,
    )
    for (const id of new Set([...ids, ...followers])) {
      const node = get(id)
      if (!ownsVerticalExtent(node)) continue
      const patch = settleCirculation(node, previous(id), nodes, before, lost)
      if (patch) write(patch)
    }
  }
  for (const id of followers) {
    const node = get(id)
    if (node) {
      const freeze = freezeBindings(node, lost, get, before)
      if (freeze) write(freeze)
    }
    yield
  }
  // Composite surfaces also depend on their members. A removed member can
  // remove a chart without changing the host's own authored fields.
  const surfaceHosts = new Set(ids)
  for (const id of ids) {
    for (const initial of [get(id), reader.previous?.(id)]) {
      let parentId = initial?.parentId
      const visited = new Set<string>()
      while (parentId && !visited.has(parentId)) {
        visited.add(parentId)
        surfaceHosts.add(parentId)
        parentId = (get(parentId) ?? reader.previous?.(parentId))?.parentId
      }
    }
  }
  for (const id of surfaceHosts) {
    const host = get(id)
    if (!host || !isKindKnown(host)) continue
    const available = new Set(surfaceFeatures(host, get))
    const before = reader.previous?.(id)
    const reshaped =
      !!before && surfaceFeatures(before, reader.previous).join() !== [...available].join()
    for (const follower of reader.followers(targetKey(id, '*'))) {
      const node = get(follower)
      const previous = reader.previous?.(follower)
      if (
        node &&
        'surfaceBinding' in node &&
        node.surfaceBinding?.target === id &&
        previous &&
        'surfaceBinding' in previous &&
        previous.surfaceBinding?.target === id &&
        previous.surfaceBinding.feature === node.surfaceBinding.feature &&
        (reshaped || !available.has(node.surfaceBinding.feature))
      ) {
        const surfaceBinding = rebound(node.surfaceBinding, before, host, get)
        if (!surfaceBinding && available.has(node.surfaceBinding.feature)) continue
        const patch = surfaceBinding
          ? { id: node.id, data: { surfaceBinding } as Partial<AnyNode> }
          : freezeBindings(node, new Set([id]), get)
        if (patch) write(patch)
      }
    }
  }
  for (const patch of yield* resolveIntentSteps({ ...reader, get, priorNodes: before }, ids))
    write(patch)
  return [...patches.values()]
}
export function settleIntent(reader: IntentReader, changed: Iterable<string>): NodePatch[] {
  const work = settleIntentSteps(reader, changed)
  let step = work.next()
  while (!step.done) step = work.next()
  return step.value
}
