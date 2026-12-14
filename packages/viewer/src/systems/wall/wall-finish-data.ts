import type { BufferGeometry } from 'three'

/** A run of one face's base, in wall-local x (m) and local y. */
export type WallFaceBaseRun = { start: number; end: number; y: number }

/**
 * Underpinning material metadata carried by a built wall geometry:
 * - `opaqueIndices`: base material indices (`0..2+refs`) reserved solely for
 *   below-base underpinning faces (for example, an exclusive foundation stem
 *   slot) so they remain opaque when the wall body turns translucent/invisible.
 * - `sources`: for extra palette entries appended at `(3 + refs.length)..`,
 *   the base palette index (`0..2+refs`) whose visible material is reused
 *   unchanged for the below-base rim/stem across all wall display modes.
 */
export type WallUnderpinningPalette = {
  opaqueIndices: readonly number[]
  sources: readonly number[]
}

/**
 * What the wall's material array and the paint resolver need from a build: the
 * finish refs behind material indices 3.., each face's base runs (null when
 * both faces stand on the wall's own base), and optional opaque underpinning
 * palette metadata.
 */
export type WallFinishGeometryData = {
  refs: readonly string[]
  faceBase: Record<'a' | 'b', WallFaceBaseRun[]> | null
  underpinning?: WallUnderpinningPalette
}

export function getWallFinishData(
  geometry: BufferGeometry | undefined | null,
): WallFinishGeometryData | undefined {
  return geometry?.userData.wallFinish as WallFinishGeometryData | undefined
}

/** Finish refs a built wall geometry's material indices 3.. point at. */
export function getWallFinishRefs(geometry: BufferGeometry | undefined | null): readonly string[] {
  return getWallFinishData(geometry)?.refs ?? []
}

/** Stable key identifying the geometry's finish + underpinning palette layout. */
export function getWallFinishPaletteKey(geometry: BufferGeometry | undefined | null): string {
  const data = getWallFinishData(geometry)
  if (!data) return ''
  const refs = data.refs.join('|')
  if (!data.underpinning) return refs
  return `${refs}#u:${data.underpinning.opaqueIndices.join(',')}:${data.underpinning.sources.join(',')}`
}

/** Local y of a face's base at wall-local station `x` (0 when the faces share the wall base). */
export function getWallFaceBaseAt(
  data: Pick<WallFinishGeometryData, 'faceBase'> | undefined,
  face: 'a' | 'b',
  x: number,
): number {
  const runs = data?.faceBase?.[face]
  if (!runs?.length) return 0
  for (const run of runs) if (x >= run.start && x < run.end) return run.y
  return x < runs[0]!.start ? runs[0]!.y : runs.at(-1)!.y
}
