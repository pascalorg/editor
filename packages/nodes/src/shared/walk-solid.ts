import { Box3, BufferAttribute, BufferGeometry, Vector3 } from 'three'

/** Solids that stop a walker, for kinds that are drawn as leaves: a few faces each. */

export type Point = [x: number, y: number, z: number]

/**
 * The walker's capsule floats 0.5 m over the ground on a 0.25 m radius, so it steps onto anything
 * lower than their sum. A knee-high shrub gets a solid of this height: it stops the walker
 * instead of lifting them over the bed.
 */
const BLOCKING_HEIGHT = 0.75
/** Below this a plant or a hedge is stepped over, like the lawn. */
export const STEP_OVER_HEIGHT = 0.3
export const EMBED = 0.1

export const blockingHeight = (height: number) =>
  height < STEP_OVER_HEIGHT ? height : Math.max(height, BLOCKING_HEIGHT)

export class SolidWriter {
  private readonly positions: number[] = []
  private readonly normals: number[] = []

  triangle(a: Point, b: Point, c: Point): void {
    const [ux, uy, uz] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    const [vx, vy, vz] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    const n: Point = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
    const length = Math.hypot(...n)
    if (length === 0) return
    this.positions.push(...a, ...b, ...c)
    for (let i = 0; i < 3; i++) this.normals.push(n[0] / length, n[1] / length, n[2] / length)
  }

  quad(a: Point, b: Point, c: Point, d: Point): void {
    this.triangle(a, b, c)
    this.triangle(a, c, d)
  }

  /** An upright closed prism around `x, z`. */
  prism(x: number, z: number, radius: number, bottom: number, top: number, sides: number): void {
    const ring = Array.from({ length: sides }, (_, i) => {
      const angle = (i / sides) * Math.PI * 2
      return [x + Math.cos(angle) * radius, z + Math.sin(angle) * radius] as const
    })
    for (let i = 0; i < sides; i++) {
      const [ax, az] = ring[i]!
      const [bx, bz] = ring[(i + 1) % sides]!
      this.quad([ax, bottom, az], [ax, top, az], [bx, top, bz], [bx, bottom, bz])
      if (i === 0 || i === sides - 1) continue
      const [ox, oz] = ring[0]!
      this.triangle([ox, top, oz], [bx, top, bz], [ax, top, az])
      this.triangle([ox, bottom, oz], [ax, bottom, az], [bx, bottom, bz])
    }
  }

  build(): BufferGeometry | null {
    if (this.positions.length === 0) return null
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(this.positions), 3))
    geometry.setAttribute('normal', new BufferAttribute(new Float32Array(this.normals), 3))
    return geometry
  }
}

export function solid(write: (out: SolidWriter) => void): BufferGeometry | null {
  const out = new SolidWriter()
  write(out)
  const geometry = out.build()
  if (geometry) geometry.userData.walkObstacle = true
  return geometry
}

/** The ground's height is only read when the shape is built, so the column stays open. */
export function columnBounds(points: Iterable<readonly [number, number]>, reach: number): Box3 {
  const bounds = new Box3()
  const point = new Vector3()
  for (const [x, z] of points) bounds.expandByPoint(point.set(x, 0, z))
  bounds.min.set(bounds.min.x - reach, -Number.MAX_VALUE, bounds.min.z - reach)
  bounds.max.set(bounds.max.x + reach, Number.MAX_VALUE, bounds.max.z + reach)
  return bounds
}
