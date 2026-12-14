import { doorStandsUnderWallTop } from '@pascal-app/core/building'
import { type AnyNode, type AnyNodeId, DoorNode, type WallNode } from '@pascal-app/core/schema'
import type { Patch } from '../bridge/scene-bridge'
import { PatchRefusedError, registerPatchGuard } from './patch-guards'

type Nodes = Readonly<Record<string, AnyNode>>

/** Whether a door stands under its wall's top in `nodes`, read id by id; off a wall it does. */
function stands(door: AnyNode | undefined, nodes: Nodes) {
  const parsed = DoorNode.safeParse(door)
  if (!parsed.success) return true
  const wall = parsed.data.parentId ? nodes[parsed.data.parentId] : undefined
  return wall?.type !== 'wall' || doorStandsUnderWallTop(wall as WallNode, parsed.data, nodes)
}

/**
 * The wall-top rule the door panel keeps, for patches: a door whose leaves carry parts over its
 * cutout (an operator box, or on the wall face the leaves lapping the head and their rail) is
 * refused where the patch leaves it above its wall's top, unless it already stood there. A door
 * the patch creates or updates is checked, with the defaults its schema fills in and the parent
 * the create names, and so is every door on a wall the patch updates, or on the walls of a level
 * whose height it changes. Other doors, with nothing over their leaves, keep today's patches. Only
 * those nodes are read.
 */
function doorWallTops(patches: Patch[], scene: Nodes) {
  const written = new Map<string, AnyNode | undefined>()
  const read = (id: string) => (written.has(id) ? written.get(id) : scene[id as AnyNodeId])
  const after = new Proxy({} as Nodes, {
    get: (_, id) => (typeof id === 'string' ? read(id) : undefined),
  })
  // The op each door is checked for: its own, else its wall's, else that wall's level's.
  const doors = new Map<string, { index: number; own: boolean }>()
  const check = (id: string, index: number, own: boolean) => {
    if (own || !doors.has(id)) doors.set(id, { index, own })
  }
  const onWall = (wall: AnyNode | undefined, index: number) => {
    if (wall?.type === 'wall') for (const id of wall.children) check(id, index, false)
  }
  for (const [index, patch] of patches.entries()) {
    if (patch.op === 'create') {
      const node = { ...patch.node, parentId: patch.parentId ?? patch.node.parentId } as AnyNode
      written.set(node.id, node)
      if (node.type === 'door') check(node.id, index, true)
    } else if (patch.op === 'delete') written.set(patch.id, undefined)
    else if (patch.op === 'update') {
      const current = read(patch.id)
      if (!current) continue
      const node = { ...current, ...patch.data } as AnyNode
      written.set(patch.id, node)
      if (node.type === 'door') check(node.id, index, true)
      else if (node.type === 'wall') onWall(node, index)
      else if (node.type === 'level' && 'height' in patch.data)
        for (const id of node.children) onWall(read(id), index)
    }
  }
  for (const [id, { index }] of doors) {
    const door = read(id)
    if (door?.type !== 'door' || stands(door, after)) continue
    // A door that already stood past the top keeps today's patches, as in the panel.
    if (scene[id as AnyNodeId] && !stands(scene[id as AnyNodeId], scene)) continue
    throw new PatchRefusedError(
      'wall_too_low',
      index,
      id,
      `door ${id} would stand above the top of wall ${door.parentId}, with what it carries over its head (the leaves lapping it on the wall face, their rail, an operator box). Lower the door or its overlap, or raise the wall.`,
    )
  }
}

registerPatchGuard({ name: 'door-wall-tops', order: 50, run: doorWallTops })
