import { applySceneWrites, guardSceneLoss, type NodeWrite } from '@pascal-app/core/agent-operations'
import type { Guard } from '@pascal-app/core/agent-tools'
import type { AnyNode } from '@pascal-app/core/schema'
import type { Patch } from '../bridge/scene-bridge'

/**
 * Holds a patch to what it leaves of the scene's lights, cascades included. It writes the patch to
 * a copy of the scene, so it runs on a patch the identity check accepted: an invalid one is refused
 * there, with the code and index of the op at fault.
 */
export function guardPatchSceneLoss(
  patches: readonly Patch[],
  nodes: Readonly<Record<string, AnyNode>>,
  acknowledge?: readonly Guard[],
): void {
  guardSceneLoss(
    nodes,
    (scene) => applySceneWrites(scene, patches as unknown as NodeWrite[]),
    acknowledge,
  )
}
