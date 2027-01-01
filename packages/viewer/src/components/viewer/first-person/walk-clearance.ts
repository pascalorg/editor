import {
  type AnyNode,
  type DocumentCommit,
  findLevelAncestorId,
  nodeRegistry,
  queryNodes,
  type Revision,
  resolveLinkedLevelPrototype,
  useDrawnOverrides,
  useDrawnTerrain,
  useDrawnTransforms,
  useScene,
} from '@pascal-app/core'
import type { Vector3 } from 'three'
import { isColliderVisible } from './collider-nodes'

// The registry may draw a preview at a different pose from the document.
// Include fields, additions and terrain as well as direct drag transforms.
function hasPreview() {
  const { overrides, added } = useDrawnOverrides.getState()
  const { strokes, remoteStrokes } = useDrawnTerrain.getState()
  return Boolean(
    overrides.size ||
      added.size ||
      useDrawnTransforms.getState().transforms.size ||
      strokes.size ||
      remoteStrokes.size,
  )
}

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
    patch.pluginInstallState ||
    patch.collectionChanges?.length ||
    patch.childOrders?.length ||
    patch.rootNodeIds ||
    before.removeFields?.length ||
    update.removeFields?.length ||
    Object.keys(update.data).some((key) => key !== 'position')
  )
    return
  const doc = useScene.document
  const node = doc.get(update.id)
  if (!node || hasPreview() || !('position' in before.data)) return
  const resolve = nodeRegistry.forNode(node)?.walkCollisionStrip
  if (!resolve) return
  const nodes = doc.snapshot().nodes
  const levelId = findLevelAncestorId(node.id, nodes)
  if (levelId) {
    // Transformed/mirrored linked levels duplicate the prototype's openings elsewhere in world XZ;
    // conservatively disable single-strip clearance so the full rebuild protects every copy.
    for (const level of queryNodes<Extract<AnyNode, { type: 'level' }>>(nodes, {
      type: 'level',
    })) {
      if (!level.instanceOf || !isColliderVisible(level, nodes)) continue
      const linked = resolveLinkedLevelPrototype(nodes, level)
      if (linked?.prototype.id === levelId) return
    }
  }
  try {
    const strip = resolve(node, before.data.position, nodes)
    return strip ? { ...strip, editedId: update.id } : undefined
  } catch {
    // A plugin must never prevent the full collider rebuild.
    return
  }
}

export function walkClearance() {
  const strips = new Map<string, NonNullable<ReturnType<typeof changedStrip>>>()
  const editedIds = new Set<string>()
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
      editedIds.add(strip.editedId)
      const prior = strips.get(strip.host)
      if (!prior || strip.depth > prior.depth) strips.set(strip.host, strip)
    },
    covers(id: string) {
      return editedIds.has(id) || strips.has(id)
    },
    invalidate() {
      blocked = true
    },
    clear() {
      strips.clear()
      editedIds.clear()
      base = latest = undefined
      blocked = hasPreview()
    },
    permits(source: Revision, position: Vector3, reach: number) {
      if (blocked || source !== base || latest !== useScene.document.revision() || hasPreview())
        return false
      for (const { x, z, nx, nz, depth } of strips.values()) {
        if (!(Math.abs((position.x - x) * nx + (position.z - z) * nz) > depth + reach)) return false
      }
      return true
    },
    // Project only the unsafe component of the actual post-contact velocity.
    // The swept capsule stays on the same side even if one step spans a wall.
    constrain(position: Vector3, velocity: Vector3, radius: number, dt: number) {
      if (!strips.size) return
      const crosses = (strip: NonNullable<ReturnType<typeof changedStrip>>) => {
        const { x, z, nx, nz, depth } = strip
        const distance = (position.x - x) * nx + (position.z - z) * nz
        const speed = velocity.x * nx + velocity.z * nz
        return Math.sign(distance) * (distance + speed * dt) <= depth + radius
      }
      for (const strip of strips.values()) {
        if (!crosses(strip)) continue
        const { nx, nz } = strip
        const speed = velocity.x * nx + velocity.z * nz
        velocity.x -= speed * nx
        velocity.z -= speed * nz
      }
      // Sliding along a second wall could point back through the first one.
      if (strips.size > 1)
        for (const strip of strips.values())
          if (crosses(strip)) {
            velocity.x = velocity.z = 0
            break
          }
    },
  }
}
