import { expect, test } from 'bun:test'
import { type AnyNode, buildLawn, LawnNode, SiteNode } from '@pascal-app/core'
import { Color, type DataTexture, MeshStandardMaterial, SRGBColorSpace } from 'three'
import { buildLawnBladeBakeColors } from './bake-blade-colors'
import { disposeLawnBakeTexture } from './bake-textures'
import { swardTexture } from './turf-textures'

const TILE = 128
const PAGE = 1024

function grown(color: string, roughness: number) {
  const outline: [number, number][] = [
    [0, 0],
    [6, 0],
    [6, 6],
    [0, 6],
  ]
  const lawn = LawnNode.parse({ id: 'lawn_t', parentId: 'site_t', color, roughness, outline })
  const site = SiteNode.parse({ id: 'site_t', children: [lawn.id] })
  const nodes: Record<string, AnyNode> = { [site.id]: site, [lawn.id]: lawn }
  return { lawn, ...buildLawn(lawn, nodes) }
}

/** The mean linear colour of the leaves each tuft shows, as a share of the picked colour. */
function bladeShare({ lawn, blades }: ReturnType<typeof grown>, picked: number[]) {
  const baked = buildLawnBladeBakeColors(lawn, blades.traits)
  const tiles = new Map<string, number[]>()
  const sum = [0, 0, 0]
  const count = blades.traits.length / 4
  for (let blade = 0; blade < count; blade++) {
    const page = baked.pageFor(blade)
    const [u, v] = baked.uv(blade, 0, 0, 0.5)
    const left = Math.floor((u * PAGE) / TILE) * TILE
    const bottom = Math.floor((v * PAGE) / TILE) * TILE
    const key = `${page}:${left}:${bottom}`
    let mean = tiles.get(key)
    if (!mean) {
      const { data } = (baked.materials[page]!.map as DataTexture).image
      const total = [0, 0, 0]
      let leaves = 0
      for (let y = bottom; y < bottom + TILE; y++)
        for (let x = left; x < left + TILE; x++) {
          const at = (y * PAGE + x) * 4
          if (Number(data![at + 3]) < 128) continue
          const texel = new Color().setRGB(
            Number(data![at]) / 255,
            Number(data![at + 1]) / 255,
            Number(data![at + 2]) / 255,
            SRGBColorSpace,
          )
          leaves++
          for (const [i, value] of texel.toArray().entries()) total[i]! += value
        }
      mean = total.map((value) => value / leaves)
      tiles.set(key, mean)
    }
    for (const [i, value] of mean.entries()) sum[i]! += value / count
  }
  for (const material of baked.materials) {
    disposeLawnBakeTexture(material)
    material.dispose()
  }
  return sum.map((value, i) => value / picked[i]!)
}

function groundShare({ base }: ReturnType<typeof grown>, picked: number[]) {
  const lease = new MeshStandardMaterial()
  const sward = swardTexture(lease).image.data!
  let light = 0
  for (const value of sward) light += value / 255 / sward.length
  lease.dispose()
  const grain = light * 2.3 + 0.04
  return picked.map((channel, i) => {
    let sum = 0
    for (let at = i; at < base.colors.length; at += 3) sum += base.colors[at]!
    return ((sum / (base.colors.length / 3)) * grain) / channel
  })
}

const luminance = ([r = 0, g = 0, b = 0]: number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b

// Blades drew 0.75 of the light of the picked colour and the ground 0.57: a sunlit lawn came out a
// dark forest green (BUG-77).
test.each([
  ['#617c36', 0.2],
  ['#4f7a34', 0.2],
  ['#cdca48', 0.55],
])('a lawn of %s, roughness %p, is about as bright as its swatch', (color, roughness) => {
  const lawn = grown(color, roughness)
  const picked = new Color(color).toArray()
  const light = (share: number[]) =>
    luminance(share.map((value, i) => value * picked[i]!)) / luminance(picked)
  const blades = bladeShare(lawn, picked)
  const ground = groundShare(lawn, picked)
  expect(light(blades)).toBeGreaterThan(0.85)
  expect(light(blades)).toBeLessThan(1.05)
  // The ground sits a step deeper than the blades above it, and follows them: a lawn whose blades
  // were lifted alone would show where they end.
  expect(light(ground) / light(blades)).toBeGreaterThan(0.7)
  expect(light(ground) / light(blades)).toBeLessThan(0.82)
  // The balance saved scenes were picked against: greener than the swatch, never as yellow.
  for (const [r = 0, g = 1] of [blades, ground]) {
    expect(r / g).toBeGreaterThan(0.75)
    expect(r / g).toBeLessThan(0.88)
  }
})
