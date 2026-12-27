import type { NodePort } from '../../registry/types'
export type Point = readonly [number, number, number]
export const scale = (p: Point, s: number): Point => [p[0] * s, p[1] * s, p[2] * s]
/** XYZ Euler rotation, matching the authored fitting frame. */
export function rotate(p: Point, rotation: Point): Point {
  const [x, y, z] = p
  const [a, b, c] = rotation.map(Math.cos) as [number, number, number]
  const [d, e, f] = rotation.map(Math.sin) as [number, number, number]
  return [
    b * c * x - b * f * y + e * z,
    (a * f + d * e * c) * x + (a * c - d * e * f) * y - d * b * z,
    (d * f - a * e * c) * x + (d * c + a * e * f) * y + a * b * z,
  ]
}
export function transformPorts(
  ports: readonly NodePort[],
  offset: Point,
  rotation: Point,
): NodePort[] {
  return ports.map((port) => {
    const p = rotate(port.position, rotation)
    return {
      ...port,
      position: [p[0] + offset[0], p[1] + offset[1], p[2] + offset[2]],
      direction: rotate(port.direction, rotation),
    }
  })
}
