import { queryNodes } from '../runtime/node-queries'
import type { AnyNode } from '../schema'
import { hasNativeTrait, isNativeWall } from '../schema/element-base-kinds'
import { getScaledDimensions } from '../schema/nodes/item'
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
  let host: AnyNode | undefined
  if (isNativeWall(parent) || parent?.type === 'ceiling' || hasNativeTrait(parent, 'polygon')) {
    host = parent
  } else if (node.type === 'item' && !node.asset.attachTo && parent?.type === 'level') {
    if (node.supportSlabId === 'ground') return
    const context = slabPolygonContextForLevel(parent, (id) => nodes[id])
    const slabs = queryNodes(nodes, { type: 'slab', parentId: parent.id })
      .filter((node) => hasNativeTrait(node, 'polygon'))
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
