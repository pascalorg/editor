import { type NodeWrite, terrainWriteRefusal } from '@pascal-app/core/agent-operations'
import type { AnyNode } from '@pascal-app/core/schema'
import type { Patch } from '../bridge/scene-bridge'
import { type PatchRefusalCode, PatchRefusedError, registerPatchGuard } from './patch-guards'

/** Keeps tiles, breaks, ramps and draped slabs out of a Terrain v1 site across the full transaction. */
function terrainVersion(patches: Patch[], scene: Readonly<Record<string, AnyNode>>) {
  const indexByWrite: number[] = []
  const writes: NodeWrite[] = []
  for (const [index, patch] of patches.entries()) {
    if (patch.op === 'upsert_material') continue
    indexByWrite.push(index)
    if (patch.op === 'create') {
      const node = patch.parentId ? { ...patch.node, parentId: patch.parentId } : patch.node
      writes.push({ op: 'create', node } as unknown as NodeWrite)
    } else {
      writes.push(patch as unknown as NodeWrite)
    }
  }
  const refusal = terrainWriteRefusal(scene, writes)
  if (refusal) {
    const writeIdx = typeof refusal.details?.index === 'number' ? refusal.details.index : 0
    throw new PatchRefusedError(
      refusal.code as PatchRefusalCode,
      indexByWrite[writeIdx] ?? 0,
      String(refusal.details?.id),
      refusal.message,
    )
  }
}

registerPatchGuard({ name: 'terrain-version', order: 5, run: terrainVersion })
