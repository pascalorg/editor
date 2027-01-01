import type { TreeBark } from '@pascal-app/core'
import { DataTexture, LinearFilter, LinearMipmapLinearFilter, SRGBColorSpace } from 'three'
import {
  ATLAS_COLUMNS,
  ATLAS_WIDTH,
  BARK_COLUMN,
  ink,
  type Surface,
  stream,
  TILE,
} from './atlas-tile'
import { TREE_BARK_TEXTURES } from './bark-textures'
import { TREE_BARK_TONE } from './mesh-writer'
import { PALM_ATLAS_ROWS, paintPalmTiles, palmTileRect } from './palm-tiles'
import { TREE_PINE_SPRIGS } from './pine-sprigs'

type Point = [number, number]
type Leaf = 'broad' | 'small' | 'willow' | 'pine'
export type SprigStyle = Leaf | 'palm'
const LEAVES: readonly Leaf[] = ['broad', 'small', 'willow', 'pine']

/** Palms draw from an atlas of their own, so only scenes with palms carry their fronds. */
export type TreeSheet = 'leaves' | 'palm'
const SHEET_ROWS: Readonly<Record<TreeSheet, number>> = {
  leaves: LEAVES.length,
  palm: PALM_ATLAS_ROWS,
}

// A tapered stroke serves as wood, midrib or leaf blade. Curvature and two planes
// either side of the vein give the blade relief even when the whole sprig is one quad.
function stroke(
  tile: Surface,
  a: Point,
  b: Point,
  radius: number,
  light: number,
  style?: Leaf,
  curve = 0,
) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1]
  const length = Math.sqrt(dx * dx + dy * dy)
  if (!length) return
  const margin = radius + Math.abs(curve) + 1
  const left = Math.max(2, Math.floor(Math.min(a[0], b[0]) - margin))
  const right = Math.min(TILE - 3, Math.ceil(Math.max(a[0], b[0]) + margin))
  const low = Math.max(2, Math.floor(Math.min(a[1], b[1]) - margin))
  const high = Math.min(TILE - 3, Math.ceil(Math.max(a[1], b[1]) + margin))
  for (let y = low; y <= high; y++)
    for (let x = left; x <= right; x++) {
      const px = x + 0.5 - a[0],
        py = y + 0.5 - a[1]
      const t = (px * dx + py * dy) / (length * length)
      if (t < 0 || t > 1) continue
      const belly = 4 * t * (1 - t)
      const cross = (dx * py - dy * px) / length - curve * belly
      let width = radius * (1 - 0.62 * t)
      if (style) {
        width = radius * belly * (1.4 - 0.8 * t)
        if (style === 'broad') width *= 0.94 + 0.06 * Math.cos(31 * t)
        if (style === 'small') width *= 1.67 - 0.93 * t
      }
      const alpha = width + 0.5 - Math.abs(cross)
      if (alpha <= 0) continue
      let luma = light
      if (style && style !== 'pine') {
        const rib = Math.max(0, 1 - Math.abs(cross) / (0.32 + 0.09 * width))
        const veins = Math.max(0, Math.cos(31 * t - (Math.abs(cross) / (width + 0.1)) * 2.8)) ** 10
        const edge = Math.min(1, Math.abs(cross) / (width + 0.1))
        luma +=
          (cross < 0 ? 13 : -10) * (1 - edge * 0.7) + 25 * rib + 10 * veins - 11 * edge + 13 * t
      }
      ink(tile, x, y, Math.min(255, luma), alpha, !style)
    }
}

