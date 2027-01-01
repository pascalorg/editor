import {
  guardTransversalHosts,
  linkedWriteRefusal,
  type NodeWrite,
  type TransversalPolicy,
} from '@pascal-app/core/agent-operations'
import { type AgentRefusal, isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { AnyNode } from '@pascal-app/core/schema'
import type { Patch } from '../bridge/scene-bridge'
import { type PatchRefusalCode, PatchRefusedError } from './patch-guards'

const writtenId = (patch: Patch | undefined) =>
  patch?.op === 'create' ? patch.node.id : patch && 'id' in patch ? patch.id : undefined

/**
 * Holds what a patch creates or moves to the hosts the placement tools accept: nothing onto a level
 * still linked to a prototype, and an object onto a building or site only as a transversal
 * add_object would place. Both read the scene the whole patch leaves, so it runs on a patch the
 * identity check accepted. A refusal names the op that brings it about: the one from which on the
 * patch is refused so, whichever node that op writes. Ops past `own` were added by other guards;
 * one of those stands for the model's last op on the same node.
 */
export function guardPatchHosts(
  patches: readonly Patch[],
  nodes: Readonly<Record<string, AnyNode>>,
  policy: TransversalPolicy,
  own = patches.length,
): void {
  const writes = patches as unknown as NodeWrite[]
  const refusalOf = (ops: readonly NodeWrite[]): AgentRefusal | null => {
    const linked = linkedWriteRefusal(nodes, ops)
    if (linked) return linked
    try {
      guardTransversalHosts(nodes, ops, policy)
      return null
    } catch (error) {
      if (isAgentRefusal(error)) return error
      throw error
    }
  }
  const refusal = refusalOf(writes)
  if (!refusal) return
  const { code, message, details } = refusal
  const same = (other: AgentRefusal | null) =>
    other?.code === code && other.details.id === details.id
  let index = writes.length - 1
  while (index > 0 && same(refusalOf(writes.slice(0, index)))) index--
  if (index >= own) {
    const id = writtenId(patches[index])
    index = Math.max(
      0,
      patches.slice(0, own).findLastIndex((patch) => writtenId(patch) === id),
    )
  }
  throw new PatchRefusedError(code as PatchRefusalCode, index, String(details.id), message)
}
