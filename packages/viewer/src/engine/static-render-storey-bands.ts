import type { BufferGeometry, Matrix4, Object3D } from 'three'
import type { BakedSlice, PoolSource } from './static-render-types'

/** A pool is culled as one box, so one that spans a tower draws all of it from every view. */
export const BAND_STOREYS = 5
/** What an extra draw must be able to save. Smaller bands are joined to their neighbour. */
export const MIN_BAND_TRIANGLES = 65536
/** Extra pools per bake, whatever the scene. Each also costs a draw in the shadow passes it is in. */
export const MAX_EXTRA_POOLS = 32

export type InstanceSource = {
  sliceKey: string
  gate: Object3D | null
  source: PoolSource | null
  worlds: Matrix4[]
}

function trianglesOf({ index, attributes }: BufferGeometry, range?: { count: number }): number {
  return (range?.count ?? index?.count ?? attributes.position!.count) / 3
}

/** Splits the instances of large pools into runs of storeys that can be culled apart. */
export class StoreyBands {
  private extra = MAX_EXTRA_POOLS
  /** Heights of the storeys, from the lowest. */
  private readonly storeys: number[]

  constructor(private readonly slices: ReadonlyMap<string, BakedSlice>) {
    const heights = [...slices.values()].filter(({ levelObj }) => levelObj).map((s) => s.bakedY)
    this.storeys = [...new Set(heights)].sort((a, b) => a - b)
  }

  private bandOf({ sliceKey, worlds }: InstanceSource): number {
    const slice = this.slices.get(sliceKey)
    const y = slice?.levelObj ? slice.bakedY : worlds[0]!.elements[13]!
    const above = this.storeys.findIndex((height) => height > y)
    const storey = above < 0 ? this.storeys.length - 1 : Math.max(0, above - 1)
    return Math.floor(storey / BAND_STOREYS)
  }

  split(
    sources: readonly InstanceSource[],
    geometry: BufferGeometry,
    range?: { count: number },
  ): (readonly InstanceSource[])[] {
    const triangles = trianglesOf(geometry, range)
    const cost = (list: readonly InstanceSource[]) =>
      list.reduce((sum, { worlds }) => sum + worlds.length * triangles, 0)
    if (this.extra === 0 || cost(sources) < 2 * MIN_BAND_TRIANGLES) return [sources]

    const byBand = new Map<number, InstanceSource[]>()
    for (const source of sources) {
      const band = this.bandOf(source)
      const list = byBand.get(band)
      if (list) list.push(source)
      else byBand.set(band, [source])
    }
    const bands: InstanceSource[][] = []
    for (const [, list] of [...byBand].sort(([a], [b]) => a - b)) {
      const below = bands.at(-1)
      const full = !below || cost(below) >= MIN_BAND_TRIANGLES
      if (full && bands.length <= this.extra) bands.push(list)
      else below!.push(...list)
    }
    const top = bands.at(-1)!
    if (bands.length > 1 && cost(top) < MIN_BAND_TRIANGLES) {
      bands.pop()
      bands.at(-1)!.push(...top)
    }
    this.extra -= bands.length - 1
    return bands
  }
}
