import { getFloorPlacedFootprints } from '../hooks/spatial-grid/floor-placed-footprints'
import { GROUND_SUPPORT_ID } from '../hooks/spatial-grid/support-host-id'
import { elementParamSchema } from '../intent/parameters'
import { capabilityOf } from '../registry/registry'
import type { FloorPlacedFootprint } from '../registry/types'
import { queryNodes, queryWalls } from '../runtime/node-queries'
import type { AnyNode, SlabNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { isGeneralElement } from '../schema/element-classes'
import { hasSlabSlope } from '../systems/slab/slab-slope'
import { SUPPORT_ELEVATION_EPSILON } from '../systems/slab/slab-support'
import {
  getSlabSupportElevationForFootprint,
  isSlabCrownNickedForFootprint,
  pointInSolidSlab,
  selectSlabSupportForItem,
  slabSupportsItemFootprint,
} from './item-slab-support'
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
  const placement = capabilityOf(node, 'floorPlaced')
  return !!placement && (!placement.applies || placement.applies(node))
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
    floors ??
    queryNodes(nodes, { type: 'slab', parentId: levelId as never }).filter((n) => isNativeSlab(n))
  const walls = queryWalls(nodes, levelId)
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
  /** Whether this floor, or part of one, holds it. */
  const holds = (slab: SlabNode, node: PositionedIntent) =>
    standingFootprints(node, nodes).some((box) =>
      slabSupportsItemFootprint(slab, box, outlineOf(slab)),
    )
  /** The floor it stands on and any other as high it lies on: the one it names first, then most of it. */
  const under = (node: PositionedIntent): SlabNode[] => {
    if (node.supportSlabId === GROUND_SUPPORT_ID) return []
    const boxes = standingFootprints(node, nodes)
    const named = slabs.find(({ id }) => id === node.supportSlabId)
    let pinnedOriginCap: number | undefined
    if (named && hasSlabSlope(named) && boxes.length > 1) {
      const namedOutline = outlineOf(named)
      let originMax = Number.NEGATIVE_INFINITY
      for (const box of boxes) {
        if (!pointInSolidSlab(box.position[0], box.position[2], namedOutline, named.holes)) continue
        const elev = getSlabSupportElevationForFootprint(named, box, namedOutline)
        if (elev > originMax) originMax = elev
      }
      if (originMax !== Number.NEGATIVE_INFINITY) pinnedOriginCap = originMax
    }
    const elected = boxes.flatMap((box) => {
      const slab = selectSlabSupportForItem(slabs, box, outlineOf, {
        preferredSlabId: node.supportSlabId,
        originFloorCap: pinnedOriginCap,
      })
      return slab
        ? [
            {
              box,
              slab,
              elevation: getSlabSupportElevationForFootprint(slab, box, outlineOf(slab)),
            },
          ]
        : []
    })
    const pinnedEntries = named
      ? elected.filter(
          (entry) =>
            entry.slab.id === named.id ||
            (named.plateRole === 'base' && entry.slab.plateRole === 'platform'),
        )
      : []
    const topEntry = (pinnedEntries.length > 0 ? pinnedEntries : elected).reduce<
      { box: (typeof boxes)[number]; slab: SlabNode; elevation: number } | undefined
    >((best, entry) => (best && best.elevation >= entry.elevation ? best : entry), undefined)
    const top = topEntry?.slab
    if (!top || !topEntry) return []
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
    const eligibleAtTop = (slab: SlabNode) =>
      boxes.some((box) => {
        const polygon = outlineOf(slab)
        if (!slabSupportsItemFootprint(slab, box, polygon)) return false
        if (isSlabCrownNickedForFootprint(slab, slabs, box, outlineOf, pinnedOriginCap))
          return false
        const elevation = getSlabSupportElevationForFootprint(slab, box, polygon)
        return Math.abs(elevation - topEntry.elevation) <= SUPPORT_ELEVATION_EPSILON
      })
    const level = slabs.filter((slab) => eligibleAtTop(slab))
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

export function standingFootprints(node: PositionedIntent, nodes: Nodes) {
  const capability = capabilityOf(node, 'floorPlaced')
  const footprints: FloorPlacedFootprint[] = capability
    ? getFloorPlacedFootprints(capability, node, { nodes })
    : [
        {
          dimensions: [
            'width' in node && typeof node.width === 'number' ? node.width : 0.6,
            1,
            'depth' in node && typeof node.depth === 'number' ? node.depth : 0.6,
          ],
          rotation: Array.isArray(node.rotation) ? node.rotation : [0, node.rotation, 0],
        },
      ]
  if (!capability && isGeneralElement(node)) {
    const target = node.typeId ? nodes[node.typeId] : undefined
    const definition = target?.type === 'element-type' ? target : undefined
    for (const spec of elementParamSchema(
      definition,
      node.shapeSource ?? definition?.shapeSource,
    )) {
      const length = node.params[spec.id] ?? definition?.params[spec.id] ?? spec.default
      if (typeof length === 'number' && (spec.axis === 'x' || spec.axis === 'z'))
        footprints[0]!.dimensions[spec.axis === 'x' ? 0 : 2] = length
    }
  }
  return footprints.map((box) => ({ ...box, position: box.position ?? node.position }))
}
