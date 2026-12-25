import { getFloorPlacedFootprints } from '../hooks/spatial-grid/floor-placed-footprints'
import { GROUND_SUPPORT_ID } from '../hooks/spatial-grid/support-host-id'
import type { ProceduralItemNode } from '../procedural-items/node'
import { proceduralFootprint } from '../procedural-items/node-frames'
import { nodeRegistry } from '../registry/registry'
import type { FloorPlacedFootprint } from '../registry/types'
import { queryNodes, queryWalls } from '../runtime/node-queries'
import { type AnyNode, getScaledDimensions, type SlabNode, type WallNode } from '../schema'
import { isNativeSlab, isNativeStair } from '../schema/element-base-kinds'
import { getStairFloorPlacedFootprints } from '../systems/stair/stair-floor-footprints'
import { selectSlabSupportForItem, slabSupportsItemFootprint } from './item-slab-support'
import { comparePlaces } from './level-footprints'
import { planFootprintCorners } from './plan-footprint'
import { area, intersection } from './polygon-boolean'
import { getRenderableSlabPolygon } from './slab-polygon'

type Nodes = Readonly<Record<string, AnyNode>>

export type PositionedIntent = AnyNode & {
  position: [number, number, number]
  rotation: number | [number, number, number]
  supportSlabId?: string
}

export function isFloorPlacedIntent(node: AnyNode): node is PositionedIntent {
  if (!('position' in node) || !Array.isArray(node.position)) return false
  const definition = nodeRegistry.forNode(node)
  if (definition) {
    const capability = definition.capabilities?.floorPlaced
    return !!capability && (!capability.applies || capability.applies(node))
  }
  // Headless authorities do not load renderer definitions.
  if (node.type === 'item') return !node.asset.attachTo
  if (node.type === 'procedural-item')
    return !(node as unknown as ProceduralItemNode).recipe.mounting
  if (node.type === 'duct-terminal') return node.mount === 'floor'
  return [
    'cabinet',
    'cabinet-module',
    'shelf',
    'stair',
    'column',
    'block',
    'spawn',
    'hvac-equipment',
  ].includes(node.type)
}

/**
 * On which floors of a storey a thing stands: those the editor would put it on
 * (`selectSlabSupportForItem`), by how its footprint lies over them.
 */
export function floorSupport(
  nodes: Nodes,
  levelId: string | null,
  /** The floors of the storey, where they are not those of `nodes`. */
  floors?: readonly SlabNode[],
) {
  const slabs =
    floors ?? queryNodes(nodes, { type: 'slab', parentId: levelId as never }).filter(isNativeSlab)
  const walls = queryWalls(nodes, levelId as never) as WallNode[]
  const outlines = new Map<SlabNode, [number, number][]>()
  const outlineOf = (slab: SlabNode) => {
    let outline = outlines.get(slab)
    if (!outline) {
      const siblingSlabs = slabs.filter((n) => n.id !== slab.id)
      outline = getRenderableSlabPolygon(slab, { walls, siblingSlabs })
      outlines.set(slab, outline)
    }
    return outline
  }
  const footprintsOf = (node: PositionedIntent) => {
    const capability = nodeRegistry.forNode(node)?.capabilities?.floorPlaced
    const rotation: [number, number, number] = Array.isArray(node.rotation)
      ? node.rotation
      : [0, node.rotation, 0]
    const dimensions: [number, number, number] =
      node.type === 'item'
        ? getScaledDimensions(node)
        : [
            'width' in node && typeof node.width === 'number' ? node.width : 0.6,
            1,
            'depth' in node && typeof node.depth === 'number' ? node.depth : 0.6,
          ]
    const footprints: FloorPlacedFootprint[] = capability
      ? getFloorPlacedFootprints(capability, node, { nodes })
      : isNativeStair(node)
        ? getStairFloorPlacedFootprints(node, nodes)
        : node.type === 'procedural-item'
          ? [proceduralFootprint(node as unknown as ProceduralItemNode)]
          : [{ dimensions, rotation }]
    return footprints.map((box) => ({ ...box, position: box.position ?? node.position }))
  }
  /** Whether this floor, or part of one, holds it. */
  const holds = (slab: SlabNode, node: PositionedIntent) =>
    footprintsOf(node).some((box) => slabSupportsItemFootprint(slab, box, outlineOf(slab)))
  /** The floor it stands on and any other as high it lies on: the one it names first, then most of it. */
  const under = (node: PositionedIntent): SlabNode[] => {
    if (node.supportSlabId === GROUND_SUPPORT_ID) return []
    const boxes = footprintsOf(node)
    const named = slabs.find(({ id }) => id === node.supportSlabId)
    const own =
      named && boxes.find((box) => slabSupportsItemFootprint(named, box, outlineOf(named)))
    const top = (own ? [own] : boxes)
      .flatMap(
        (box) =>
          selectSlabSupportForItem(slabs, box, outlineOf, {
            preferredSlabId: node.supportSlabId,
          }) ?? [],
      )
      .reduce<SlabNode | undefined>(
        (best, slab) => (best && best.elevation >= slab.elevation ? best : slab),
        undefined,
      )
    if (!top) return []
    const share = (slab: SlabNode) =>
      boxes.reduce(
        (sum, { position, dimensions, rotation }) =>
          sum +
          area(
            intersection(planFootprintCorners(position, dimensions, rotation[1]), {
              outer: slab.polygon,
              holes: slab.holes,
            }),
          ),
        0,
      )
    const level = slabs.filter((slab) => slab.elevation === top.elevation && holds(slab, node))
    return level.length < 2
      ? level
      : level
          .map((slab) => ({ slab, share: share(slab) }))
          .sort(
            (a, b) =>
              Number(b.slab === named) - Number(a.slab === named) ||
              b.share - a.share ||
              comparePlaces(a.slab.polygon, b.slab.polygon),
          )
          .map(({ slab }) => slab)
  }
  return { holds, under }
}

export const electedIntentPlate = (nodes: Nodes, node: PositionedIntent): SlabNode | undefined =>
  floorSupport(nodes, node.parentId).under(node)[0]
