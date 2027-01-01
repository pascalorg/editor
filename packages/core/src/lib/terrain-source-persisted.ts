/**
 * Scene → `TerrainField`, cached.
 *
 * Every consumer that needs the ground — the mesh builder, the raycast, the
 * placement predicate, the collider, the 2D view — starts here. It exists to
 * solve one problem: the scene stores terrain as base64 (`site.terrain`), and
 * decoding that per frame, or per pointer-move, would be absurd.
 *
 * The cache is a `WeakMap` keyed on the **`TerrainData` object identity**, which
 * is a correct version key because the scene store is immutable-by-convention:
 * `updateNode` produces a new node object with a new `terrain` object, so a
 * changed terrain necessarily misses the cache and a stale entry is unreachable.
 * No invalidation call, no version counter, nothing to forget to bump.
 *
 * `commitTerrainField` closes the loop: it encodes a field *and* primes the cache
 * with the field it just encoded. The virtual authority can reuse that decoded
 * base without decoding it again.
 */

import { isImmutableNodeRecord } from '../runtime/node-queries'
import type { RampNode } from '../schema/nodes/ramp'
import type { SiteNode } from '../schema/nodes/site'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import type { TerrainTileNode } from '../schema/nodes/terrain-tile'
import type { TerrainData } from '../schema/terrain'
import { terrainAuthorityField } from './terrain-authority'
import { terrainBreaksOf } from './terrain-break-query'
import { decodeTerrainField, encodeTerrainField } from './terrain-codec'
import { createTerrainField, type TerrainField } from './terrain-field'
import { rampsGradingOf } from './terrain-ramp-cut'
import { type TerrainNodes, type TerrainSite, terrainTilesOf } from './terrain-tiles'
import { terrainVersionOf } from './terrain-version'

type TerrainSnapshot = {
  type: TerrainData['type']
  ox: number
  oz: number
  spacing: number
  cols: number
  rows: number
  step: number
  heights: string
} | null

const snapshotTerrain = (data: TerrainData | undefined): TerrainSnapshot =>
  data
    ? {
        type: data.type,
        ox: data.origin?.[0] ?? Number.NaN,
        oz: data.origin?.[1] ?? Number.NaN,
        spacing: data.spacing,
        cols: data.cols,
        rows: data.rows,
        step: data.step,
        heights: data.heights,
      }
    : null

const sameTerrainSnapshot = (snap: TerrainSnapshot, data: TerrainData | undefined): boolean => {
  if (!snap || !data) return snap === null && !data
  return (
    snap.type === data.type &&
    Object.is(snap.ox, data.origin?.[0] ?? Number.NaN) &&
    Object.is(snap.oz, data.origin?.[1] ?? Number.NaN) &&
    Object.is(snap.spacing, data.spacing) &&
    Object.is(snap.cols, data.cols) &&
    Object.is(snap.rows, data.rows) &&
    Object.is(snap.step, data.step) &&
    snap.heights === data.heights
  )
}

const fieldCache = new WeakMap<TerrainData, { snap: TerrainSnapshot; field: TerrainField }>()

/**
 * Sites whose `terrain` failed to decode. Prevents re-attempting a doomed decode
 * on every frame — the corrupt-scene path must be cheap, not just survivable.
 */
const failedDecodes = new WeakMap<TerrainData, TerrainSnapshot>()

function legacyFieldOf(data: TerrainData | undefined): TerrainField | null {
  if (!data) return null
  const cached = fieldCache.get(data)
  if (cached && sameTerrainSnapshot(cached.snap, data)) return cached.field
  const failed = failedDecodes.get(data)
  if (failed && sameTerrainSnapshot(failed, data)) return null

  const field = decodeTerrainField(data)
  if (!field) {
    fieldCache.delete(data)
    failedDecodes.set(data, snapshotTerrain(data))
    return null
  }
  failedDecodes.delete(data)
  fieldCache.set(data, { snap: snapshotTerrain(data), field })
  return field
}

type NodesFreeEntry = {
  terrainSnap: TerrainSnapshot
  points: string
  field: TerrainField | null
}
const nodesFreeCache = new WeakMap<object, NodesFreeEntry>()
const authorityCache = new WeakMap<object, WeakMap<object, TerrainField | null>>()

type TileSnapshot = {
  id: string
  ix: number
  iz: number
  level: number
  step: number
  heights: string
}

type BreakSnapshot = {
  id: string
  left: TerrainBreakNode['left']
  right: TerrainBreakNode['right']
  line: Array<readonly [number, number]>
}

