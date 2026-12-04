/** A box in element space: centred in X/Z, resting at Y=0. No rendering dependencies. */
export function box(width: number, depth: number, height: number) {
  const x = width / 2,
    z = depth / 2
  const faces = [
    [
      [1, 0, 0],
      [
        [x, 0, z],
        [x, 0, -z],
        [x, height, -z],
        [x, height, z],
      ],
    ],
    [
      [-1, 0, 0],
      [
        [-x, 0, -z],
        [-x, 0, z],
        [-x, height, z],
        [-x, height, -z],
      ],
    ],
    [
      [0, 1, 0],
      [
        [-x, height, z],
        [x, height, z],
        [x, height, -z],
        [-x, height, -z],
      ],
    ],
    [
      [0, -1, 0],
      [
        [-x, 0, -z],
        [x, 0, -z],
        [x, 0, z],
        [-x, 0, z],
      ],
    ],
    [
      [0, 0, 1],
      [
        [-x, 0, z],
        [x, 0, z],
        [x, height, z],
        [-x, height, z],
      ],
    ],
    [
      [0, 0, -1],
      [
        [x, 0, -z],
        [-x, 0, -z],
        [-x, height, -z],
        [x, height, -z],
      ],
    ],
  ] as const
  const positions: number[] = [],
    normals: number[] = [],
    indices: number[] = []
  for (const [normal, corners] of faces) {
    const start = positions.length / 3
    for (const corner of corners) {
      positions.push(...corner)
      normals.push(...normal)
    }
    indices.push(start, start + 1, start + 2, start, start + 2, start + 3)
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint16Array(indices),
    bounds: [-x, 0, -z, x, height, z] as const,
  }
}
