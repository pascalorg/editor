import type { PlantingNode, PlantingPlacement, PlantingSpecies } from '@pascal-app/core'
import { type PlantWriter, plantWriter } from './plant-writer'
import { plantStature } from './planting-bodies'
import { writePlant } from './plants'

type Season = PlantingNode['season']
type Weather = PlantingNode['weather']

/** Distinct shapes per species in one bed; turning, scaling and tinting each plant hides repeats. */
export const PROTOTYPE_SEEDS = 3
/** Budget shares snap down to powers of this, so beds of similar size share their plants. */
const SHARE_STEP = 0.8
/** Enough looks for a large garden; past it the cache starts over rather than growing. */
const LIBRARY_LIMIT = 512

type Prototype = { writer: PlantWriter; stature: number }

const library = new Map<string, Prototype>()

/** The largest step of the ladder at or below `share`, so a bed never draws over its budget. */
export function shareLevel(share: number): number {
  if (share >= 1) return 1
  if (share <= 0) return 0
  return SHARE_STEP ** Math.ceil(Math.log(share) / Math.log(SHARE_STEP))
}

function hash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return h >>> 0
}

/** A hash of a plant's seed to [0, 1), so each copy of a shape turns and shades its own way. */
function fraction(seed: number, salt: number) {
  return (Math.imul((seed >>> 0) ^ salt, 0x9e3779b1) >>> 0) / 0x100000000
}

/** One plant at the origin and full scale, written once and copied into every bed that grows it. */
function plantPrototype(
  species: PlantingSpecies,
  variant: number,
  season: Season,
  weather: Weather,
  share: number,
  slot: number,
): Prototype {
  const look = JSON.stringify([species, variant, season, weather, share])
  const key = `${look}#${slot}`
  let prototype = library.get(key)
  if (prototype) return prototype
  if (library.size >= LIBRARY_LIMIT) library.clear()
  const placement = {
    x: 0,
    y: 0,
    z: 0,
    species: 0,
    layer: species.layer,
    radius: 0,
    scale: 1,
    seed: (hash(look) + slot * 7919) >>> 0,
  }
  const writer = plantWriter()
  writePlant(writer, species, placement, variant, share, season, weather)
  prototype = { writer, stature: plantStature(species, placement) }
  library.set(key, prototype)
  return prototype
}

/** `rise` scales heights, which follow a plant's own stature rather than its spread scale. */
function copy(out: PlantWriter, from: PlantWriter, placement: PlantingPlacement, rise: number) {
  const turn = fraction(placement.seed, 0x51) * Math.PI * 2
  const cos = Math.cos(turn)
  const sin = Math.sin(turn)
  const { x, y, z, scale } = placement
  const tint = 0.92 + 0.16 * fraction(placement.seed, 0xa7)
  // Normals of a shape stretched by (scale, rise, scale) lean by scale / rise.
  const lean = scale / rise
  const base = out.position.length / 3
  const { position, normal, color } = from
  for (let i = 0; i < position.length; i += 3) {
    const px = position[i] as number
    const pz = position[i + 2] as number
    out.position.push(
      x + (cos * px + sin * pz) * scale,
      y + (position[i + 1] as number) * rise,
      z + (cos * pz - sin * px) * scale,
    )
    const nx = normal[i] as number
    const nz = normal[i + 2] as number
    const ny = (normal[i + 1] as number) * lean
    const length = lean === 1 ? 1 : Math.hypot(nx, ny, nz) || 1
    out.normal.push((cos * nx + sin * nz) / length, ny / length, (cos * nz - sin * nx) / length)
    out.color.push(
      Math.min(1, (color[i] as number) * tint),
      Math.min(1, (color[i + 1] as number) * tint),
      Math.min(1, (color[i + 2] as number) * tint),
    )
  }
  for (const u of from.uv) out.uv.push(u)
  for (const sway of from.sway) out.sway.push(sway * scale)
  for (const index of from.index) out.index.push(base + index)
}

/** Appends a plant as a turned, scaled and tinted copy of one of its species' few shapes. */
export function writePlantCopy(
  out: PlantWriter,
  species: PlantingSpecies,
  placement: PlantingPlacement,
  variant: number,
  share: number,
  season: Season,
  weather: Weather,
) {
  const slot = (placement.seed >>> 0) % PROTOTYPE_SEEDS
  const prototype = plantPrototype(species, variant, season, weather, shareLevel(share), slot)
  const { writer } = prototype
  const rise = plantStature(species, placement) / prototype.stature
  copy(out, writer, placement, rise)
  if (writer.seasonal) {
    out.seasonal ??= plantWriter()
    copy(out.seasonal, writer.seasonal, placement, rise)
  }
  if (writer.snow) {
    out.snow ??= plantWriter()
    copy(out.snow, writer.snow, placement, rise)
  }
}
