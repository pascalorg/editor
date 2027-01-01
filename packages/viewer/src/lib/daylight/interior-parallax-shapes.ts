import { Color, type Matrix4, type Object3D, Matrix4 as Transform, Vector3 } from 'three'
import { type NodePart, visitNodeParts } from './node-parts'
import { meshAlbedo } from './surface-albedo'

/** Cells along each side of a piece: enough to tell a mattress from its headboard. */
const CELLS = 8
const COUNT = CELLS ** 3
/** Triangles read of one piece at most. */
const MOST_TRIANGLES = 3000
/** Full cells that make a box: a headboard or a back, but not a rope, a rail or a leg. */
const LEAST_MATTER = 16

/** Part of a piece, in shares of its size: x and z about its middle, y from its foot. */
export type Part = { low: Vector3; high: Vector3; color: Color }

const cell = (x: number, y: number, z: number) => (y * CELLS + z) * CELLS + x

/**
 * The box with the most matter for the least air in a grid of weights: matter counts for its weight,
 * air against it. Null when nothing is left.
 */
function bestBox(weights: Float32Array): [number[], number[]] | null {
  const side = CELLS + 1
  const sums = new Float32Array(side ** 3)
  const at = (x: number, y: number, z: number) => (y * side + z) * side + x
  for (let y = 1; y < side; y++)
    for (let z = 1; z < side; z++) {
      let row = 0
      for (let x = 1; x < side; x++) {
        row += weights[cell(x - 1, y - 1, z - 1)]!
        sums[at(x, y, z)] =
          row + sums[at(x, y - 1, z)]! + sums[at(x, y, z - 1)]! - sums[at(x, y - 1, z - 1)]!
      }
    }
  let most = 0
  let found: [number[], number[]] | null = null
  for (let y0 = 0; y0 < CELLS; y0++)
    for (let y1 = y0 + 1; y1 <= CELLS; y1++)
      for (let z0 = 0; z0 < CELLS; z0++)
        for (let z1 = z0 + 1; z1 <= CELLS; z1++) {
          // Along x, the best stretch of a row is a single pass.
          const upTo = (x: number) =>
            sums[at(x, y1, z1)]! -
            sums[at(x, y0, z1)]! -
            sums[at(x, y1, z0)]! +
            sums[at(x, y0, z0)]!
          let least = 0
          let from = 0
          for (let x = 1; x <= CELLS; x++) {
            const sum = upTo(x)
            if (sum - least > most + 1e-4) {
              most = sum - least
              found = [
                [from, y0, z0],
                [x, y1, z1],
              ]
            }
            if (sum < least) {
              least = sum
              from = x
            }
          }
        }
  return found
}

/** One or two boxes that stand for the matter in a grid, largest first. */
export function partsOf(matter: Uint8Array): Omit<Part, 'color'>[] {
  const weights = Float32Array.from(matter, (full) => (full ? 1 : -1))
  const parts: Omit<Part, 'color'>[] = []
  while (parts.length < 2) {
    const box = bestBox(weights)
    if (!box) break
    const [[x0, y0, z0], [x1, y1, z1]] = box as [[number, number, number], [number, number, number]]
    let held = 0
    for (let y = y0; y < y1; y++)
      for (let z = z0; z < z1; z++)
        for (let x = x0; x < x1; x++) {
          held += Math.max(0, weights[cell(x, y, z)]!)
          weights[cell(x, y, z)] = 0
        }
    if (held < LEAST_MATTER) break
    parts.push({
      low: new Vector3(x0, y0, z0).divideScalar(CELLS),
      high: new Vector3(x1, y1, z1).divideScalar(CELLS),
    })
  }
  return parts
}

const [a, b, c, p] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()]

/**
 * The parts of an item as its meshes draw it, each in the mean finish of what it holds. Glass is
 * left out. Null while no mesh has loaded.
 */
