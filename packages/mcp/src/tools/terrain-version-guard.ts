import { type NodeWrite, terrainWriteRefusal } from '@pascal-app/core/agent-operations'
import type { AnyNode } from '@pascal-app/core/schema'
import type { Patch } from '../bridge/scene-bridge'
import { type PatchRefusalCode, PatchRefusedError, registerPatchGuard } from './patch-guards'

/** Keeps tiles, breaks, ramps and draped slabs out of a Terrain v1 scene, as the terrain tools do. */
function terrainVersion(patches: Patch[], scene: Readonly<Record<string, AnyNode>>) {
  for (const [index, patch] of patches.entries()) {
    const refusal = terrainWriteRefusal(scene, [patch as unknown as NodeWrite])
    if (refusal)
      throw new PatchRefusedError(
        refusal.code as PatchRefusalCode,
        index,
        String(refusal.details?.id),
        refusal.message,
      )
  }
}

registerPatchGuard({ name: 'terrain-version', order: 5, run: terrainVersion })
