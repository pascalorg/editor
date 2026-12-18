import {
  PLANTING_CHUNK_PLANTS,
  PLANTING_MAX_TRIANGLES,
  type PlantingPlacement,
  type PlantingPlan,
  type PlantingSpecies,
  plantingArea,
  plantingBounds,
  plantingContains,
  plantingEdgeDistance,
  plantingGroundGeometry,
  plantingSurfaceHeight,
  type Rgb,
  randomStream,
} from '@pascal-app/core'
import { linearColor } from '../shared/foliage'
import { writePlantCopy } from './plant-prototypes'
import { SPRITES } from './plant-sprites'
import { type PlantWriter, plantWriter, writeCard } from './plant-writer'
import { plantParts, plantTriangles } from './plants'

const MAX_LITTER = 60
/** Autumn drops the leaves; by spring most have rotted in or been raked up. */
const LITTER = { spring: 0.4, summer: 1, autumn: 5, winter: 1.8 } as const

/** The soil surface, welded and smooth, textured in metres; and its edging, hard-edged. */
const SNOW_DEPTH = 0.035

export function bedGround(plan: PlantingPlan): { ground: PlantWriter; edging: PlantWriter } {
  const { node, outline, ground: site } = plan.input
  const ground = plantWriter()
  const edging = plantWriter()
  const welded = new Map<string, number>()
  const base = linearColor(node.ground === 'soil' ? '#594333' : '#49392b')
  plantingGroundGeometry(node, outline, site, (a, b, c, color, part) => {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const
    const n: Rgb = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    if (part === 'edging') {
      const length = Math.hypot(...n) || 1
      for (const p of [a, b, c]) {
        edging.index.push(edging.position.length / 3)
        edging.position.push(...p)
        edging.normal.push(n[0] / length, n[1] / length, n[2] / length)
        edging.color.push(...color)
      }
      return
    }
    const tone = color[0] / base[0]
    for (const p of [a, b, c]) {
      const key = `${p[0].toFixed(4)},${p[2].toFixed(4)}`
      let index = welded.get(key)
      if (index === undefined) {
        index = ground.position.length / 3
        welded.set(key, index)
        // Snow lies level with the edging and deepens inward.
        const depth =
          node.weather === 'snow'
            ? SNOW_DEPTH * Math.min(1, plantingEdgeDistance(outline, p[0], p[2]) / 0.3)
            : 0
        ground.position.push(p[0], p[1] + depth, p[2])
        ground.normal.push(0, 0, 0)
        ground.color.push(tone, tone, tone)
        ground.uv.push(p[0], -p[2])
      }
      for (let k = 0; k < 3; k++)
        ground.normal[index * 3 + k] = (ground.normal[index * 3 + k] as number) + (n[k] as number)
      ground.index.push(index)
    }
  })
  for (let i = 0; i < ground.normal.length; i += 3) {
    const n = ground.normal.slice(i, i + 3) as Rgb
    const length = Math.hypot(...n) || 1
    for (let k = 0; k < 3; k++) ground.normal[i + k] = (n[k] as number) / length
  }
  return { ground, edging }
}

/** A few fallen leaves and twigs on the soil between the plants. */
function writeLitter(out: PlantWriter, plan: PlantingPlan, count: number) {
  const { node, outline, ground } = plan.input
  const random = randomStream(node.seed + 977)
  const bounds = plantingBounds(outline)
  const surface = plantingSurfaceHeight(node, outline, ground)
  // Already flat on the soil, so nothing weighs it down further.
  out.bow = 0
  const lying = 0.014 + (node.weather === 'snow' ? SNOW_DEPTH : 0)
  for (let i = 0; i < count; i++) {
    const x = bounds.minX + random() * (bounds.maxX - bounds.minX)
    const z = bounds.minZ + random() * (bounds.maxZ - bounds.minZ)
    const size = 0.22 + 0.12 * random()
    const turn = random() * Math.PI * 2
    const value = 0.7 + 0.5 * random()
    if (!plantingContains(outline, x, z) || plantingEdgeDistance(outline, x, z) < size * 0.75)
      continue
    const y = surface(x, z)
    if (!Number.isFinite(y)) continue
    const axis: Rgb = [Math.cos(turn), 0, Math.sin(turn)]
    const color: Rgb = [value, value * 0.95, value * 0.9]
    writeCard(out, {
      sprite:
        node.season === 'autumn' || (node.season === 'winter' && i % 4 === 0)
          ? SPRITES.fallen
          : SPRITES.litter,
      root: [x - (axis[0] * size) / 2, y + lying, z - (axis[2] * size) / 2],
      axis,
      facing: [0, 1, 0],
      length: size,
      foot: color,
      tip: color,
      swayFoot: 0,
      swayTip: 0,
      rows: 1,
      columns: 1,
    })
  }
}

/** Position, normal, tint, atlas UV and sway of every plant, in chunks that can be culled. */
export function bedPlants(plan: PlantingPlan): PlantWriter[] {
  const { node, placements, outline, groundTriangles } = plan.input
  const species = (placement: PlantingPlacement) =>
    node.plants[placement.species] as PlantingSpecies
  // Two species of one habit in a bed take different sprites: salvia beside delphinium.
  const variants = node.plants.map(
    (plant, i) => node.plants.slice(0, i).filter((other) => other.habit === plant.habit).length,
  )
  const litter =
    node.ground === 'none'
      ? 0
      : Math.round(
          Math.min(MAX_LITTER, Math.round(Math.abs(plantingArea(outline)) * 2.2)) *
            LITTER[node.season] *
            (node.weather === 'snow' ? 0.2 : 1),
        )
  let fixed = groundTriangles + litter * 2
  let full = 0
  for (const placement of placements) {
    // Every plant is drawn as a copy of a full-scale shape, so it is counted at full scale.
    const drawn = { ...placement, scale: 1 }
    const parts = plantParts(species(placement), drawn, node.season, node.weather)
    fixed += parts.fixed
    full += plantTriangles({ ...parts, fixed: 0 }, 1)
  }
  const share = Math.min(1, Math.max(0, PLANTING_MAX_TRIANGLES - fixed) / Math.max(1, full))
  const chunks: PlantWriter[] = []
  for (let first = 0; first < placements.length; first += PLANTING_CHUNK_PLANTS) {
    const out = plantWriter()
    for (const placement of placements.slice(first, first + PLANTING_CHUNK_PLANTS))
      writePlantCopy(
        out,
        species(placement),
        placement,
        variants[placement.species] ?? 0,
        share,
        node.season,
        node.weather,
      )
    chunks.push(out)
  }
  if (litter) {
    // A bed with no room for a plant still has its fallen leaves.
    const out = chunks[0] ?? plantWriter()
    writeLitter(out, plan, litter)
    if (!chunks.length && (out.index.length || out.seasonal)) chunks.push(out)
  }
  return chunks
}
