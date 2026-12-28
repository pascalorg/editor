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
  /**
   * Optional origin-floor cap passed only to `shouldIgnoreCompetingOriginSlab`
   * when checking whether a sloped slab is crown-nicked (does not cap candidate
   * eligibility). Used by multi-footprint pinned reads so overhead mezzanines
   * above the node's genuine origin contact cannot mask a lower landing.
   */
  originFloorCap?: number | null
}

/**
 * Whether a competing slab containing a footprint's origin should be ignored
 * as an overhead surface when deciding if a sloped slab is crown-nicked.
 * - Under a pointer cap (`maxElevation != null`), skip slabs lying above the
 *   cap whose top sits at or above the sloped slab's minimum contact height
 *   (so overhead mezzanines cannot mask a lower origin landing, while
 *   intermediate landings strictly below the crown remain visible).
 * - Uncapped, skip slabs strictly above the sloped slab's own contact height.
 */
export function shouldIgnoreCompetingOriginSlab(
  otherMin: number,
  otherElevation: number,
  slabMin: number,
  supportElevation: number,
  maxElevation?: number | null,
): boolean {
  if (maxElevation != null) {
    return (
      otherMin > maxElevation + SUPPORT_ELEVATION_EPSILON &&
      otherElevation >= slabMin - SUPPORT_ELEVATION_EPSILON
    )
  }
  return otherElevation > supportElevation + SUPPORT_ELEVATION_EPSILON
}

/**
 * Derives the highest genuine support elevation on a pinned sloped `host`
 * across a multi-footprint node's footprints so uncapped readers can filter
 * overhead-masked crown nicks without a persisted per-node cap.
 *
 * Pass 1: if any footprint origin lies inside the solid `host`, return the
 * max support elevation across those origin-inside contacts immediately (so
 * overhanging crown nicks never raise the cap, even under near-crown mezzanines).
 * Pass 2: otherwise fall back to overhanging footprints whose highest
 * non-overhead competing origin slab (`otherElevation <= hostMin + epsilon`)
 * does not sit strictly below `hostMin - epsilon`, covering bare-ground
 * overhangs, standalone flush toe floors, and stacked subfloor + flush toe
 * floors; when multiple overhanging contacts pass, revalidate higher contacts
 * against the lowest genuine overhang anchor (`anchorCap`) so narrow crown
 * nicks under near-crown mezzanines cannot raise the cap.
 */
export function getPinnedSlopedOriginCap(
  host: SlabNode,
  footprints: readonly Footprint[],
  getPolygon: SlabPolygonResolver,
  getCompetingSlabs: (footprint: Footprint) => Iterable<SlabNode>,
): number | undefined {
  if (!hasSlabSlope(host) || footprints.length <= 1) return undefined
  const hostPolygon = getPolygon(host)
  let originMax = Number.NEGATIVE_INFINITY
  const overhanging: Footprint[] = []
  for (const footprint of footprints) {
    if (!slabSupportsItemFootprint(host, footprint, hostPolygon)) continue
    const [px, , pz] = footprint.position
    if (pointInSolidSlab(px, pz, hostPolygon, host.holes)) {
      const elevation = getSlabSupportElevationForFootprint(host, footprint, hostPolygon)
      if (elevation > originMax) originMax = elevation
    } else {
      overhanging.push(footprint)
    }
  }
  if (originMax !== Number.NEGATIVE_INFINITY) return originMax
  const validOverhanging: Array<{ footprint: Footprint; elevation: number }> = []
  for (const footprint of overhanging) {
    const [px, , pz] = footprint.position
    const hostMin = getSlabMinElevationForFootprint(host, footprint, hostPolygon)
    let originFloorElevation = Number.NEGATIVE_INFINITY
    for (const other of getCompetingSlabs(footprint)) {
      if (other.id === host.id) continue
      const otherPolygon = getPolygon(other)
      if (!slabSupportsItemFootprint(other, footprint, otherPolygon)) continue
      if (!pointInSolidSlab(px, pz, otherPolygon, other.holes)) continue
      const otherElevation = getSlabSupportElevationForFootprint(other, footprint, otherPolygon)
      if (otherElevation > hostMin + SUPPORT_ELEVATION_EPSILON) continue
      if (otherElevation > originFloorElevation) originFloorElevation = otherElevation
    }
    if (
      originFloorElevation !== Number.NEGATIVE_INFINITY &&
      hostMin > originFloorElevation + SUPPORT_ELEVATION_EPSILON
    ) {
      continue
    }
    validOverhanging.push({
      footprint,
      elevation: getSlabSupportElevationForFootprint(host, footprint, hostPolygon),
    })
  }
  if (validOverhanging.length === 0) return undefined
  if (validOverhanging.length === 1) return validOverhanging[0]!.elevation
  const anchorCap = Math.min(...validOverhanging.map((entry) => entry.elevation))
  for (const { footprint, elevation } of validOverhanging) {
    if (
      isSlabCrownNickedForFootprint(
        host,
        getCompetingSlabs(footprint),
        footprint,
        getPolygon,
        anchorCap,
      )
    ) {
      continue
    }
    if (elevation > originMax) originMax = elevation
  }
  return originMax !== Number.NEGATIVE_INFINITY ? originMax : undefined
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
  maxElevation?: number | null,
): boolean {
  if (!hasSlabSlope(slab)) return false
  const renderedPolygon = getPolygon(slab)
  const [px, , pz] = footprint.position
  if (pointInSolidSlab(px, pz, renderedPolygon, slab.holes)) return false
  const slabMin = getSlabMinElevationForFootprint(slab, footprint, renderedPolygon)
  const supportElevation = getSlabSupportElevationForFootprint(slab, footprint, renderedPolygon)
  let originFloorElevation = Number.NEGATIVE_INFINITY
  for (const other of allSlabs) {
    if (other.id === slab.id) continue
    const otherPolygon = getPolygon(other)
    if (!slabSupportsItemFootprint(other, footprint, otherPolygon)) continue
    if (!pointInSolidSlab(px, pz, otherPolygon, other.holes)) continue
    const otherMin = getSlabMinElevationForFootprint(other, footprint, otherPolygon)
    const otherElevation = getSlabSupportElevationForFootprint(other, footprint, otherPolygon)
    if (
      shouldIgnoreCompetingOriginSlab(
        otherMin,
        otherElevation,
        slabMin,
        supportElevation,
        maxElevation,
      )
    ) {
      continue
    }
    if (otherElevation > originFloorElevation) originFloorElevation = otherElevation
  }
  return (
    originFloorElevation !== Number.NEGATIVE_INFINITY &&
    slabMin > originFloorElevation + SUPPORT_ELEVATION_EPSILON
  )
}

