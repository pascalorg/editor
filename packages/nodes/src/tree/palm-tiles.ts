import { ATLAS_WIDTH, ink, type Surface, stream, TILE } from './atlas-tile'

/** First sprig id of each palm part; a frond part has one id per tile along the leaflet strip. */
export const PALM_SPRIG = { sheath: 0, inner: 4, outer: 8, whole: 12 } as const

/** A strip of leaflets, then the sheath beside the bark. */
export const PALM_ATLAS_ROWS = 2
const FROND_ROW = 0
const SHEATH_ROW = 1

/** Tile rectangle of a palm part, in tiles from the lower left corner of the atlas. */
export function palmTileRect(id: number): readonly [number, number, number, number] {
  // Inset from the neighbouring rows: a coarse mip must not eat into the rachis.
  if (id < PALM_SPRIG.inner) return [0.12, SHEATH_ROW + 0.12, 0.88, SHEATH_ROW + 0.88]
  const col = id % 4
  const [low, high] =
    id < PALM_SPRIG.outer ? [0.02, 0.5] : id < PALM_SPRIG.whole ? [0.5, 0.995] : [0.02, 0.995]
  return [col, FROND_ROW + low, col + 1, FROND_ROW + high]
}

export function paintPalmTiles(bytes: Uint8Array) {
  paintSheath({ bytes, left: 0, bottom: SHEATH_ROW * TILE })
  paintFronds(bytes)
}

// Paired sword leaflets on one side of a rachis, continuous over the four tiles of the row: a
// blade can start on any tile and run on. The rachis is the lower edge, the drip tips the upper.
function paintFronds(bytes: Uint8Array) {
  const random = stream(4177)
  const leaflets = 36
  const pitch = ATLAS_WIDTH / leaflets
  const looks = Array.from({ length: leaflets }, () => ({
    reach: TILE * (0.86 + 0.115 * random()),
    half: pitch * (0.42 + 0.08 * random()),
    light: 188 + 50 * random(),
    drift: (random() - 0.5) * pitch * 0.9,
    shift: (random() - 0.5) * pitch * 0.2,
  }))
  const tile = { bytes, left: 0, bottom: FROND_ROW * TILE }
  for (let y = 0; y < TILE - 2; y++)
    for (let x = 0; x < ATLAS_WIDTH; x++) {
      const at = (x + 0.5) / pitch
      for (let k = Math.floor(at) - 2; k <= Math.floor(at) + 2; k++) {
        const look = looks[(k + leaflets) % leaflets]!
        const t = (y + 0.5) / look.reach
        if (t >= 1) continue
        const middle = (k + 0.5) * pitch + look.shift + look.drift * t * t
        const width = look.half * Math.min(1, 0.72 + 2.4 * t) * Math.sqrt(1 - t ** 2.2)
        const off = x + 0.5 - middle
        const alpha = width + 0.5 - Math.abs(off)
        if (alpha <= 0) continue
        const across = Math.abs(off) / (width + 0.1)
        const fold = off < 0 ? 15 : -17
        const rib = 34 * Math.max(0, 1 - Math.abs(off) / 2.2)
        ink(
          tile,
          x,
          y,
          Math.min(255, look.light + fold * (1 - 0.5 * across) + rib + 10 * t),
          alpha,
          false,
        )
      }
      const rachis = 15 - y
      if (rachis > 0) ink(tile, x, y, 232 - 4.5 * Math.abs(7 - y), rachis, true)
    }
}

const BORDER = 10

/** Waxy fibre of petioles and crownshaft. Opaque, so a stalk stays solid at any distance. */
function paintSheath(tile: Surface) {
  const random = stream(907)
  const fibres = Array.from({ length: TILE }, () => random())
  // A clear border: the sprig tiles around it must not pick up its solid edge in a mip.
  for (let y = BORDER; y < TILE - BORDER; y++)
    for (let x = BORDER; x < TILE - BORDER; x++) {
      const drift = Math.floor(x + 5 * Math.sin((6.283 * y) / TILE))
      const fibre = fibres[(drift + TILE) % TILE]!
      const vein = fibres[((drift >> 2) + 40) % TILE]!
      ink(tile, x, y, 205 + 22 * vein + 14 * fibre + 5 * (random() - 0.5), 1, false)
    }
}
