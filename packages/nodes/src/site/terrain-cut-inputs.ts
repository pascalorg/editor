import { type Ring, TERRAIN_TILE_SIZE, type TerrainTileNode } from '@pascal-app/core'
import { useRef } from 'react'
import { identityKey } from '../terrain-tile/mesh-inputs'
import type { GroundCutFaceSpec } from './ramp-cut-faces'

type Points = ReadonlyArray<readonly [number, number]>
type Reach = (minX: number, minZ: number, maxX: number, maxZ: number) => boolean

function reachOf(ring: Points): Reach {
  let x0 = Number.POSITIVE_INFINITY
  let z0 = Number.POSITIVE_INFINITY
  let x1 = Number.NEGATIVE_INFINITY
  let z1 = Number.NEGATIVE_INFINITY
  for (const [x, z] of ring) {
    x0 = Math.min(x0, x)
    z0 = Math.min(z0, z)
    x1 = Math.max(x1, x)
    z1 = Math.max(z1, z)
  }
  return (minX, minZ, maxX, maxZ) => x1 >= minX && x0 <= maxX && z1 >= minZ && z0 <= maxZ
}

/**
 * What the mesh of one tile reads of the ground's openings: the ones that reach it, by value, and
 * the cut faces beside them. An opening elsewhere on the site changes no vertex of the tile, and
 * would otherwise rebuild and copy the whole ground. `margin` is at least the sample spacing, the
 * distance at which `buildTerrainTileRenderMeshes` still takes an opening into account.
 */
export function tileCutKeys(
  holes: readonly Ring[],
  cuts: readonly GroundCutFaceSpec[],
  margin: number,
): (tile: Pick<TerrainTileNode, 'ix' | 'iz'>) => string {
  if (!holes.length) return () => ''
  const openings = holes.map((ring) => ({ reaches: reachOf(ring), value: JSON.stringify(ring) }))
  const faces = cuts.map((cut) => ({ reaches: reachOf(cut.ring), cut }))
  return ({ ix, iz }) => {
    const box = [
      ix * TERRAIN_TILE_SIZE - margin,
      iz * TERRAIN_TILE_SIZE - margin,
      (ix + 1) * TERRAIN_TILE_SIZE + margin,
      (iz + 1) * TERRAIN_TILE_SIZE + margin,
    ] as const
    const near = openings.filter(({ reaches }) => reaches(...box))
    if (!near.length) return ''
    // A cut's heights are a function of the scene, so only its identity says it is unchanged.
    const beside = faces.filter(({ reaches }) => reaches(...box)).map(({ cut }) => cut)
    return `${near.map(({ value }) => value).join()}/${identityKey(beside)}`
  }
}

function sameRing(a: Points, b: Points): boolean {
  return (
    a === b || (a.length === b.length && a.every(([x, z], i) => x === b[i]![0] && z === b[i]![1]))
  )
}

/** The rings of the last render while they hold the same points: a memo's dependency. */
export function useSameRings<T extends readonly Points[]>(rings: T): T {
  const kept = useRef(rings)
  const { current } = kept
  if (rings.length !== current.length || !rings.every((ring, i) => sameRing(ring, current[i]!)))
    kept.current = rings
  return kept.current
}

export function useSameRing<T extends Points | null | undefined>(ring: T): T {
  const kept = useRef(ring)
  const { current } = kept
  if (!(ring && current && sameRing(ring, current))) kept.current = ring
  return kept.current
}
