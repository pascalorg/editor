import { type AnyNode, isNativeDoor, isNativeWindow } from '@pascal-app/core'

const still = new WeakMap<AnyNode, AnyNode>()

/** What a wall is built from of `child`: no wall depends on how far open its opening stands. */
export function withoutOpeningPose(child: AnyNode): AnyNode {
  if (!(isNativeDoor(child) || isNativeWindow(child))) return child
  let node = still.get(child)
  if (!node) {
    const { swingAngle, operationState, shutterOpen, rollerShutterOpen, ...rest } =
      child as AnyNode & Record<string, unknown>
    node = rest as unknown as AnyNode
    still.set(child, node)
  }
  return node
}
