import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, ItemNode, LevelNode, SlabNode } from '../schema'
import { isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import { getScaledDimensions } from '../schema/nodes/item'
import { isOpeningSurface } from '../systems/automatic-openings'
import {
  createBaseLiftLookup,
  createBaseSlabIndex,
  liftedManualSlab,
} from './floor-construction-lift'
import {
  createPreparedSupportSlabIndex,
  type PreparedSupportSlabIndex,
  polygonBounds,
  selectFromPreparedSupportSlabs,
  selectSlabSupportForItem,
} from './item-slab-support'
import {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  slabPolygonContextForLevel,
} from './slab-polygon'
import { slabTerrainHeightAt } from './slab-terrain'

type Nodes = Readonly<Record<string, AnyNode>>

export function isCutterName(name: string): boolean {
  return name === 'cutout' || name === 'cut:wall' || name === 'cut:ceiling' || name === 'cut:slab'
}

function cutterHost(
  node: AnyNode,
  name: string,
  nodes: Nodes,
  floorUnder: (item: ItemNode, level: LevelNode) => SlabNode | undefined,
): AnyNode | undefined {
  if (!isCutterName(name)) return
  const parentId = node.parentId ?? ('wallId' in node ? node.wallId : undefined)
  const parent = parentId ? nodes[parentId] : undefined
  let host: AnyNode | undefined
  if (isNativeWall(parent) || isOpeningSurface(parent)) {
    host = parent
  } else if (node.type === 'item' && !node.asset.attachTo && parent?.type === 'level') {
    if (node.supportSlabId === 'ground') return
    host = floorUnder(node, parent)
  }
  if (name !== 'cutout' && host?.type !== name.slice(4)) return
  return host
}

/** A cutter can only remove its object's host, never an overlapping neighbour. */
export function resolveCutterHost(node: AnyNode, name: string, nodes: Nodes): AnyNode | undefined {
  return cutterHost(node, name, nodes, (item, level) => {
    const context = slabPolygonContextForLevel(level, (id) => nodes[id])
    const slabs = queryNodes(nodes, { type: 'slab', parentId: level.id })
      .filter((slab) => isNativeSlab(slab))
      .map((slab) => liftedManualSlab(nodes, slab))
    return selectSlabSupportForItem(
      slabs,
      { position: item.position, dimensions: getScaledDimensions(item), rotation: item.rotation },
      (slab) => getRenderableSlabPolygon(slab, context),
      {
        preferredSlabId: item.supportSlabId,
        elevationOf: (slab) => slabTerrainHeightAt(slab, nodes, item.position[0], item.position[2]),
      },
    )
  })
}

/**
 * `resolveCutterHost` for a pass over every cutter of a scene that stays as it is meanwhile: each
 * level's slabs are lifted, outlined and indexed once.
 */
export function createCutterHostResolver(
  nodes: Nodes,
  getBaseLift: (base: SlabNode) => number = createBaseLiftLookup(nodes),
): (node: AnyNode, name: string) => AnyNode | undefined {
  const levels = new Map<string, PreparedSupportSlabIndex>()
  const slabsOf = (level: LevelNode) => {
    let index = levels.get(level.id)
    if (!index) {
      const slabs = queryNodes(nodes, { type: 'slab', parentId: level.id }).filter((slab) =>
        isNativeSlab(slab),
      )
      const bases = createBaseSlabIndex(slabs)
      const context = prepareSlabPolygonContext(
        slabPolygonContextForLevel(level, (id) => nodes[id]),
      )
      index = createPreparedSupportSlabIndex(
        slabs.map((original) => {
          const slab = liftedManualSlab(nodes, original, bases, getBaseLift)
          const renderedPolygon = getRenderableSlabPolygon(slab, context)
          return { slab, renderedPolygon, bounds: polygonBounds(renderedPolygon) }
        }),
      )
      levels.set(level.id, index)
    }
    return index
  }
  const floors = new Map<string, SlabNode | undefined>()
  return (node, name) =>
    cutterHost(node, name, nodes, (item, level) => {
      if (!floors.has(item.id))
        floors.set(
          item.id,
          selectFromPreparedSupportSlabs(
            slabsOf(level),
            {
              position: item.position,
              dimensions: getScaledDimensions(item),
              rotation: item.rotation,
              supportSlabId: item.supportSlabId,
            },
            (slab) => slabTerrainHeightAt(slab, nodes, item.position[0], item.position[2]),
          )?.slab,
        )
      return floors.get(item.id)
    })
}
