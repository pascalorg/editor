import {
  type AnyNodeId,
  type DoorNode,
  emitter,
  isNativeDoor,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { applySwingLeafPose, canPoseInPlace, poseDoorMovingParts } from './door-system'
import { poseOpening } from './opening-motion'

const easeDoorAnimation = (value: number) => value * value * (3 - 2 * value)

export const DoorAnimationSystem = () => {
  useFrame(({ clock }) => {
    const interactive = useInteractive.getState()
    const entries = Object.entries(interactive.doorAnimations)
    if (entries.length === 0) return

    const now = clock.getElapsedTime() * 1000

    for (const [doorId, animation] of entries) {
      const typedDoorId = doorId as AnyNodeId
      const scene = useScene.getState()
      const node = scene.nodes[typedDoorId]
      if (!isNativeDoor(node)) {
        interactive.cancelDoorAnimation(typedDoorId)
        interactive.removeDoorOpenState(typedDoorId)
        continue
      }

      // A canvas that is mounted again has a new clock, and the run starts over on it.
      const startedAt = Math.min(animation.startedAt ?? now, now)
      if (animation.startedAt !== startedAt) {
        interactive.startDoorAnimation(typedDoorId, { ...animation, startedAt })
      }

      const progress = Math.min(1, (now - startedAt) / animation.durationMs)
      const value = animation.from + (animation.to - animation.from) * easeDoorAnimation(progress)
      interactive.setDoorOpenState(typedDoorId, { [animation.field]: value })
      if (
        !canPoseInPlace(node) ||
        !poseOpening(sceneRegistry.nodes.get(typedDoorId), (root) => {
          if (animation.field !== 'swingAngle') return poseDoorMovingParts(node, root, value)
          applySwingLeafPose(node, root, Math.max(0, Math.min(Math.PI / 2, value)))
          return root.children.some((child) => child.userData.pascalSwingLeaf)
        })
      )
        scene.markDirty(typedDoorId)

      if (progress < 1) continue

      interactive.cancelDoorAnimation(typedDoorId)
      if (animation.persist) {
        scene.updateNode(typedDoorId, { [animation.field]: animation.to })
        interactive.removeDoorOpenState(typedDoorId)
      } else {
        interactive.setDoorOpenState(typedDoorId, { [animation.field]: animation.to })
      }
      // One final mark so the settled pose gets a rebuild after the animation
      // entry is gone (the persist branch's updateNode also marks, harmlessly).
      scene.markDirty(typedDoorId)
      emitter.emit('door:animation-completed', {
        doorId: typedDoorId as DoorNode['id'],
        field: animation.field,
      })
    }
  }, 2)

  return null
}
