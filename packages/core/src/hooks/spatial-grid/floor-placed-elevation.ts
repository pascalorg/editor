import { floorConstructionLift } from '../../lib/floor-construction-lift'
import { floorFinishTopAt } from '../../lib/floor-script'
import { pointInSolidSlab } from '../../lib/item-slab-support'
import { levelBaseElevationAt } from '../../lib/terrain-support'
import { capabilityOf } from '../../registry/registry'
import type {
  FloorPlacedFootprint,
  FloorPlacedFootprintContext,
  FloorPlacedFootprintsResolver,
} from '../../registry/types'
import type { AnyNode, AnyNodeId } from '../../schema'
import { isNativeSlab } from '../../schema/element-base-kinds'
import { hasSlabSlope } from '../../systems/slab/slab-slope'
import { getFloorPlacedFootprints } from './floor-placed-footprints'

export { getFloorPlacedFootprints } from './floor-placed-footprints'

import { activeSpatialGrid } from './spatial-grid-manager'

export { GROUND_SUPPORT_ID } from './support-host-id'

import { GROUND_SUPPORT_ID } from './support-host-id'

/**
 * Sentinel `supportSlabId` meaning "hosted by the level base (ground)".
 * Persisted when a pointer-capped commit elects the ground while one or
 * more slabs (e.g. an elevated deck) still overlap the footprint above the
 * cap — without it, the uncapped per-frame election would lift the
 * committed node back onto the deck.
 */
export type FloorPlacedElevationArgs = {
  node: AnyNode
  nodes: Record<string, AnyNode>
  position: [number, number, number]
  rotation?: unknown
  levelId?: string | null
  /**
   * Pointer-decided support cap (level-local Y): only slabs whose walking
   * surface sits at or below `maxElevation + SUPPORT_ELEVATION_EPSILON`
   * may be elected, and the persisted `supportSlabId` is bypassed — during
   * a drag the pointer, not the stored host, decides the target surface.
   * Omit (or pass null) for the uncapped committed-read behavior.
   */
  maxElevation?: number | null
}

function finiteSlabElevation(elevation: number): number {
  return Number.isFinite(elevation) ? elevation : 0
}

function withPositionAndRotation({
  node,
  position,
  rotation,
}: Pick<FloorPlacedElevationArgs, 'node' | 'position' | 'rotation'>): AnyNode {
  return {
    ...(node as Record<string, unknown>),
    position,
    ...(rotation !== undefined ? { rotation } : {}),
  } as AnyNode
}