/** Rendered polygons may come from the placement cache or a headless scene snapshot. */
export function selectSlabSupportForItem(
  slabs: Iterable<SlabNode>,
  footprint: Footprint,
  getPolygon: SlabPolygonResolver,
  options: SlabSupportOptions = {},
): SlabNode | undefined {
  const { maxElevation, originFloorCap, preferredSlabId } = options
  if (maxElevation == null && preferredSlabId === 'ground') return undefined

  const [px, , pz] = footprint.position
  const candidates: Array<{
    slab: SlabNode
    renderedPolygon: [number, number][]
    elevation: number
    minElevation: number
    containsOrigin: boolean
  }> = []

  for (const slab of slabs) {
    const renderedPolygon = getPolygon(slab)
    if (!slabSupportsItemFootprint(slab, footprint, renderedPolygon)) continue
    const minElevation = getSlabMinElevationForFootprint(slab, footprint, renderedPolygon)
    if (maxElevation != null && minElevation > maxElevation + SUPPORT_ELEVATION_EPSILON) {
      continue
    }
    const containsOrigin = pointInSolidSlab(px, pz, renderedPolygon, slab.holes)
    const elevation = getSlabSupportElevationForFootprint(slab, footprint, renderedPolygon)
    candidates.push({ slab, renderedPolygon, elevation, minElevation, containsOrigin })
  }

  let highest: SlabNode | undefined
  let highestElevation = Number.NEGATIVE_INFINITY
  let preferred: SlabNode | undefined
  let prefersBase = false
  let covering: SlabNode | undefined
  let coveringElevation = Number.NEGATIVE_INFINITY

  for (const { slab, elevation, minElevation, containsOrigin } of candidates) {
    if (hasSlabSlope(slab) && !containsOrigin) {
      let originFloorElevation = Number.NEGATIVE_INFINITY
      for (const other of candidates) {
        if (!other.containsOrigin || other.slab.id === slab.id) continue
        if (
          shouldIgnoreCompetingOriginSlab(
            other.minElevation,
            other.elevation,
            minElevation,
            elevation,
            originFloorCap ?? maxElevation,
          )
        ) {
          continue
        }
        if (other.elevation > originFloorElevation) originFloorElevation = other.elevation
      }
      if (
        originFloorElevation !== Number.NEGATIVE_INFINITY &&
        minElevation > originFloorElevation + SUPPORT_ELEVATION_EPSILON
      ) {
        continue
      }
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
