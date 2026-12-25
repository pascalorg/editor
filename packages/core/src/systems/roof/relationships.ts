import { roofCurb } from '../../intent/surfaces'
import { roofBehavior, roofFamily, roofRelations } from '../../node-behaviors/roof-relations'
import { hasNativeTrait, isNativeConstruction } from '../../schema/element-base-kinds'
import type { AnyNode } from '../../schema/types'
import { areSemanticValuesEqual } from '../../utils/semantic-equal'

export {
  drainageFeature,
  isDrain,
  roofFamily,
  roofRelations,
  validateDrainage,
} from '../../node-behaviors/roof-relations'

type Read = (id: string) => AnyNode | undefined

/** Re-evaluate projections only for new or moved subtrees and changed attachments. */
export function settleRoofRelations(
  before: Read,
  after: Read,
  changed: Iterable<string>,
  write: (id: string, patch: Record<string, unknown>) => void,
  supported: (id: string) => Iterable<string> = () => [],
) {
  // Collect before projecting. A child may be earlier than its moving parent
  // in a patch, and an outlet may change eaves without changing segment.
  const work = new Set(changed)
  const moved = new Set<string>()
  for (const id of work) {
    const old = before(id),
      node = after(id)
    if (!node) {
      if (!old) continue
      const release = (peerId: string, patch: Record<string, unknown>) => {
        write(peerId, patch)
        work.add(peerId)
      }
      roofBehavior(old)?.remove?.(old, after, release)
      if (hasNativeTrait(old, 'roofSurface'))
        for (const peerId of [...supported(id)]) {
          const peer = after(peerId)
          if (hasNativeTrait(peer, 'canopy') && roofCurb(peer)?.roofSegmentId === id)
            release(peerId, { support: { kind: 'level' }, supportedBy: undefined })
        }
      continue
    }
    if (old?.parentId !== node.parentId && (old || roofFamily.has(node.type))) moved.add(id)
    roofBehavior(node)?.collect?.(node, old, after, work)
  }
  for (const id of moved) {
    const node = after(id)
    if (node && 'children' in node) for (const child of node.children ?? []) moved.add(child)
    work.add(id)
  }
  for (const id of work) {
    const old = before(id),
      node = after(id)
    if (!node || !roofFamily.has(node.type) || !isNativeConstruction(node)) continue
    const projection = roofRelations(node, after)
    // Detached legacy graphs can lack a projection. A finish edit must
    // leave unrelated records intact until versioned ingress fills them.
    if (old && !moved.has(id) && node.containedIn === null && old === node) continue
    const patch: Record<string, unknown> = {}
    for (const [field, value] of Object.entries(projection)) {
      const actual = (node as Record<string, unknown>)[field]
      if (areSemanticValuesEqual(actual, value)) continue
      if (
        actual != null &&
        !areSemanticValuesEqual(actual, (old as Record<string, unknown> | undefined)?.[field])
      )
        throw Error(`Contradictory roof relationship: ${field}`)
      patch[field] = value
    }
    if (Object.keys(patch).length) write(id, patch)
  }
}
