import {
  createBaseLiftLookup,
  createBaseSlabIndex,
  liftedManualSlab,
} from '../lib/floor-construction-lift'
import {
  createPreparedSupportSlabIndex,
  type FloorSupportFootprint,
  type PreparedSupportSlab,
  type PreparedSupportSlabIndex,
  polygonBounds,
  selectFromPreparedSupportSlabs,
} from '../lib/item-slab-support'
import {
  createHostedCutterHoleLookup,
  type HostedCutterHoleLookup,
  passRecord,
} from '../lib/object-cuts'
import {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  slabPolygonContextForLevel,
} from '../lib/slab-polygon'
import { slabElevationUnder } from '../lib/slab-terrain'
import {
  type AnyNode,
  getScaledDimensions,
  type ItemNode,
  type LevelNode,
  type SlabNode,
} from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import { queryNodes } from './scene-queries'

/** Minimum non-zero slab elevation or local Y offset (m) considered by double-offset detection. */
const MIN_SLAB_OFFSET_METERS = 0.05

const round = (value: number) => Math.round(value * 1000) / 1000

export type FloorObjectObservation = {
  type: 'item_slab_double_offset'
  message: string
  itemId: string
  slabId: string
  levelId: string
  positionY: number
  slabElevation: number
  effectiveElevation: number
}

export type PureFloorSupportResult = {
  slab: SlabNode
  elevation: number
}

type SlabReads = {
  nodes: Readonly<Record<string, AnyNode>>
  holes: HostedCutterHoleLookup
  baseLift: (base: SlabNode) => number
}

function slabReads(scene: Readonly<Record<string, AnyNode>>): SlabReads {
  const nodes = passRecord(scene)
  const baseLift = createBaseLiftLookup(nodes)
  return { nodes, holes: createHostedCutterHoleLookup(nodes, baseLift), baseLift }
}

/** A level's shown slabs as they are drawn: lifted, outlined against its walls and cut open. */
function preparedFloorSlabs(
  { nodes, holes, baseLift }: SlabReads,
  level: LevelNode,
): PreparedSupportSlab[] {
  const slabs = queryNodes(nodes, { type: 'slab', parentId: level.id }).filter((slab) =>
    isNativeSlab(slab),
  )
  const shown = slabs.filter((slab) => slab.visible !== false)
  if (shown.length === 0) return []
  const bases = createBaseSlabIndex(slabs)
  const context = prepareSlabPolygonContext(slabPolygonContextForLevel(level, (id) => nodes[id]))
  return shown.map((original) => {
    const lifted = liftedManualSlab(nodes, original, bases, baseLift)
    const cut = holes.hostedCutterHoles(original)
    const slab = cut.length ? { ...lifted, holes: [...lifted.holes, ...cut] } : lifted
    const renderedPolygon = getRenderableSlabPolygon(slab, context)
    return { slab, renderedPolygon, bounds: polygonBounds(renderedPolygon) }
  })
}

/**
 * Pure-graph equivalent of `SpatialGridManager.getSlabSupportForItem`, safe to run anywhere
 * (headless tests, server-side `verify_scene`, and `add_object` receipts) without browser stores.
 */
export function resolvePureFloorSupportSlab(
  nodes: Readonly<Record<string, AnyNode>>,
  level: LevelNode,
  footprint: FloorSupportFootprint,
): PureFloorSupportResult | null {
  return selectFromPreparedSupportSlabs(
    preparedFloorSlabs(slabReads(nodes), level),
    footprint,
    slabElevationUnder(nodes, footprint.position),
  )
}

/**
 * Returns true when `position[1]` on a floor-mounted item appears to duplicate the supporting
 * slab's own elevation (e.g. negative `y` on a recessed/sunken slab, or `y ≈ slab.elevation` on
 * a raised platform/terrace), because Pascal already adds slab elevation automatically.
 */
export function detectSlabDoubleOffset(positionY: number, slabElevation: number): boolean {
  if (!Number.isFinite(positionY) || !Number.isFinite(slabElevation)) return false
  if (
    Math.abs(positionY) <= MIN_SLAB_OFFSET_METERS ||
    Math.abs(slabElevation) <= MIN_SLAB_OFFSET_METERS
  ) {
    return false
  }
  if (positionY * slabElevation <= 0) return false
  const tolerance = Math.abs(slabElevation) * 0.5
  return Math.abs(positionY - slabElevation) <= tolerance
}

export function formatSlabDoubleOffsetHint(args: {
  itemId: string
  itemName?: string
  slabId: string
  positionY: number
  slabElevation: number
}): string {
  const label = args.itemName ?? args.itemId
  const y = round(args.positionY)
  const slabY = round(args.slabElevation)
  const effectiveY = round(args.slabElevation + args.positionY)
  return `Object ${label} (${args.itemId}) has position[1] = ${y} m on slab ${args.slabId} (elevation ${slabY} m): Pascal automatically adds the supporting slab elevation to floor items, so this double-applies the offset to effective y = ${effectiveY} m. Set position[1] = 0 to rest flush on the slab.`
}

/** Pure-graph verify_scene check flagging floor items that double-apply their supporting slab offset. */
export function floorObjectObservations(
  scene: Readonly<Record<string, AnyNode>>,
): FloorObjectObservation[] {
  const candidates = queryNodes<ItemNode>(scene, { type: 'item' }).flatMap((item) => {
    if (
      item.visible === false ||
      item.asset.attachTo ||
      item.transversal ||
      Math.abs(item.position[1]) <= MIN_SLAB_OFFSET_METERS
    )
      return []
    const level = item.parentId ? scene[item.parentId] : undefined
    return level?.type === 'level' && level.visible !== false ? [{ item, level }] : []
  })
  if (candidates.length === 0) return []

  const reads = slabReads(scene)
  const floors = new Map<string, PreparedSupportSlabIndex>()
  const observations: FloorObjectObservation[] = []

  for (const { item, level } of candidates) {
    let floor = floors.get(level.id)
    if (!floor) {
      floor = createPreparedSupportSlabIndex(preparedFloorSlabs(reads, level))
      floors.set(level.id, floor)
    }
    const support = selectFromPreparedSupportSlabs(
      floor,
      {
        position: item.position,
        dimensions: getScaledDimensions(item),
        rotation: item.rotation,
        supportSlabId: item.supportSlabId,
      },
      slabElevationUnder(reads.nodes, item.position),
    )
    if (!support || !detectSlabDoubleOffset(item.position[1], support.elevation)) continue

    observations.push({
      type: 'item_slab_double_offset',
      message: formatSlabDoubleOffsetHint({
        itemId: item.id,
        itemName: item.name,
        slabId: support.slab.id,
        positionY: item.position[1],
        slabElevation: support.elevation,
      }),
      itemId: item.id,
      slabId: support.slab.id,
      levelId: level.id,
      positionY: round(item.position[1]),
      slabElevation: round(support.elevation),
      effectiveElevation: round(support.elevation + item.position[1]),
    })
  }
  return observations
}
