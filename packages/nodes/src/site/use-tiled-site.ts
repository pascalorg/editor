import {
  type AnyNode,
  type AnyNodeId,
  heightAt,
  persistedTerrainFieldOf,
  type RampNode,
  type Ring,
  rampsGradingOf,
  resolveSiteTerrainVersion,
  type SiteNode,
  type TerrainBreakNode,
  type TerrainField,
  type TerrainOverFloorCut,
  type TerrainTileNode,
  terrainBreaksOf,
  terrainOverFloorCuts,
  terrainTilesOf,
  useScene,
} from '@pascal-app/core'
import { nodesOfSite } from '@pascal-app/viewer/geometry'
import { useMemo, useRef } from 'react'
import type { GroundCutFaceSpec } from './ramp-cut-faces'
import { getRampGroundCuts } from './ramp-ground-holes'

export type TiledSite = {
  tiles: readonly TerrainTileNode[]
  field: TerrainField | null
  /** The ground leaves the datum by enough to need land round the lot, not a flat disc. */
  relief: boolean
  /** The graded ramps' footprints on the ground, with what stands at their edge. */
  rampCuts: readonly GroundCutFaceSpec[]
  rampHoles: Ring[]
  overFloorCuts: readonly TerrainOverFloorCut[]
}

type Authored = {
  tiles: TerrainTileNode[]
  breaks: TerrainBreakNode[]
  /** The ramps whose grading the ground carries: beside a corridor only their receipts say the natural ground. */
  gradedRamps: RampNode[]
  rampCuts: ReturnType<typeof getRampGroundCuts>
}

const NOTHING: Authored = { tiles: [], breaks: [], gradedRamps: [], rampCuts: [] }

const sameList = <T>(a: readonly T[], b: readonly T[], same = (x: T, y: T) => x === y) =>
  a.length === b.length && a.every((entry, i) => same(entry, b[i] as T))

/**
 * What stands under a site on the tiled ground, and the field it draws; `null` on a site whose
 * ground is its own heightfield. Each list keeps its identity while its nodes are the same, so an
 * edit elsewhere in the scene rebuilds nothing here.
 */
export function useTiledSite(site: SiteNode): TiledSite | null {
  const tiled = useScene(() => {
    const { nodes } = useScene.document.retainedView()
    return resolveSiteTerrainVersion(site, nodes) === 2
  })

  const authoredCache = useRef(NOTHING)
  const authored = useScene(() => {
    if (!tiled) return NOTHING
    const { nodes } = useScene.document.retainedView()
    const kept = authoredCache.current
    const tiles = terrainTilesOf(site, nodes)
    const breaks = terrainBreaksOf(site, nodes)
    const gradedRamps = rampsGradingOf(site, nodes)
    const rampCuts = getRampGroundCuts(nodes, site.id)
    const next: Authored = {
      tiles: sameList(tiles, kept.tiles) ? kept.tiles : tiles,
      breaks: sameList(breaks, kept.breaks) ? kept.breaks : breaks,
      gradedRamps: sameList(gradedRamps, kept.gradedRamps) ? kept.gradedRamps : gradedRamps,
      rampCuts: sameList(rampCuts, kept.rampCuts, (a, b) => a.ramp === b.ramp)
        ? kept.rampCuts
        : rampCuts,
    }
    if (
      next.tiles === kept.tiles &&
      next.breaks === kept.breaks &&
      next.gradedRamps === kept.gradedRamps &&
      next.rampCuts === kept.rampCuts
    )
      return kept
    authoredCache.current = next
    return next
  })
  const { tiles, breaks, gradedRamps, rampCuts } = authored

  const overFloorCache = useRef<TerrainOverFloorCut[]>([])
  const overFloorCuts = useScene(() => {
    const { nodes } = useScene.document.retainedView()
    const next = tiled
      ? terrainOverFloorCuts(nodesOfSite(nodes, site.id) as Record<AnyNodeId, AnyNode>)
      : []
    if (!sameList(next, overFloorCache.current, sameOverFloorCut)) overFloorCache.current = next
    return overFloorCache.current
  })

  const field = useMemo(
    () =>
      tiled
        ? persistedTerrainFieldOf(
            site,
            Object.fromEntries(
              [site, ...tiles, ...breaks, ...gradedRamps].map((entry) => [entry.id, entry]),
            ),
          )
        : null,
    [tiled, site, tiles, breaks, gradedRamps],
  )
  const rampHoles = useMemo(() => rampCuts.map((cut) => cut.ring), [rampCuts])

  return useMemo(
    () =>
      tiled
        ? {
            tiles,
            field,
            relief: field !== null && hasTerrainRelief(field),
            rampCuts,
            rampHoles,
            overFloorCuts,
          }
        : null,
    [tiled, tiles, field, rampCuts, rampHoles, overFloorCuts],
  )
}

function sameOverFloorCut(a: TerrainOverFloorCut, b: TerrainOverFloorCut): boolean {
  return (
    a.slabId === b.slabId &&
    Math.abs(a.floorY - b.floorY) < 1e-4 &&
    sameList(a.ring, b.ring, (p, q) => p[0] === q[0] && p[1] === q[1])
  )
}

const RELIEF_M = 0.3
const RELIEF_SAMPLES = 32

function hasTerrainRelief(field: TerrainField): boolean {
  let min = 0
  let max = 0
  const rows = Math.max(1, Math.floor(field.rows / RELIEF_SAMPLES))
  const cols = Math.max(1, Math.floor(field.cols / RELIEF_SAMPLES))
  for (let row = 0; row < field.rows; row += rows) {
    for (let col = 0; col < field.cols; col += cols) {
      const height = heightAt(
        field,
        field.origin[0] + col * field.spacing,
        field.origin[1] + row * field.spacing,
      )
      min = Math.min(min, height)
      max = Math.max(max, height)
    }
  }
  return max > RELIEF_M || min < -RELIEF_M
}
