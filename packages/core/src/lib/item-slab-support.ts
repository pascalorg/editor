import type { SlabNode } from '../schema'
import { getSlabSlopePlane, hasSlabSlope, sampleSlabSlopePlane } from '../systems/slab/slab-slope'
import { pointInPolygon, SUPPORT_ELEVATION_EPSILON } from '../systems/slab/slab-support'
import { itemOverlapsPolygon } from './item-polygon-overlap'
import { planFootprintCorners } from './plan-footprint'
import { intersection } from './polygon-boolean'

type Footprint = {
  position: [number, number, number]
  dimensions: [number, number, number]
  rotation: [number, number, number]
}

export function pointInSolidSlab(
  px: number,
  pz: number,
  outer: [number, number][],
  holes: SlabNode['holes'],
): boolean {
  if (outer.length < 3 || !pointInPolygon(px, pz, outer)) return false
  return !(holes ?? []).some((hole) => hole.length >= 3 && pointInPolygon(px, pz, hole))
}

export function slabSupportsItemFootprint(
  slab: SlabNode,
  footprint: Footprint,
  renderedPolygon: [number, number][],
): boolean {
  const { position, dimensions, rotation } = footprint
  return (
    slab.polygon.length >= 3 &&
    itemOverlapsPolygon(position, dimensions, rotation, renderedPolygon, 0.01) &&
    !(slab.holes ?? []).some(
      (hole) => hole.length >= 3 && pointInPolygon(position[0], position[2], hole),
    )
  )
}

/**
 * Walking-surface support elevation of `slab` for `footprint`.
 * When the footprint origin `(px, pz)` lies inside the solid slab, samples the
 * plane at `(px, pz)`. When `(px, pz)` lies outside the solid slab (overhanging
 * a ramp toe, side, or notch), returns the highest walking-surface elevation
 * across the actual solid contact region so uphill footprint edges never clip
 * into a ramp toe and off-polygon origins never extrapolate phantom heights.
 */
export function getSlabSupportElevationForFootprint(
  slab: SlabNode,
  footprint: Footprint,
  renderedPolygon?: [number, number][],
): number {
  const plane = getSlabSlopePlane(slab)
  const [px, , pz] = footprint.position
  const originElevation = sampleSlabSlopePlane(plane, px, pz)
  if (!plane.sloped) return originElevation
  const outer = renderedPolygon && renderedPolygon.length >= 3 ? renderedPolygon : slab.polygon
  if (outer.length < 3 || pointInSolidSlab(px, pz, outer, slab.holes)) {
    return originElevation
  }
  const corners = planFootprintCorners(
    footprint.position,
    footprint.dimensions,
    footprint.rotation[1],
  )
  const solidSlab = {
    outer,
    holes: (slab.holes ?? []).filter((hole) => hole.length >= 3),
  }
  const contact = intersection(corners, solidSlab)
  let maxElevation = Number.NEGATIVE_INFINITY
  for (const poly of contact) {
    for (const [vx, vz] of poly.outer) {
      const elev = sampleSlabSlopePlane(plane, vx, vz)
      if (elev > maxElevation) maxElevation = elev
    }
  }
  return Number.isFinite(maxElevation) ? maxElevation : originElevation
}

/**
 * Lowest walking-surface elevation of `slab` across the solid contact region
 * (item plan footprint intersected with the slab's outer polygon minus holes).
 * Unsupported overhanging corners or vertices over holes are excluded.
 */
export function getSlabMinElevationForFootprint(
  slab: SlabNode,
  footprint: Footprint,
  renderedPolygon?: [number, number][],
): number {
  const plane = getSlabSlopePlane(slab)
  const [px, , pz] = footprint.position
  const originElevation = sampleSlabSlopePlane(plane, px, pz)
  if (!plane.sloped) return originElevation
  const outer = renderedPolygon && renderedPolygon.length >= 3 ? renderedPolygon : slab.polygon
  if (outer.length < 3) return originElevation
  const corners = planFootprintCorners(
    footprint.position,
    footprint.dimensions,
    footprint.rotation[1],
  )
  const solidSlab = {
    outer,
    holes: (slab.holes ?? []).filter((hole) => hole.length >= 3),
  }
  const contact = intersection(corners, solidSlab)
  let minElevation = Number.POSITIVE_INFINITY
  for (const poly of contact) {
    for (const [vx, vz] of poly.outer) {
      const elev = sampleSlabSlopePlane(plane, vx, vz)
      if (elev < minElevation) minElevation = elev
    }
  }
  return Number.isFinite(minElevation) ? minElevation : originElevation
}

