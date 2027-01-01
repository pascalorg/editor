import { withoutPlannedFields } from '@pascal-app/core/agent-operations'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import type { AnyNode } from '@pascal-app/core/schema'
import { ungradedRampRefusal } from '../bridge/patch-fold'
import type { Patch } from '../bridge/scene-bridge'
import { type PatchRefusalCode, PatchRefusedError, registerPatchGuard } from './patch-guards'

/** Keeps the fields only a planner writes out of a patch, on the nodes it creates as on those it edits. */
function plannedFields(patches: Patch[], scene: Readonly<Record<string, AnyNode>>) {
  const created = new Map<string, AnyNode>()
  for (const [index, patch] of patches.entries()) {
    if (patch.op !== 'create' && patch.op !== 'update') continue
    const id = patch.op === 'create' ? patch.node.id : patch.id
    // Here too: a created node is parsed, and loses the field, before the bridge sees it.
    const ungraded =
      patch.op === 'create' && patch.node.type === 'ramp' ? ungradedRampRefusal(patch.node) : null
    if (ungraded) throw new PatchRefusedError('invalid_input', index, id, ungraded)
    try {
      if (patch.op === 'create') {
        patch.node = withoutPlannedFields(patch.node, patch.node)
        created.set(id, patch.node)
      } else {
        const node = created.get(id) ?? scene[patch.id]
        if (node && patch.data) patch.data = withoutPlannedFields(node, patch.data, node)
      }
    } catch (error) {
      if (!isAgentRefusal(error)) throw error
      throw new PatchRefusedError(error.code as PatchRefusalCode, index, id, error.message)
    }
  }
}

// Before the honest-updates check, which writes a null as a field to remove.
registerPatchGuard({ name: 'planned-fields', order: 10, run: plannedFields })
