import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, SlabNode } from '../schema'
import { isNativeWall, nativeRecord } from '../schema/element-base-kinds'
import { getScaledDimensions } from '../schema/nodes/item'
import { isOpeningSurface } from '../systems/automatic-openings'
import { liftedManualSlab } from './floor-construction-lift'
import { selectSlabSupportForItem } from './item-slab-support'
import { getRenderableSlabPolygon, slabPolygonContextForLevel } from './slab-polygon'

export function isCutterName(name: string): boolean {
  return name === 'cutout' || name === 'cut:wall' || name === 'cut:ceiling' || name === 'cut:slab'
}

/** A cutter can only remove its object's host, never an overlapping neighbour. */
export function resolveCutterHost(
  node: AnyNode,
  name: string,
  nodes: Readonly<Record<string, AnyNode>>,
): AnyNode | undefined {
  if (!isCutterName(name)) return
  const parentId = node.parentId ?? ('wallId' in node ? node.wallId : undefined)
  const parent = parentId ? nodes[parentId] : undefined
  const level = parent?.type === 'level' ? parent : undefined
  let host: AnyNode | undefined
  if (isNativeWall(parent) || isOpeningSurface(parent)) {
    host = parent
  } else if (node.type === 'item' && !node.asset.attachTo && level) {
    if (node.supportSlabId === 'ground') return
    const context = slabPolygonContextForLevel(level, (id) => nodes[id])
    const slabs = queryNodes<SlabNode>(nodes, { type: 'slab', parentId: level.id })
      .filter(nativeRecord)
      .map((slab) => liftedManualSlab(nodes, slab))
    host = selectSlabSupportForItem(
      slabs,
      { position: node.position, dimensions: getScaledDimensions(node), rotation: node.rotation },
      (slab) => getRenderableSlabPolygon(slab, context),
      { preferredSlabId: node.supportSlabId },
    )
  }
  if (name !== 'cutout' && host?.type !== name.slice(4)) return
  return host
}
