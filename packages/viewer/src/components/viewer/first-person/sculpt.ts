/** Signed distance to a form, in the units of its box: negative inside. */
export type Field = (x: number, y: number, z: number) => number
type Point = readonly [number, number, number]

const BLOCK = 8
const { abs, ceil, hypot, max, min } = Math

/** The union of two forms, their crease filled over `k`. */
export function smin(a: number, b: number, k: number) {
  const h = max(k - abs(a - b), 0) / k
  return min(a, b) - h * h * k * 0.25
}

/** Writes the outward normal of a field at a point into `out`, from four readings `e` away. */
export function normalAt(out: number[], field: Field, x: number, y: number, z: number, e: number) {
  const a = field(x + e, y - e, z - e)
  const b = field(x - e, y - e, z + e)
  const c = field(x - e, y + e, z - e)
  const d = field(x + e, y + e, z + e)
  const [nx, ny, nz] = [a - b - c + d, c + d - a - b, b + d - a - c]
  const length = hypot(nx, ny, nz) || 1
  out[0] = nx / length
  out[1] = ny / length
  out[2] = nz / length
}

/**
 * The surface of `field` within `lo`..`hi`, in even quads of about `step` (surface nets). The field
 * is read only near the surface, which it must not overstate its distance to.
 */
export function sculpt(field: Field, lo: Point, hi: Point, step: number) {
  const [nx, ny, nz] = [0, 1, 2].map((i) => ceil((hi[i]! - lo[i]!) / step / BLOCK) * BLOCK) as [
    number,
    number,
    number,
  ]
  const values = new Float32Array(nx * ny * nz)
  const node = (i: number, j: number, k: number) => i + nx * (j + ny * k)
  const at = (i: number, axis: number) => lo[axis]! + i * step
  // Halves a block until it holds no surface, or is a node of its own.
  const read = (i: number, j: number, k: number, size: number) => {
    const middle = (size - 1) / 2
    const about = field(at(i + middle, 0), at(j + middle, 1), at(k + middle, 2))
    if (size > 1 && abs(about) < (middle * Math.sqrt(3) + 1) * step) {
      const half = size / 2
      for (let c = 0; c < 8; c++)
        read(i + (c & 1) * half, j + ((c >> 1) & 1) * half, k + (c >> 2) * half, half)
      return
    }
    for (let c = k; c < k + size; c++)
      for (let b = j; b < j + size; b++)
        for (let a = i; a < i + size; a++) values[node(a, b, c)] = about
  }
  for (let k = 0; k < nz; k += BLOCK)
    for (let j = 0; j < ny; j += BLOCK) for (let i = 0; i < nx; i += BLOCK) read(i, j, k, BLOCK)

  const [position, index] = [[] as number[], [] as number[]]
  const vertices = new Int32Array(values.length).fill(-1)
  const corner = new Float32Array(8)
  for (let k = 0; k < nz - 1; k++)
    for (let j = 0; j < ny - 1; j++)
      for (let i = 0; i < nx - 1; i++) {
        const from = node(i, j, k)
        // Whole blocks are out of reach of the surface.
        if (abs(values[from]!) > step * BLOCK) continue
        let inside = 0
        for (let c = 0; c < 8; c++) {
          corner[c] = values[from + (c & 1) + nx * (((c >> 1) & 1) + ny * (c >> 2))]!
          if (corner[c]! < 0) inside++
        }
        if (inside === 0 || inside === 8) continue
        let [u, v, w, gx, gy, gz, crossings] = [0, 0, 0, 0, 0, 0, 0]
        for (let c = 0; c < 8; c++) {
          const value = corner[c]!
          gx += c & 1 ? value : -value
          gy += c & 2 ? value : -value
          gz += c & 4 ? value : -value
          for (let bit = 1; bit < 8; bit <<= 1) {
            if (c & bit || value < 0 === corner[c | bit]! < 0) continue
            const t = value / (value - corner[c | bit]!)
            u += bit === 1 ? t : c & 1
            v += bit === 2 ? t : (c >> 1) & 1
            w += bit === 4 ? t : c >> 2
            crossings++
          }
        }
        const x = at(i + u / crossings, 0)
        const y = at(j + v / crossings, 1)
        const z = at(k + w / crossings, 2)
        // The average lies near the surface: a step along the slope puts it there.
        const slope = max(hypot(gx, gy, gz), step * 2)
        const move = max(-step, min(step, (field(x, y, z) * step * 4) / slope)) / slope
        vertices[from] = position.length / 3
        position.push(x - gx * move, y - gy * move, z - gz * move)
      }

  const strides = [1, nx, nx * ny] as const
  for (let k = 1; k < nz - 1; k++)
    for (let j = 1; j < ny - 1; j++)
      for (let i = 1; i < nx - 1; i++) {
        const from = node(i, j, k)
        const inside = values[from]! < 0
        for (let axis = 0; axis < 3; axis++) {
          if (values[from + strides[axis]!]! < 0 === inside) continue
          const [u, v] = [strides[(axis + 1) % 3]!, strides[(axis + 2) % 3]!]
          const quad = [from - u - v, from - v, from, from - u].map((cell) => vertices[cell]!)
          const [a, b, c, d] = inside ? quad : quad.reverse()
          index.push(a!, b!, c!, a!, c!, d!)
        }
      }
  return { position, index }
}
