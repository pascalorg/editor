import {
  applySceneWrites,
  guardTransversalHosts,
  linkedWriteRefusal,
  type NodeWrite,
  type TransversalPolicy,
  writesHosting,
} from '@pascal-app/core/agent-operations'
import { type AgentRefusal, isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { AnyNode } from '@pascal-app/core/schema'
import type { Patch } from '../bridge/scene-bridge'
import { type PatchRefusalCode, PatchRefusedError } from './patch-guards'

const writtenId = (patch: Patch) =>
  patch.op === 'create' ? patch.node.id : 'id' in patch ? patch.id : undefined

/** The refusal of the last op that wrote the node it names. */
function patchRefusal({ code, message, details }: AgentRefusal, patches: readonly Patch[]) {
  const id = String(details.id)
  const index = patches.findLastIndex((patch) => writtenId(patch) === id)
  return new PatchRefusedError(code as PatchRefusalCode, Math.max(0, index), id, message)
}

/**
 * Holds what a patch creates or moves to the hosts the placement tools accept: nothing onto a level
 * still linked to a prototype, and an object onto a building or site only as a transversal
 * add_object would place. Both read the scene the whole patch leaves, so it runs on a patch the
 * identity check accepted.
 */
export function guardPatchHosts(
  patches: readonly Patch[],
  nodes: Readonly<Record<string, AnyNode>>,
  policy: TransversalPolicy,
): void {
  const writes = patches as unknown as NodeWrite[]
  const linked = linkedWriteRefusal(nodes, writes)
  if (linked) throw patchRefusal(linked, patches)
  const hosted = patches.flatMap((patch) =>
    patch.op === 'create' || (patch.op === 'update' && writesHosting(patch.data))
      ? [writtenId(patch) as string]
      : [],
  )
  if (!hosted.length) return
  try {
    guardTransversalHosts(nodes, applySceneWrites(nodes, writes), hosted, policy)
  } catch (error) {
    if (isAgentRefusal(error)) throw patchRefusal(error, patches)
    throw error
  }
}