/** Rendered polygon of `slab` (with wall/sibling expansion), or `slab.polygon` if none. */
export type SlabPolygonResolver = (slab: SlabNode) => [number, number][]

export type SlabSupportOptions = {
  preferredSlabId?: string | null
  /** Pointer-hit elevation cap: skip slabs strictly above this height + epsilon. */
  maxElevation?: number | null
}

/**
 * Returns whether `slab` is filtered out as a crown nick for `footprint`
 * relative to `allSlabs` (the footprint origin sits on another solid slab
 * strictly below `slab`'s minimum solid-contact elevation).
 */
export function isSlabCrownNickedForFootprint(
  slab: SlabNode,
  allSlabs: Iterable<SlabNode>,
  footprint: Footprint,
  getPolygon: SlabPolygonResolver,
): boolean {
  if (!hasSlabSlope(slab)) return false
  const renderedPolygon = getPolygon(slab)
  const [px, , pz] = footprint.position
  if (pointInSolidSlab(px, pz, renderedPolygon, slab.holes)) return false
  let originFloorElevation = Number.NEGATIVE_INFINITY
  for (const other of allSlabs) {
    if (other.id === slab.id) continue
    const otherPolygon = getPolygon(other)
    if (!slabSupportsItemFootprint(other, footprint, otherPolygon)) continue
    if (!pointInSolidSlab(px, pz, otherPolygon, other.holes)) continue
    const otherElevation = getSlabSupportElevationForFootprint(other, footprint, otherPolygon)
    if (otherElevation > originFloorElevation) originFloorElevation = otherElevation
  }
  return (
    originFloorElevation !== Number.NEGATIVE_INFINITY &&
    getSlabMinElevationForFootprint(slab, footprint, renderedPolygon) >
      originFloorElevation + SUPPORT_ELEVATION_EPSILON
  )
}

/** Rendered polygons may come from the placement cache or a headless scene snapshot. */
export function selectSlabSupportForItem(
  slabs: Iterable<SlabNode>,
  footprint: Footprint,
  getPolygon: SlabPolygonResolver,
  options: SlabSupportOptions = {},
): SlabNode | undefined {
  const { maxElevation, preferredSlabId } = options
  if (maxElevation == null && preferredSlabId === 'ground') return undefined

  const [px, , pz] = footprint.position
  const candidates: Array<{
    slab: SlabNode
    renderedPolygon: [number, number][]
    elevation: number
    containsOrigin: boolean
  }> = []
  let originFloorElevation = Number.NEGATIVE_INFINITY

  for (const slab of slabs) {
    const renderedPolygon = getPolygon(slab)
    if (!slabSupportsItemFootprint(slab, footprint, renderedPolygon)) continue
    if (
      maxElevation != null &&
      getSlabMinElevationForFootprint(slab, footprint, renderedPolygon) >
        maxElevation + SUPPORT_ELEVATION_EPSILON
    ) {
      continue
    }
    const containsOrigin = pointInSolidSlab(px, pz, renderedPolygon, slab.holes)
    const elevation = getSlabSupportElevationForFootprint(slab, footprint, renderedPolygon)
    if (containsOrigin && elevation > originFloorElevation) {
      originFloorElevation = elevation
    }
    candidates.push({ slab, renderedPolygon, elevation, containsOrigin })
  }

  let highest: SlabNode | undefined
  let highestElevation = Number.NEGATIVE_INFINITY
  let preferred: SlabNode | undefined
  let prefersBase = false
  let covering: SlabNode | undefined
  let coveringElevation = Number.NEGATIVE_INFINITY

  for (const { slab, renderedPolygon, elevation, containsOrigin } of candidates) {
    if (
      originFloorElevation !== Number.NEGATIVE_INFINITY &&
      hasSlabSlope(slab) &&
      !containsOrigin &&
      getSlabMinElevationForFootprint(slab, footprint, renderedPolygon) >
        originFloorElevation + SUPPORT_ELEVATION_EPSILON
    ) {
      continue
    }
    if (slab.id === preferredSlabId) {
      preferred = slab
      if (slab.plateRole === 'base') prefersBase = true
    }
    if (!highest || elevation > highestElevation) {
      highest = slab
      highestElevation = elevation
    }
    if (slab.plateRole === 'platform' && (!covering || elevation > coveringElevation)) {
      covering = slab
      coveringElevation = elevation
    }
  }

  if (maxElevation == null) {
    if (prefersBase && covering) return covering
    if (preferred) return preferred
  }
  return highest
}
