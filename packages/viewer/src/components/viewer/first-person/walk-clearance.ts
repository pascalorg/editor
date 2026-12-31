import {
  type DocumentCommit,
  getWallThickness,
  isNativeDoor,
  isNativeWall,
  type Revision,
  useScene,
  worldPose,
} from '@pascal-app/core'
import type { Vector3 } from 'three'
import { isLiveFrameHeld } from '../../../lib/live-frame-hold'

// A native door translated along a straight wall cannot change contacts
// outside this strip. Cover the entire wall (including both cuts) and the
// full sweep of the leaf on either side, even while its mechanism moves.
function changedStrip(commit: DocumentCommit) {
  const { patch, inverse, changedIds } = commit
  const update = patch.nodeUpdates[0]
  const before = inverse.nodeUpdates[0]
  if (
    !update ||
    !before ||
    update.id !== before.id ||
    changedIds.size !== 1 ||
    patch.nodeUpdates.length !== 1 ||
    patch.nodeCreates.length ||
    patch.nodeDeletes.length ||
    patch.materialChanges?.length ||
    patch.pluginChanges?.length ||
    patch.orderChanges?.length ||
    update.removeFields?.length ||
    Object.keys(update.data).some((key) => key !== 'position')
  )
    return
  const doc = useScene.document
  const door = doc.get(update.id)
  const previous = 'position' in before.data ? before.data.position : null
  if (
    !isNativeDoor(door) ||
    door.source ||
    !door.parentId ||
    door.parentId !== door.wallId ||
    door.roofSegmentId ||
    !Array.isArray(previous) ||
    previous.length !== 3 ||
    previous[1] !== door.position[1] ||
    previous[2] !== door.position[2] ||
    door.position[2] !== 0
  )
    return
  const wall = doc.get(door.parentId as Parameters<typeof doc.get>[0])
  if (!isNativeWall(wall) || wall.curveOffset) return
  const pose = worldPose(wall.id, doc.snapshot().nodes)
  if (!pose || Math.abs(pose.axes[2][1]) > 1e-6) return
  const [x, , z] = pose.position
  const [nx, , nz] = pose.axes[2]
  return { wall: wall.id, x, z, nx, nz, depth: getWallThickness(wall) + door.width }
}

export function walkClearance() {
  const strips = new Map<string, NonNullable<ReturnType<typeof changedStrip>>>()
  let base: Revision | undefined
  let latest: Revision | undefined
  let blocked = false
  return {
    edit(commit: DocumentCommit) {
      base ??= commit.base
      if (latest && latest !== commit.base) blocked = true
      latest = commit.revision
      if (blocked) return
      const strip = commit.base.epoch === commit.revision.epoch && changedStrip(commit)
      if (!strip) {
        blocked = true
        return
      }
      const prior = strips.get(strip.wall)
      if (!prior || strip.depth > prior.depth) strips.set(strip.wall, strip)
    },
    clear() {
      strips.clear()
      base = latest = undefined
      blocked = false
    },
    permits(source: Revision, position: Vector3, reach: number) {
      if (
        blocked ||
        source !== base ||
        latest !== useScene.document.revision() ||
        isLiveFrameHeld()
      )
        return false
      for (const { x, z, nx, nz, depth } of strips.values()) {
        if (!(Math.abs((position.x - x) * nx + (position.z - z) * nz) > depth + reach)) return false
      }
      return true
    },
  }
}
