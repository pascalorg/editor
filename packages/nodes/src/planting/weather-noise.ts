import { hash3 } from '@pascal-app/core'
import {
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
} from 'three'
import { float, texture, vec2 } from 'three/tsl'
import type { Node } from 'three/webgpu'

/**
 * Rain and snow break up their edges with noise. Worked out in the shader it cost more than the
 * rest of the leaf, on every card stacked at a pixel, so it is read from one small tile instead.
 * Its mipmaps also settle it to its average far away, where fine noise would shimmer.
 */
const SIZE = 256
/** Features across the tile: broad in `broad` and `film`, four times finer in the other two. */
const BROAD = 8
const FINE = 32
/** Where a film of water breaks into streaks, in noise; baked, so its average survives mipmaps. */
const FILM = [0.12, 0.42] as const

/** Gives the tile the spread of MaterialX's 3D noise, whose thresholds the materials use. */
const STRENGTH = 1.22

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10)

/** Gradient noise in about [-1, 1] over the tile, repeating every `cells` features. */
function tiledNoise(seed: number, cells: number) {
  const slopes = Array.from({ length: cells * cells }, (_, i) => {
    const angle = hash3(seed, i % cells, Math.floor(i / cells), 0) * Math.PI * 2
    return [Math.cos(angle) * STRENGTH, Math.sin(angle) * STRENGTH] as const
  })
  return (column: number, row: number) => {
    const x = (column * cells) / SIZE
    const y = (row * cells) / SIZE
    const xi = Math.floor(x)
    const yi = Math.floor(y)
    const corner = (i: number, j: number) => {
      const slope = slopes[((yi + j) % cells) * cells + ((xi + i) % cells)] as (typeof slopes)[0]
      return slope[0] * (x - xi - i) + slope[1] * (y - yi - j)
    }
    const u = fade(x - xi)
    const v = fade(y - yi)
    const top = corner(0, 0) * (1 - u) + corner(1, 0) * u
    const bottom = corner(0, 1) * (1 - u) + corner(1, 1) * u
    return top * (1 - v) + bottom * v
  }
}

/** The tile's texels: signed noise about 0.5 in red, green and alpha, the film's cover in blue. */
export function weatherNoiseTexels() {
  const data = new Uint8Array(SIZE * SIZE * 4)
  const byte = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 255)
  const [broad, fine, film, grain] = [
    tiledNoise(1, BROAD),
    tiledNoise(2, FINE),
    tiledNoise(3, BROAD),
    tiledNoise(4, FINE),
  ]
  for (let row = 0, at = 0; row < SIZE; row++)
    for (let column = 0; column < SIZE; column++, at += 4) {
      const wet = (film(column, row) - FILM[0]) / (FILM[1] - FILM[0])
      const cover = Math.min(1, Math.max(0, wet))
      data[at] = byte(broad(column, row) / 2 + 0.5)
      data[at + 1] = byte(fine(column, row) / 2 + 0.5)
      data[at + 2] = byte(cover * cover * (3 - 2 * cover))
      data[at + 3] = byte(grain(column, row) / 2 + 0.5)
    }
  return data
}

let tile: DataTexture | undefined
function noiseTile() {
  if (!tile) {
    tile = new DataTexture(weatherNoiseTexels(), SIZE, SIZE, RGBAFormat)
    tile.name = 'planting-weather-noise'
    tile.colorSpace = NoColorSpace
    tile.wrapS = tile.wrapT = RepeatWrapping
    tile.magFilter = LinearFilter
    tile.minFilter = LinearMipmapLinearFilter
    tile.generateMipmaps = true
    tile.needsUpdate = true
  }
  return tile
}

const signed = (channel: Node<'float'>) => float(channel).mul(2).sub(1)

/**
 * A surface that mostly faces up, laid flat. Leaning the tile with height keeps it from smearing
 * down a steep leaf; two octaves lean different ways, so that neither shows its slant.
 */
const flat = (at: Node<'vec3'>, x: number, z: number) =>
  vec2(at.x.add(at.y.mul(x)), at.z.add(at.y.mul(z)))

/** Two octaves of noise, of so many features a metre. */
export function raggedNoise(at: Node<'vec3'>, broad: number, fine: number) {
  return {
    broad: signed(texture(noiseTile(), flat(at, 0.8, 0.6).mul(broad / BROAD)).r),
    fine: signed(texture(noiseTile(), flat(at, -0.9, 0.7).mul(fine / FINE)).g),
  }
}

/** Two unrelated fine noises, `frequency` features a metre, to roughen an upward normal with. */
export function grainNoise(at: Node<'vec3'>, frequency: number) {
  const read = texture(noiseTile(), flat(at, 0.8, 0.6).mul(frequency / FINE))
  return vec2(signed(read.g), signed(read.a))
}

/** How far water covers a leaf, from 0 to 1, in streaks of `at` features. */
export const filmNoise = (at: Node<'vec2'>) => texture(noiseTile(), at.div(BROAD)).b