function sprig(
  tile: Surface,
  style: Leaf,
  root: Point,
  length: number,
  angle: number,
  random: () => number,
) {
  const sin = Math.sin(angle),
    cos = Math.cos(angle)
  const point = (x: number, y: number): Point => [
    root[0] + length * (x * cos + y * sin),
    root[1] + length * (y * cos - x * sin),
  ]
  const bend = (random() - 0.5) * 0.22
  const stem = (t: number): Point => point(bend * t * t, t)
  for (let j = 0; j < 5; j++)
    stroke(tile, stem(j / 5), stem((j + 1) / 5), length * (0.012 - 0.0017 * j), 160)
  if (style === 'broad' || style === 'small') {
    // Alternate short lateral twigs. Each carries two blades on different planes
    // and a terminal bud, leaving gaps between neighbouring sets of leaves.
    for (let j = 0; j < 6; j++) {
      const side = j % 2 === 0 ? -1 : 1
      const t = 0.075 + j * 0.118 + 0.045 * random()
      const span = (0.19 + 0.1 * Math.sin(Math.PI * t)) * (0.83 + 0.28 * random())
      const rise = 0.09 + 0.12 * random()
      const x = bend * t * t
      const end = point(x + side * span, t + rise)
      stroke(tile, stem(t), end, length * 0.007, 166)
      const blade = style === 'small' ? 0.132 : 0.164
      for (let k = 0; k < 3; k++) {
        const u = 0.28 + k * 0.31
        const from = point(x + side * span * u, t + rise * u)
        const size = blade * (0.72 + random() * 0.5)
        const tilt =
          k === 0 ? 1.2 + random() * 0.5 : k === 1 ? -0.62 + random() * 0.4 : 0.15 + 0.67 * random()
        const to = point(
          x + side * (span * u + size * Math.cos(tilt)),
          t + rise * u + size * Math.sin(tilt),
        )
        stroke(
          tile,
          from,
          to,
          length * size * (style === 'small' ? 0.43 : 0.3),
          178 + 69 * random(),
          style,
          (random() - 0.5) * length * 0.045,
        )
      }
    }
    stroke(tile, stem(0.84), stem(1.035), length * 0.043, 228, style)
    return
  }
  if (style === 'willow') {
    for (let j = 0; j < 15; j++) {
      const t = 0.055 + ((j + random() * 0.52) * 0.74) / 15
      const side = j % 2 === 0 ? -1 : 1
      const span = (0.19 + 0.17 * Math.sin(t * Math.PI)) * (0.66 + random() * 0.46)
      const tip = point(bend * t * t + side * span, t + 0.13 + 0.17 * random())
      stroke(
        tile,
        stem(t),
        tip,
        length * (0.018 + 0.012 * random()),
        184 + 62 * random(),
        style,
        side * length * 0.055,
      )
    }
  } else {
    // A flat spray: side shoots sweep forward off the stem and every shoot is
    // clothed in short needles that point toward its tip, darker toward the base.
    const needles = (from: Point, to: Point, count: number) => {
      const dx = to[0] - from[0],
        dy = to[1] - from[1]
      const span = Math.sqrt(dx * dx + dy * dy)
      if (!span) return
      const ax = dx / span,
        ay = dy / span
      for (let n = 0; n < count; n++) {
        const u = (n + random() * 0.8) / count
        const side = n % 2 === 0 ? -1 : 1
        const reach = (0.05 + 0.025 * random()) * (1 - 0.35 * u)
        const sweep = 0.55 + 0.4 * random()
        const px = from[0] + dx * u,
          py = from[1] + dy * u
        stroke(
          tile,
          point(px, py),
          point(px + reach * (-ay * side + ax * sweep), py + reach * (ax * side + ay * sweep)),
          length * (0.0075 + 0.003 * random()),
          150 + 55 * u + 40 * random(),
          'pine',
        )
      }
    }
    for (let j = 0; j < 11; j++) {
      const side = j % 2 === 0 ? -1 : 1
      const t = 0.05 + j * 0.072 + 0.02 * random()
      const span = 0.36 * (1 - 0.55 * t) * (0.8 + 0.3 * random())
      const x = bend * t * t
      const tip: Point = [x + side * span * 0.8, t + span * 0.6]
      stroke(tile, stem(t), point(...tip), length * 0.006, 172)
      needles([x, t], tip, 26)
    }
    needles([0, 0.02], [bend, 1], 60)
  }
  stroke(tile, stem(0.84), stem(1.025), length * 0.019, 222, style)
}