type AuthorityInputs = {
  polygon: TerrainSite['polygon']
  points: string
  terrain: TerrainData | undefined
  terrainSnap: TerrainSnapshot
  tiles: TerrainTileNode[]
  tileSnaps: TileSnapshot[]
  breaks: TerrainBreakNode[]
  breakSnaps: BreakSnapshot[]
  ramps: RampNode[]
  rampKeys: string[]
  field: TerrainField | null
}
/** The last authority built for a site id: one entry per site, a handful at most. */
const authorityByInputs = new Map<string, AuthorityInputs>()
const AUTHORITY_ENTRIES = 16

const pointsOf = (site: TerrainSite) => JSON.stringify(site.polygon?.points ?? [])
const rampKeyOf = (ramp: RampNode) => JSON.stringify(ramp)

const snapshotTile = (tile: TerrainTileNode): TileSnapshot => ({
  id: tile.id,
  ix: tile.ix,
  iz: tile.iz,
  level: tile.level,
  step: tile.step,
  heights: tile.heights,
})

const sameTileSnapshot = (snap: TileSnapshot | undefined, tile: TerrainTileNode): boolean =>
  snap !== undefined &&
  snap.id === tile.id &&
  snap.ix === tile.ix &&
  snap.iz === tile.iz &&
  snap.level === tile.level &&
  snap.step === tile.step &&
  snap.heights === tile.heights

const cloneBreakSide = (side: TerrainBreakNode['left']): TerrainBreakNode['left'] =>
  Array.isArray(side) ? [...side] : side

const snapshotBreak = (boundary: TerrainBreakNode): BreakSnapshot => ({
  id: boundary.id,
  left: cloneBreakSide(boundary.left),
  right: cloneBreakSide(boundary.right),
  line: boundary.line.map(([x, z]) => [x, z] as const),
})

/**
 * The authority is a function of the lot's outline, the legacy field and the tiles, breaks and
 * graded ramps, and of nothing else about the site node: a child added under the site, or a
 * rename, replaces the site object and must not replace the field every mesh, raycast and cache is
 * keyed on.
 */
function sameBreakSide(left: TerrainBreakNode['left'], right: TerrainBreakNode['left']): boolean {
  if (left === right) return true
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  )
}

function sameBreakAuthority(left: TerrainBreakNode, right: TerrainBreakNode): boolean {
  if (left === right) return true
  return (
    left.id === right.id &&
    sameBreakSide(left.left, right.left) &&
    sameBreakSide(left.right, right.right) &&
    left.line.length === right.line.length &&
    left.line.every((point, index) => {
      const other = right.line[index]
      return other !== undefined && point[0] === other[0] && point[1] === other[1]
    })
  )
}

function sameBreakSnapshot(snap: BreakSnapshot | undefined, boundary: TerrainBreakNode): boolean {
  if (!snap) return false
  return (
    snap.id === boundary.id &&
    sameBreakSide(snap.left, boundary.left) &&
    sameBreakSide(snap.right, boundary.right) &&
    snap.line.length === boundary.line.length &&
    snap.line.every((point, index) => {
      const other = boundary.line[index]
      return other !== undefined && point[0] === other[0] && point[1] === other[1]
    })
  )
}

function matchesSnapshots(
  previous: AuthorityInputs,
  site: TerrainSite,
  tiles: TerrainTileNode[],
  breaks: TerrainBreakNode[],
  ramps: RampNode[],
): boolean {
  return (
    sameTerrainSnapshot(previous.terrainSnap, site.terrain) &&
    previous.points === pointsOf(site) &&
    breaks.length === previous.breaks.length &&
    breaks.every((boundary, index) => sameBreakSnapshot(previous.breakSnaps[index], boundary)) &&
    tiles.length === previous.tiles.length &&
    tiles.every((tile, index) => sameTileSnapshot(previous.tileSnaps[index], tile)) &&
    ramps.length === previous.ramps.length &&
    ramps.every((ramp, index) => previous.rampKeys[index] === rampKeyOf(ramp))
  )
}

