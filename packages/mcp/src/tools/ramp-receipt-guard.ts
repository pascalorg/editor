import { withoutRampReceipt } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { AnyNode } from '@pascal-app/core/schema'
import type { Patch } from '../bridge/scene-bridge'
import { type PatchRefusalCode, PatchRefusedError, registerPatchGuard } from './patch-guards'

/** Keeps a ramp's ground receipt the planner's, on the ramps a patch creates as on those it edits. */
function rampReceipts(patches: Patch[], scene: Readonly<Record<string, AnyNode>>) {
  const created = new Map<string, AnyNode>()
  for (const [index, patch] of patches.entries()) {
    if (patch.op !== 'create' && patch.op !== 'update') continue
    const id = patch.op === 'create' ? patch.node.id : patch.id
    try {
      if (patch.op === 'create') {
        patch.node = withoutRampReceipt(patch.node, patch.node)
        created.set(id, patch.node)
      } else {
        const ramp = created.get(id) ?? scene[patch.id]
        if (ramp && patch.data) patch.data = withoutRampReceipt(ramp, patch.data, ramp)
      }
    } catch (error) {
      if (!isAgentRefusal(error)) throw error
      throw new PatchRefusedError(error.code as PatchRefusalCode, index, id, error.message)
    }
  }
}

// Before the honest-updates check, which writes a null as a field to remove.
registerPatchGuard({ name: 'ramp-receipts', order: 10, run: rampReceipts })
