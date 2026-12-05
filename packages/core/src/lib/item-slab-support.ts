import type { SlabNode } from '../schema'
import { getSlabSlopePlane, sampleSlabSlopePlane } from '../systems/slab/slab-slope'
import { pointInPolygon, SUPPORT_ELEVATION_EPSILON } from '../systems/slab/slab-support'
import { itemOverlapsPolygon } from './item-polygon-overlap'
import { planFootprintCorners } from './plan-footprint'
import { intersection } from './polygon-boolean'

type Footprint = {
  position: [number, number, number]
  dimensions: [number, number, number]
  rotation: [number, number, number]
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
  let highest: SlabNode | undefined
  let highestElevation = Number.NEGATIVE_INFINITY
  let preferred: SlabNode | undefined
  let covering: SlabNode | undefined
  let coveringElevation = Number.NEGATIVE_INFINITY
  let prefersBase = false

  for (const slab of slabs) {
    if (slab.id === preferredSlabId && slab.plateRole === 'base') prefersBase = true
    const renderedPolygon = getPolygon(slab)
    if (!slabSupportsItemFootprint(slab, footprint, renderedPolygon)) continue
    if (
      maxElevation != null &&
      getSlabMinElevationForFootprint(slab, footprint, renderedPolygon) >
        maxElevation + SUPPORT_ELEVATION_EPSILON
    ) {
      continue
    }
    const elevation = sampleSlabSlopePlane(getSlabSlopePlane(slab), px, pz)
    if (!highest || elevation > highestElevation) {
      highest = slab
      highestElevation = elevation
    }
    if (slab.id === preferredSlabId) preferred = slab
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
