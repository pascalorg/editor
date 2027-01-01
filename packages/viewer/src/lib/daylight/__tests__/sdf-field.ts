import { makeBakeBoxesKernel } from '../ultra-sdf-kernels'
import { CELL_FAR, CELL_NEAR, GRID_FAR, GRID_NEAR } from '../ultra-sdf-scene'
import { type CpuTexture, compileWgsl } from './wgsl-cpu'

type Vec = readonly number[]
/** A box from its lowest to its highest corner. Walls and floors are `structural`. */
export type Solid = { min: Vec; max: Vec; structural?: boolean; colour?: Vec }

/** A volume whose voxels `fill` works out as they are read, filtered as the GPU does. */
export function trilinear(
  grid: readonly number[],
  fill: (id: number[]) => number[],
): Required<CpuTexture> {
  const voxels = new Map<string, number[]>()
  const voxel = (id: number[]) => {
    const key = id.join()
    if (!voxels.has(key)) voxels.set(key, fill(id))
    return voxels.get(key)!
  }
  return {
    size: [...grid],
    load: voxel,
    sample(coord) {
      const p = coord.map((v, i) => v * grid[i]! - 0.5)
      const out = [0, 0, 0, 0]
      for (let corner = 0; corner < 8; corner++) {
        let weight = 1
        const id = p.map((v, i) => {
          const high = (corner >> i) & 1
          const part = v - Math.floor(v)
          weight *= high ? part : 1 - part
          return Math.min(Math.max(Math.floor(v) + high, 0), grid[i]! - 1)
        })
        if (weight > 0) for (const [i, v] of voxel(id).entries()) out[i]! += v * weight
      }
      return out
    },
  }
}

/** A cascade of the distance field about `centre`, as the shipped kernel bakes it, a voxel at a time. */
function cascade(
  solids: Solid[],
  centre: Vec,
  cell: number,
  grid: readonly [number, number, number],
): CpuTexture {
  const kernel = makeBakeBoxesKernel(cell, grid) as unknown as { code: string }
  const { bakeBoxes } = compileWgsl(kernel.code)
  const rows = solids.map(({ min, max, structural, colour }) => [
    [...min.map((v, i) => (v + max[i]!) / 2 - centre[i]!), 1],
    [...min.map((v, i) => (max[i]! - v) / 2), 0],
    [...(colour ?? [0.5, 0.5, 0.5]), structural ? 1 : 0],
  ])
  const table = { load: ([x, y]: number[]) => rows[y!]![x!]! }
  return trilinear(grid, (id) => bakeBoxes!(id, table, rows.length) as number[])
}

/** Both cascades of the field of `solids`, about one centre. */
export const sdfField = (solids: Solid[], centre: Vec) => ({
  near: cascade(solids, centre, CELL_NEAR, GRID_NEAR),
  far: cascade(solids, centre, CELL_FAR, GRID_FAR),
})