function reusableAuthority(
  site: TerrainSite,
  tiles: TerrainTileNode[],
  breaks: TerrainBreakNode[],
  ramps: RampNode[],
  immutable: boolean,
): AuthorityInputs | undefined {
  if (!site.id) return undefined
  const previous = authorityByInputs.get(site.id)
  if (!previous) return undefined
  if (!immutable) {
    return matchesSnapshots(previous, site, tiles, breaks, ramps) ? previous : undefined
  }
  if (
    previous.terrain === site.terrain &&
    breaks.length === previous.breaks.length &&
    breaks.every((boundary, index) => {
      const prevBreak = previous.breaks[index]
      return prevBreak !== undefined && sameBreakAuthority(boundary, prevBreak)
    }) &&
    tiles.length === previous.tiles.length &&
    tiles.every((tile, index) => tile === previous.tiles[index]) &&
    ramps.length === previous.ramps.length &&
    ramps.every((ramp, index) => ramp === previous.ramps[index]) &&
    (previous.polygon === site.polygon || previous.points === pointsOf(site))
  ) {
    return previous
  }
  if (matchesSnapshots(previous, site, tiles, breaks, ramps)) {
    previous.polygon = site.polygon
    previous.terrain = site.terrain
    previous.tiles = tiles
    previous.breaks = breaks
    previous.ramps = ramps
    return previous
  }
  return undefined
}

export function persistedTerrainFieldOf(
  site: TerrainSite | null | undefined,
  nodes?: TerrainNodes,
): TerrainField | null {
  if (!site) return null
  if (terrainVersionOf(site, nodes) === 1) return legacyFieldOf(site.terrain)
  if (!nodes) {
    const key = !site.polygon && site.terrain ? site.terrain : site
    const points = pointsOf(site)
    const cached = nodesFreeCache.get(key)
    if (
      cached &&
      cached.points === points &&
      sameTerrainSnapshot(cached.terrainSnap, site.terrain)
    ) {
      return cached.field
    }
    const base = legacyFieldOf(site.terrain)
    const field = terrainAuthorityField(site, base)
    nodesFreeCache.set(key, {
      terrainSnap: snapshotTerrain(site.terrain),
      points,
      field,
    })
    return field
  }
  const immutable = isImmutableNodeRecord(nodes)
  const key = site
  let fields: WeakMap<object, TerrainField | null> | undefined
  if (immutable) {
    fields = authorityCache.get(nodes)
    if (!fields) {
      fields = new WeakMap()
      authorityCache.set(nodes, fields)
    }
    if (fields.has(key)) return fields.get(key) ?? null
  }
  const tiles = terrainTilesOf(site, nodes)
  const breaks = terrainBreaksOf(site, nodes)
  const ramps = rampsGradingOf(site, nodes)
  const reusable = reusableAuthority(site, tiles, breaks, ramps, immutable)
  if (reusable) {
    fields?.set(key, reusable.field)
    return reusable.field
  }
  const base = legacyFieldOf(site.terrain)
  const field =
    site.terrain && !base && breaks.length ? null : terrainAuthorityField(site, base, nodes)
  fields?.set(key, field)
  if (site.id) {
    authorityByInputs.delete(site.id)
    authorityByInputs.set(site.id, {
      polygon: site.polygon,
      points: pointsOf(site),
      terrain: site.terrain,
      terrainSnap: snapshotTerrain(site.terrain),
      tiles,
      tileSnaps: tiles.map(snapshotTile),
      breaks,
      breakSnaps: breaks.map(snapshotBreak),
      ramps,
      rampKeys: ramps.map(rampKeyOf),
      field,
    })
    if (authorityByInputs.size > AUTHORITY_ENTRIES)
      authorityByInputs.delete(authorityByInputs.keys().next().value as string)
  }
  return field
}

/**
 * The field a site *would* sculpt into: its existing terrain, or a fresh flat
 * field sized to `options`.
 *
 * Separate from `terrainFieldOf` because the read path wants `null` for "no
 * terrain" and the write path wants something to write into. Collapsing them
 * would force every reader to allocate a field it does not need.
 */
export function terrainFieldForEdit(
  site: Pick<SiteNode, 'terrain'> | null | undefined,
  options?: Parameters<typeof createTerrainField>[0],
): TerrainField {
  return legacyFieldOf(site?.terrain) ?? createTerrainField(options)
}

/**
 * Encode a field for persistence and prime the read cache with it.
 *
 * Call this instead of `encodeTerrainField` whenever the result is going into the
 * scene. The returned data is what to write to `site.terrain`; the cache priming
 * means the next virtual read reuses this base without decoding.
 */
export function commitTerrainField(field: TerrainField): TerrainData {
  const data = encodeTerrainField(field)
  failedDecodes.delete(data)
  fieldCache.set(data, { snap: snapshotTerrain(data), field })
  return data
}