function paintBark(tile: Surface) {
  const random = stream(71)
  // Long scales grow around interrupted fissures. Warping the grain across the
  // trunk keeps the small tile from reading as continuous stripes on a large fork.
  const columns = 12
  const rows = 8
  const scales = Array.from({ length: columns * rows }, () => ({
    x: 0.18 + 0.64 * random(),
    y: 0.15 + 0.7 * random(),
    tone: 194 + 51 * random(),
  }))
  for (let y = 0; y < TILE; y++)
    for (let x = 0; x < TILE; x++) {
      const u = x / TILE
      const v = y / TILE
      const gx = columns * u + 0.26 * Math.sin(12 * v + 6 * u) + 0.11 * Math.sin(34 * v - 13 * u)
      const gy = rows * v + 0.14 * Math.sin(20 * u + 8 * v)
      const col = Math.floor(gx)
      const row = Math.floor(gy)
      let closest = Infinity
      let second = Infinity
      let tone = 0
      for (let j = row - 1; j <= row + 1; j++)
        for (let k = col - 1; k <= col + 1; k++) {
          const cell = scales[((j + rows) % rows) * columns + ((k + columns) % columns)]!
          const dx = gx - k - cell.x
          const dy = gy - j - cell.y
          const d = dx * dx + dy * dy
          if (d < closest) {
            second = closest
            closest = d
            tone = cell.tone
          } else second = Math.min(second, d)
        }
      const edge = Math.sqrt(second) - Math.sqrt(closest)
      const fissure = Math.max(0, 1 - edge * 6)
      const lip = Math.max(0, 1 - Math.abs(edge - 0.19) * 10)
      const grain = 8 * Math.sin(23 * gx + 2 * gy) + 19 * (random() - 0.5)
      const luma = tone - 63 * fissure + 11 * lip + grain
      const i = ((tile.bottom + y) * ATLAS_WIDTH + tile.left + x) * 4
      tile.bytes[i] = Math.min(255, luma + 3)
      tile.bytes[i + 1] = Math.min(255, luma)
      tile.bytes[i + 2] = Math.min(255, luma - 7)
      tile.bytes[i + 3] = 255
    }
}

// Canvas PNG encoding uses premultiplied bytes. Keep a sub-cutoff fringe with RGB
// that survives that conversion, so filtering a saved sprig picks up its leaf tone.
function padCutoutEdges(bytes: Uint8Array) {
  const radius = 5
  const height = bytes.length / (4 * ATLAS_WIDTH)
  const horizontal = new Uint8Array(ATLAS_WIDTH * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < ATLAS_WIDTH; x++) {
      const row = y * ATLAS_WIDTH
      if (bytes[(row + x) * 4 + 3])
        horizontal.fill(
          1,
          row + Math.max(0, x - radius),
          row + Math.min(ATLAS_WIDTH, x + radius + 1),
        )
    }
  for (let y = 0; y < height; y++)
    for (let x = 0; x < ATLAS_WIDTH; x++) {
      const i = (y * ATLAS_WIDTH + x) * 4
      if (bytes[i + 3]) continue
      for (let row = Math.max(0, y - radius); row <= Math.min(height - 1, y + radius); row++) {
        if (!horizontal[row * ATLAS_WIDTH + x]) continue
        // 213/255 at 6/255 alpha rounds to exactly five premultiplied byte units.
        bytes.fill(213, i, i + 3)
        bytes[i + 3] = 6
        break
      }
    }
}

function paintAtlas(sheet: TreeSheet) {
  const rows = SHEET_ROWS[sheet]
  const bytes = new Uint8Array(ATLAS_WIDTH * rows * TILE * 4)
  if (sheet === 'palm') paintPalmTiles(bytes)
  else paintSprigTiles(bytes)
  paintBark({ bytes, left: BARK_COLUMN * TILE, bottom: (rows - 1) * TILE })
  padCutoutEdges(bytes)
  return bytes
}

