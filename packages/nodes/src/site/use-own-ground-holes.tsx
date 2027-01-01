import {
  type AnyNode,
  type AnyNodeId,
  belowGradeFloorY,
  belowGradeFootprints,
  coveredBelowGradeFootprints,
  groundPitFloorY,
  terrainOverFloors,
  useScene,
} from '@pascal-app/core'
import { nodesOfSite, shownLevelOfSite } from '@pascal-app/viewer/geometry'
import { useRef } from 'react'
import { groundPitOpeningRings } from './pit-openings'
import { getRecessedSlabGroundHoles } from './recessed-slab-ground-holes'

type Rings = Array<Array<[number, number]>>

function ringsMatch(a: Rings, b: Rings): boolean {
  return (
    a.length === b.length &&
    a.every(
      (ring, ringIndex) =>
        ring.length === b[ringIndex]?.length &&
        ring.every(
          (point, pointIndex) =>
            point[0] === b[ringIndex]?.[pointIndex]?.[0] &&
            point[1] === b[ringIndex]?.[pointIndex]?.[1],
        ),
    )
  )
}

/** `next`, or the rings kept from before where they are the same: a selector stays stable on them. */
const keep = (next: Rings, kept: Rings): Rings => (ringsMatch(next, kept) ? kept : next)

/**
 * Where the ground meets the levels below grade. `all` says whether the Site has any (the ground
 * materials carry the hole's mask from then on); `shown` is what the hole is cut over under the
 * veil: the level shown and the ones between it and grade, as the level display hides them. While
 * the level shown is not below grade the last such set is kept, so a hole easing shut keeps its
 * shape. `covered` is the part of them under the house itself, whatever level is shown: the ground
 * stands open there (see `holes` of the renderer).
 */
type Buried = {
  all: Rings
  shown: Rings
  openings: Rings
  floorY: number | null
  drawnFloorY: number | null
  covered: Rings
}

const NOTHING: Buried = {
  all: [],
  shown: [],
  openings: [],
  floorY: null,
  drawnFloorY: null,
  covered: [],
}

/**
 * What opens the ground of one Site: only what stands on it, as two Sites may lie over each other in
 * plan. Each part keeps its identity while it is the same, through unrelated updates of the scene.
 */
export function useOwnGroundHoles(siteId: string, shownLevelId: string | null) {
  const ownNodes = () => {
    const { nodes } = useScene.document.retainedView()
    return { nodes, own: nodesOfSite(nodes, siteId) as Record<AnyNodeId, AnyNode> }
  }

  const buriedCache = useRef(NOTHING)
  const buried = useScene(() => {
    const { nodes, own } = ownNodes()
    const prev = buriedCache.current
    const all = keep(belowGradeFootprints(own), prev.all)
    const covered = keep(all.length > 0 ? coveredBelowGradeFootprints(own) : [], prev.covered)
    let shown: Rings = []
    let openings: Rings = []
    let floorY: number | null = null
    let drawnFloorY: number | null = null
    if (all.length > 0) {
      const levelId = shownLevelOfSite(own, nodes, shownLevelId)
      shown = levelId ? belowGradeFootprints(own, levelId) : []
      openings = groundPitOpeningRings(own, levelId)
      floorY = levelId ? belowGradeFloorY(own, levelId) : null
      drawnFloorY = levelId ? groundPitFloorY(own, levelId) : null
      if (shown.length === 0) shown = prev.shown.length > 0 ? prev.shown : all
      floorY ??= prev.floorY
      drawnFloorY ??= prev.drawnFloorY
    }
    shown = keep(shown, prev.shown)
    openings = keep(openings, prev.openings)
    if (
      all === prev.all &&
      shown === prev.shown &&
      openings === prev.openings &&
      floorY === prev.floorY &&
      drawnFloorY === prev.drawnFloorY &&
      covered === prev.covered
    )
      return prev
    buriedCache.current = { all, shown, openings, floorY, drawnFloorY, covered }
    return buriedCache.current
  })

  const recessedCache = useRef<Rings>([])
  const recessed = useScene(() => {
    recessedCache.current = keep(getRecessedSlabGroundHoles(ownNodes().own), recessedCache.current)
    return recessedCache.current
  })

  // Inside a storey's own floor the ground never shows over it: the part of each floor plate the
  // terrain stands over (a slope interpolated just over a walk-out's floor included) is cut too.
  const overFloorsCache = useRef<Rings>([])
  const overFloors = useScene(() => {
    overFloorsCache.current = keep(terrainOverFloors(ownNodes().own), overFloorsCache.current)
    return overFloorsCache.current
  })

  return { buried, recessed, overFloors }
}
