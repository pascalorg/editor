/** Side of one atlas tile, in texels. */
export const TILE = 256
export const ATLAS_COLUMNS = 4
export const ATLAS_WIDTH = ATLAS_COLUMNS * TILE
/** Tile column of the bark, in the top row of every atlas. */
export const BARK_COLUMN = 2

export type Surface = { bytes: Uint8Array; left: number; bottom: number }

export function stream(seed: number) {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

// Coordinates are local to the tile. Alpha is coverage; colour remains unassociated.
export function ink(
  tile: Surface,
  x: number,
  y: number,
  light: number,
  alpha: number,
  woody: boolean,
) {
  const i = ((tile.bottom + y) * ATLAS_WIDTH + tile.left + x) * 4
  const coverage = Math.max(0, Math.min(1, alpha))
  const old = ((tile.bytes[i + 3] ?? 0) / 255) * (1 - coverage)
  const total = coverage + old
  if (!total) return
  const mix = (value: number, channel: number) =>
    (value * coverage + (tile.bytes[i + channel] ?? 0) * old) / total
  tile.bytes[i] = mix(Math.min(255, light * (woody ? 1.1 : 1.015)), 0)
  tile.bytes[i + 1] = mix(light * (woody ? 0.87 : 1), 1)
  tile.bytes[i + 2] = mix(light * (woody ? 0.7 : 0.95), 2)
  tile.bytes[i + 3] = 255 * total
}