function paintSprigTiles(bytes: Uint8Array) {
  for (const [row, style] of LEAVES.entries())
    for (let col = 0; col < 4; col++) {
      if (style === 'pine' && col === BARK_COLUMN) continue
      const tile = { bytes, left: col * TILE, bottom: row * TILE }
      const random = stream(851 + row * 737 + col * 177)
      if (col < 3)
        sprig(
          tile,
          style,
          [TILE * (0.48 + random() * 0.04), 4],
          TILE * 0.88,
          (random() - 0.5) * 0.14,
          random,
        )
      else {
        // The outer silhouette narrows to a point, so one triangle can carry a whole bough.
        const stem: Point = [TILE * 0.5, TILE * 0.04]
        stroke(tile, stem, [stem[0], TILE * 0.83], TILE * 0.014, 169)
        for (let j = 0; j < 5; j++) {
          const t = j / 5
          sprig(
            tile,
            style,
            [stem[0], TILE * (0.06 + t * 0.62)],
            TILE * (0.43 - t * 0.12),
            j === 4 ? 0.05 : (j % 2 === 0 ? -1 : 1) * (0.83 - 0.38 * t),
            random,
          )
        }
      }
    }
}

const atlases = new Map<string, DataTexture>()
const painted = new Set<() => void>()

/** Calls `listener` whenever a bark photo lands in its atlas; returns the unsubscribe. */
export function onTreeAtlasPainted(listener: () => void): () => void {
  painted.add(listener)
  return () => {
    painted.delete(listener)
  }
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const toSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)

/** Photo-bark wood has the bark tone divided out of its vertex colours, so until the
 * photo decodes (or where it never does) the painted tile carries that tone instead. */
function tintBarkTile(bytes: Uint8Array, row: number) {
  for (let y = 0; y < TILE; y++)
    for (let x = 0; x < TILE; x++) {
      const i = ((row * TILE + y) * ATLAS_WIDTH + BARK_COLUMN * TILE + x) * 4
      for (let c = 0; c < 3; c++) {
        const linear = toLinear((bytes[i + c] as number) / 255) * (TREE_BARK_TONE[c] as number)
        bytes[i + c] = Math.round(255 * toSrgb(linear))
      }
    }
}

/** The sprigs and bark trees sample. Pear keeps the painted bark; a bark photo replaces
 * only the bark tile, once it has decoded. */
export function treeAtlas(bark: TreeBark = 'pear', sheet: TreeSheet = 'leaves'): DataTexture {
  const key = `${sheet}:${bark}`
  const cached = atlases.get(key)
  if (cached) return cached
  const barkRow = SHEET_ROWS[sheet] - 1
  const bytes =
    bark === 'pear'
      ? paintAtlas(sheet)
      : (treeAtlas('pear', sheet).image.data as Uint8Array).slice()
  if (bark !== 'pear') tintBarkTile(bytes, barkRow)
  const atlas = new DataTexture(bytes, ATLAS_WIDTH, SHEET_ROWS[sheet] * TILE)
  const drawn = sheet === 'palm' ? 'Palm fronds' : 'Tree sprigs'
  atlas.name = bark === 'pear' ? `${drawn} and bark` : `${drawn} and ${bark} bark`
  atlas.colorSpace = SRGBColorSpace
  atlas.generateMipmaps = true
  atlas.minFilter = LinearMipmapLinearFilter
  atlas.magFilter = LinearFilter
  atlas.needsUpdate = true
  atlases.set(key, atlas)
  // The pine row shares its bark tile, so its needle photos fill columns 0, 1 and 3.
  const photos: Promise<boolean>[] =
    sheet === 'palm'
      ? []
      : TREE_PINE_SPRIGS.map((url, i) => paintTilePhoto(atlas, url, i < 2 ? i : 3, 3))
  if (bark !== 'pear')
    photos.push(paintTilePhoto(atlas, TREE_BARK_TEXTURES[bark], BARK_COLUMN, barkRow))
  void Promise.all(photos).then((done) => {
    if (!done.some(Boolean)) return
    atlas.needsUpdate = true
    for (const listener of painted) listener()
  })
  return atlas
}

