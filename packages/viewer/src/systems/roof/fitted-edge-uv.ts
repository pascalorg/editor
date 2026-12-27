import type { RoofSegmentNode } from '@pascal-app/core'

// A top-down projection can map a vertical edge to a line. Split just those
// corners, leaving the original points, useful UVs and face order intact.
// Project onto the dominant vertical plane in the parent roof frame. Where
// two returns share a face they sample the same texels even at different yaws.
export function fittedEdgeUVs(
  node: RoofSegmentNode,
  points: Float32Array,
  indices: number[],
  uvs: number[],
) {
  // Use unscaled source coordinates to classify a seam. Pitch adds a
  // vertical shear and cannot change which faces are vertical. Reclassifying
  // rounded display positions would make indices jump during a pitch drag.
  const original = node.fittedSurface!.positions
  const cos = Math.cos(node.rotation),
    sin = Math.sin(node.rotation)
  const positions: number[] = [],
    coordinates: number[] = []
  let remapped: number[] | undefined
  const split = new Map<string, number>()
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]!,
      b = indices[i + 1]!,
      c = indices[i + 2]!
    const uvArea =
      (uvs[2 * b]! - uvs[2 * a]!) * (uvs[2 * c + 1]! - uvs[2 * a + 1]!) -
      (uvs[2 * c]! - uvs[2 * a]!) * (uvs[2 * b + 1]! - uvs[2 * a + 1]!)
    if (Math.abs(uvArea) > 1e-10) continue
    const ax = original[3 * a]!,
      ay = original[3 * a + 1]!,
      az = original[3 * a + 2]!
    const x = original[3 * b]! - ax,
      y = original[3 * b + 1]! - ay,
      z = original[3 * b + 2]! - az
    const X = original[3 * c]! - ax,
      Y = original[3 * c + 1]! - ay,
      Z = original[3 * c + 2]! - az
    const nx = y * Z - z * Y,
      ny = z * X - x * Z,
      nz = x * Y - y * X
    const horizontal = Math.hypot(nx, nz)
    if (horizontal < 1e-9 || Math.abs(ny) > horizontal * 0.0001) continue
    const alongX = Math.abs(nx * cos + nz * sin) < Math.abs(nz * cos - nx * sin)
    remapped ??= indices.slice()
    for (let j = i; j < i + 3; j++) {
      const k = indices[j]!
      const key = [
        k,
        alongX,
        Math.round((1000 * nx) / horizontal),
        Math.round((1000 * nz) / horizontal),
      ].join('/')
      let index = split.get(key)
      if (index === undefined) {
        index = (points.length + positions.length) / 3
        split.set(key, index)
        const px = points[3 * k]!,
          py = points[3 * k + 1]!,
          pz = points[3 * k + 2]!
        positions.push(px, py, pz)
        coordinates.push(
          alongX ? node.position[0] + px * cos + pz * sin : node.position[2] + pz * cos - px * sin,
          node.position[1] + py,
        )
      }
      remapped[j] = index
    }
  }
  if (!remapped) return { points, indices, uvs }
  const vertices = new Float32Array(points.length + positions.length)
  vertices.set(points)
  vertices.set(positions, points.length)
  const texture = new Float32Array(uvs.length + coordinates.length)
  texture.set(uvs)
  texture.set(coordinates, uvs.length)
  return { points: vertices, indices: remapped, uvs: texture }
}