export function shapeOf(
  object: Object3D,
  matrix: Matrix4,
  size: readonly [number, number, number],
): Part[] | null {
  // The scale may sit on the item or on the model inside it.
  const scale = new Vector3().setFromMatrixScale(matrix)
  const [width, height, depth] = [size[0] / scale.x, size[1] / scale.y, size[2] / scale.z]
  const meshes: { mesh: NodePart; albedo: Color; count: number }[] = []
  let triangles = 0
  let loaded = false
  visitNodeParts(object, (mesh) => {
    const position = mesh.geometry.getAttribute('position')
    if (!position) return
    loaded = true
    const albedo = meshAlbedo(mesh)
    if (!albedo) return
    const count = Math.floor((mesh.geometry.index?.count ?? position.count) / 3)
    meshes.push({ mesh, albedo, count })
    triangles += count
  })
  if (!triangles) return loaded ? [] : null

  const step = Math.max(1, triangles / MOST_TRIANGLES)
  const [lowest, highest] = [
    new Int8Array(CELLS ** 2).fill(CELLS),
    new Int8Array(CELLS ** 2).fill(-1),
  ]
  const finish = new Float32Array(COUNT * 4)
  const inverse = matrix.clone().invert()
  const local = new Transform()
  for (const { mesh, albedo, count } of meshes) {
    local.multiplyMatrices(inverse, mesh.matrixWorld)
    const { index } = mesh.geometry
    const position = mesh.geometry.getAttribute('position')
    for (let t = 0; t < count; t += step) {
      const first = Math.floor(t) * 3
      for (const [i, corner] of [a, b, c].entries())
        corner
          .fromBufferAttribute(position, index ? index.getX(first + i) : first + i)
          .applyMatrix4(local)
      const area = b.clone().sub(a).cross(p.copy(c).sub(a)).length() * step
      // As many points as the triangle spans cells, so that a large flat top leaves no holes.
      const reach = Math.max(
        a.distanceTo(b) / Math.min(width, depth),
        a.distanceTo(c) / Math.min(width, depth),
      )
      const cuts = Math.min(12, Math.max(1, Math.ceil(reach * CELLS)))
      for (let u = 0; u < cuts; u++)
        for (let v = 0; v < cuts - u; v++) {
          const [s, r] = [(u + 1 / 3) / cuts, (v + 1 / 3) / cuts]
          p.copy(a)
            .multiplyScalar(1 - s - r)
            .addScaledVector(b, s)
            .addScaledVector(c, r)
          const x = Math.floor((p.x / width + 0.5) * CELLS)
          const y = Math.min(CELLS - 1, Math.max(0, Math.floor((p.y / height) * CELLS)))
          const z = Math.floor((p.z / depth + 0.5) * CELLS)
          if (x < 0 || z < 0 || x >= CELLS || z >= CELLS) continue
          const column = z * CELLS + x
          lowest[column] = Math.min(lowest[column]!, y)
          highest[column] = Math.max(highest[column]!, y)
          const o = cell(x, y, z) * 4
          const weight = area / cuts ** 2
          finish[o] = finish[o]! + albedo.r * weight
          finish[o + 1] = finish[o + 1]! + albedo.g * weight
          finish[o + 2] = finish[o + 2]! + albedo.b * weight
          finish[o + 3] = finish[o + 3]! + weight
        }
    }
  }
  // Between its lowest and highest skin a column is full: a mattress, but not the air below a table.
  const matter = new Uint8Array(COUNT)
  for (let column = 0; column < CELLS ** 2; column++)
    for (let y = lowest[column]!; y <= highest[column]!; y++) matter[y * CELLS ** 2 + column] = 1

  return partsOf(matter).map(({ low, high }) => {
    const sum = [0, 0, 0, 0]
    for (let y = low.y * CELLS; y < high.y * CELLS; y++)
      for (let z = low.z * CELLS; z < high.z * CELLS; z++)
        for (let x = low.x * CELLS; x < high.x * CELLS; x++)
          for (let i = 0; i < 4; i++) sum[i]! += finish[cell(x, y, z) * 4 + i]!
    const [red, green, blue, weight] = sum as [number, number, number, number]
    return {
      low,
      high,
      color: new Color(red, green, blue).multiplyScalar(1 / Math.max(weight, 1e-9)),
    }
  })
}