/** Replaces one tile with a photo once it decodes. Tests and servers have no image
 * decoder, so their trees keep the painted tile, as does a failed decode. */
async function paintTilePhoto(atlas: DataTexture, url: string, col: number, row: number) {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return false
  try {
    const blob = await (await fetch(url)).blob()
    const image = await createImageBitmap(blob, {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    })
    const context = new OffscreenCanvas(TILE, TILE).getContext('2d')
    if (!context) return false
    context.drawImage(image, 0, 0, TILE, TILE)
    image.close()
    const pixels = context.getImageData(0, 0, TILE, TILE).data
    // The canvas drops the colour of clear texels. Give them the photo's mean tone, so
    // mipmaps fade the cutout's edge toward foliage rather than black.
    const mean = [0, 0, 0]
    let solid = 0
    for (let i = 0; i < pixels.length; i += 4)
      if ((pixels[i + 3] as number) > 128) {
        solid++
        for (let c = 0; c < 3; c++) mean[c]! += pixels[i + c] as number
      }
    for (let i = 0; solid && i < pixels.length; i += 4)
      if (!pixels[i + 3]) for (let c = 0; c < 3; c++) pixels[i + c] = mean[c]! / solid
    const bytes = atlas.image.data as Uint8Array
    // Image rows run top down; atlas rows run bottom up.
    for (let y = 0; y < TILE; y++) {
      const from = (TILE - 1 - y) * TILE * 4
      bytes.set(
        pixels.subarray(from, from + TILE * 4),
        ((row * TILE + y) * ATLAS_WIDTH + col * TILE) * 4,
      )
    }
    return true
  } catch {
    return false
  }
}

export function disposeTreeAtlas() {
  // Release the GPU copies and keep the generated pixels for the next lease.
  for (const atlas of atlases.values()) atlas.dispose()
}

/** Tile rectangle of a sprig, in tiles from the lower left corner of the atlas. */
function sprigRect(style: SprigStyle, id: number): readonly [number, number, number, number] {
  if (style === 'palm') return palmTileRect(id)
  const row = LEAVES.indexOf(style)
  // The pine row's third tile is bark.
  const col = style === 'pine' && id === BARK_COLUMN ? 0 : id
  // Inset like the bark: needle photos fill their tile, and filtering would mix in the next.
  const edge = 2 / TILE
  return [col + edge, row + edge, col + 1 - edge, row + 1 - edge]
}

export function treeAtlasUV(
  bark: Float32Array,
  sprigs: Uint8Array,
  corners: 3 | 4,
  style: SprigStyle,
) {
  const rows = SHEET_ROWS[style === 'palm' ? 'palm' : 'leaves']
  const uv = new Float32Array(bark.length + sprigs.length * 2 * corners)
  for (let i = 0; i < bark.length; i += 2) {
    uv[i] = (BARK_COLUMN + (2 + (TILE - 4) * (bark[i] ?? 0)) / TILE) / ATLAS_COLUMNS
    uv[i + 1] = (rows - 1 + (2 + (TILE - 4) * (bark[i + 1] ?? 0)) / TILE) / rows
  }
  for (const [i, id] of sprigs.entries()) {
    const [left, bottom, right, top] = sprigRect(style, id)
    const at = bark.length + i * 2 * corners
    for (let k = 0; k < corners; k++) {
      const u = corners === 3 && k === 2 ? 0.5 : k === 1 || k === 2 ? 1 : 0
      uv[at + k * 2] = (left + (right - left) * u) / ATLAS_COLUMNS
      uv[at + k * 2 + 1] = (k > 1 ? top : bottom) / rows
    }
  }
  return uv
}