export function getFloorPlacedElevation({
  node,
  nodes,
  position,
  rotation,
  levelId,
  maxElevation,
}: FloorPlacedElevationArgs): number {
  const floorPlaced = capabilityOf(node, 'floorPlaced')
  if (!floorPlaced) return 0

  const effectiveNode = withPositionAndRotation({ node, position, rotation })
  if (floorPlaced.applies && !floorPlaced.applies(effectiveNode)) return 0

  const parentId = (effectiveNode as { parentId?: AnyNodeId | null }).parentId ?? null
  const parent = parentId ? nodes[parentId] : null
  if (parentId && !parent) return 0
  if (parent && parent.type !== 'level') return 0
  if (!parent && !levelId) return 0

  const resolvedLevelId = parent?.id ?? levelId
  if (!resolvedLevelId) return 0

  const footprints = getFloorPlacedFootprints(floorPlaced, effectiveNode, { nodes })

  /**
   * What "the level base" evaluates to: the sculpted ground under this node, or 0
   * when the scene has no terrain / this storey is not at grade.
   *
   * Sampled once at the node's own XZ — not per footprint, and not averaged over
   * the footprint. One sample per node is what keeps a row of columns individually
   * correct on a slope while a composite node (a cabinet run, an L-shaped desk)
   * stays rigid instead of shearing across its own parts. Kinds that need a level
   * pad (stairs, a building's ground slab) get one by flattening the terrain under
   * them, which is a scene edit and therefore visible and undoable — not by
   * silently disagreeing with the ground here.
   *
   * Deliberately called only where level-base support is asserted. The six
   * `0`-returns above mean "do not touch this node's Y" — an attached item, a
   * non-`level` parent, a broken graph — and lifting those would pull wall sconces
   * and cabinet interiors off their hosts.
   */
  let groundLiftCache: number | null = null
  const groundLift = (): number => {
    groundLiftCache ??=
      levelBaseElevationAt(nodes, resolvedLevelId, position[0], position[2]) +
      floorConstructionLift(nodes, effectiveNode)
    return groundLiftCache
  }

  // A floor a room's script built (planks, tiles) is the walking surface on its plate: what stands
  // there stands on the build's top, not inside it.
  const onFloor = (slabId: string, elevation: number, at: [number, number, number]) =>
    finiteSlabElevation(floorFinishTopAt(nodes, resolvedLevelId, slabId, at[0], at[2]) ?? elevation)

  // A persisted support host pins the elevation while it still exists and
  // overlaps a footprint — deterministic across stacked slabs. Across
  // multi-footprint nodes (cabinet runs, multi-flight stairs) on a sloped or
  // platform-covered host, the node rests on the highest pinned footprint so
  // uphill parts never clip into the ramp. A stale host (deleted or reshaped
  // away) silently falls through to the election below; this per-frame read
  // path never writes the field. Skipped entirely under a pointer cap: the
  // cursor, not the stored host, decides the target surface during a drag.
  const supportSlabId = (effectiveNode as { supportSlabId?: string | null }).supportSlabId
  if (maxElevation == null && supportSlabId) {
    if (supportSlabId === GROUND_SUPPORT_ID) return groundLift()
    const host = nodes[supportSlabId]
    const effectiveHost =
      footprints.length > 1
        ? (activeSpatialGrid().getEffectiveSlabById(resolvedLevelId, supportSlabId) ?? host)
        : host
    const hostRenderedPoly =
      isNativeSlab(effectiveHost) && hasSlabSlope(effectiveHost) && footprints.length > 1
        ? activeSpatialGrid().getRenderedSlabPolygonById(resolvedLevelId, supportSlabId)
        : undefined
    let pinnedOriginCap: number | undefined
    if (isNativeSlab(effectiveHost) && hasSlabSlope(effectiveHost) && hostRenderedPoly) {
      let originMax = Number.NEGATIVE_INFINITY
      for (const footprint of footprints) {
        const sampleAt = footprint.position ?? position
        if (!pointInSolidSlab(sampleAt[0], sampleAt[2], hostRenderedPoly, effectiveHost.holes)) {
          continue
        }
        const hosted = activeSpatialGrid().getHostSlabElevationForFootprint(
          resolvedLevelId,
          supportSlabId,
          sampleAt,
          footprint.dimensions,
          footprint.rotation,
        )
        if (hosted !== null && hosted > originMax) originMax = hosted
      }
      if (originMax !== Number.NEGATIVE_INFINITY) pinnedOriginCap = originMax
    }
    let pinned = Number.NEGATIVE_INFINITY
    for (const footprint of footprints) {
      const sampleAt = footprint.position ?? position
      if (isNativeSlab(host) && host.parentId === resolvedLevelId && host.plateRole === 'base') {
        let covered = false
        for (const candidate of activeSpatialGrid().getSupportCandidatesForFootprint(
          resolvedLevelId,
          sampleAt,
          footprint.dimensions,
          footprint.rotation,
        )) {
          const candidateNode = nodes[candidate.slabId]
          if (isNativeSlab(candidateNode) && candidateNode.plateRole === 'platform') {
            covered = true
            const elevation = onFloor(candidate.slabId, candidate.elevation, sampleAt)
            if (elevation > pinned) pinned = elevation
          }
        }
        if (covered) continue
      }
      const hosted = activeSpatialGrid().getHostSlabElevationForFootprint(
        resolvedLevelId,
        supportSlabId,
        sampleAt,
        footprint.dimensions,
        footprint.rotation,
        pinnedOriginCap,
      )
      if (hosted !== null) {
        const elevation = onFloor(supportSlabId, hosted, sampleAt)
        if (elevation > pinned) pinned = elevation
      }
    }
    if (pinned !== Number.NEGATIVE_INFINITY) return pinned
  }

  // Per footprint the support is its winning slab, or the level base when no slab
  // overlaps it; the node rests on the highest of them. The *slab id* is what says
  // which of the two it is — `getSlabSupportForItem` reports a no-winner election
  // as elevation 0, and terrain makes that ambiguous: a slab flush with the storey
  // base and bare ground both read as 0, and only the second follows a hillside.
  //
  // Electing the base per footprint rather than as a whole-node fallback is what
  // keeps this identical on flat ground, where `groundLift()` is 0: a composite node
  // straddling a recessed slab and bare floor still rests on the floor rather than
  // sinking into the recess.
  const acceptedSlopedHosts =
    maxElevation != null && footprints.length > 1 ? new Set<string>() : null
  const unpinnedSupports = footprints.map((footprint) => {
    const sampleAt = footprint.position ?? position
    const support = activeSpatialGrid().getSlabSupportForItem(
      resolvedLevelId,
      sampleAt,
      footprint.dimensions,
      footprint.rotation,
      maxElevation,
    )
    if (acceptedSlopedHosts && support.slabId) {
      const slabNode = activeSpatialGrid().getEffectiveSlabById(resolvedLevelId, support.slabId)
      if (slabNode && hasSlabSlope(slabNode)) {
        acceptedSlopedHosts.add(support.slabId)
      }
    }
    return { footprint, sampleAt, support }
  })

  let elected = Number.NEGATIVE_INFINITY
  for (const { footprint, sampleAt, support } of unpinnedSupports) {
    let elevation =
      support.slabId === null ? groundLift() : onFloor(support.slabId, support.elevation, sampleAt)
    if (acceptedSlopedHosts && acceptedSlopedHosts.size > 0) {
      for (const slopedHostId of acceptedSlopedHosts) {
        const hosted = activeSpatialGrid().getHostSlabElevationForFootprint(
          resolvedLevelId,
          slopedHostId,
          sampleAt,
          footprint.dimensions,
          footprint.rotation,
          maxElevation,
        )
        if (hosted !== null) {
          const hostedElevation = onFloor(slopedHostId, hosted, sampleAt)
          if (hostedElevation > elevation) elevation = hostedElevation
        }
      }
    }
    if (elevation > elected) {
      elected = elevation
    }
  }

  // A kind with no footprint at all still rests on the ground.
  return elected === Number.NEGATIVE_INFINITY ? groundLift() : elected
}

export function getFloorStackedPosition(args: FloorPlacedElevationArgs): [number, number, number] {
  const [x, y, z] = args.position
  if ('surfaceBinding' in args.node && args.node.surfaceBinding) return [x, y, z]
  return [x, y + getFloorPlacedElevation(args), z]
}

export type { FloorPlacedFootprint, FloorPlacedFootprintContext, FloorPlacedFootprintsResolver }
