import { resolveTreeParameters, TREE_HABITS, type TreeNode } from '@pascal-app/core'
import type { WalkObstacle, WalkObstacleContext } from '@pascal-app/viewer'
import { Box3, Vector3 } from 'three'
import { EMBED, solid } from '../shared/walk-solid'

/** Trunks collide up to here: over a jumping walker's head, under the crown of a grown tree. */
const TRUNK_HEIGHT = 3
const MIN_TRUNK_RADIUS = 0.12

function trunkOf(node: TreeNode) {
  const { form, heightM, spreadM, trunkThickness } = resolveTreeParameters(node)
  // The drawn trunk flares at the foot. A shade wide of it keeps the camera out of the bark.
  const natural =
    TREE_HABITS[form].stems > 1 ? spreadM * 0.05 : Math.min(spreadM * 0.08, heightM * 0.025)
  const radius = natural * trunkThickness
  return { radius: Math.max(MIN_TRUNK_RADIUS, radius), height: Math.min(TRUNK_HEIGHT, heightM) }
}

/** The trunk alone: its leaves are drawn in shared batches, and nobody is stopped by a crown. */
export function treeWalkObstacles(node: TreeNode, { ground }: WalkObstacleContext): WalkObstacle[] {
  const [x, , z] = node.position
  const y = ground.heightAt(x, z)
  if (!Number.isFinite(y)) return []
  const { radius, height } = trunkOf(node)
  return [
    {
      surface: false,
      bounds: new Box3(
        new Vector3(x - radius, y - EMBED, z - radius),
        new Vector3(x + radius, y + height, z + radius),
      ),
      *extract() {
        return solid((out) => out.prism(x, z, radius, y - EMBED, y + height, 8))
      },
    },
  ]
}
