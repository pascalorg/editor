import type { PlainMeshPart } from '@pascal-app/core/geometry'

/**
 * Centered extrusion of a normalized cutting pattern. The section contains
 * XY loops (clockwise on the lower cap, counterclockwise for openings),
 * triangle indices on each cap and one diagonal choice per side. Preserve
 * the triangulation because it controls smooth vertex normals on mitered
 * edges. There are no stored 3D positions, side triangles or normals.
 */
export function cutStock(
  section: string,
  length: number,
  breadth: number,
  thickness: number,
  bevelX = 0,
  bevelY = 0,
): PlainMeshPart {
  if (section.length > 262144) throw new Error('Oversized stock section')
  const data: unknown = JSON.parse(section)
  if (!Array.isArray(data) || data.length !== 4) throw new Error('Invalid stock section')
  const [loops, back, front, diagonals] = data
  if (
    !Array.isArray(loops) ||
    !loops.length ||
    loops.some(
      (loop) =>
        !Array.isArray(loop) ||
        loop.length < 6 ||
        loop.length % 2 ||
        loop.some(
          (x: unknown) => typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 0.500001,
        ),
    )
  )
    throw new Error('Invalid stock loop')
  const xy: number[] = loops.flat()
  const count = xy.length / 2
  const cap = (a: unknown): a is number[] =>
    Array.isArray(a) &&
    a.length >= 3 &&
    a.length % 3 === 0 &&
    a.every((i) => Number.isInteger(i) && i >= 0 && i < count)
  if (
    count > 16384 ||
    !cap(back) ||
    !cap(front) ||
    typeof diagonals !== 'string' ||
    diagonals.length !== count ||
    /[^01]/.test(diagonals)
  )
    throw new Error('Invalid stock topology')
  const positions = new Float32Array(18 * count)
  const normals = new Float32Array(positions.length)
  const uvs = new Float32Array(12 * count)
  const half = thickness / 2
  for (let i = 0; i < 2 * count; i++) {
    const j = (i % count) * 2
    const x = xy[j]! * length,
      y = xy[j + 1]! * breadth
    const z = i < count ? -half : half
    positions.set([x + z * bevelX, y + z * bevelY, z], 3 * i)
    uvs.set([x, y], 2 * i)
  }
  if (!positions.every(Number.isFinite)) throw new Error('Invalid stock dimensions')
  const indices = [...back, ...front.map((i) => i + count)]
  let offset = 0
  for (const loop of loops) {
    const size = loop.length / 2
    for (let i = 0; i < size; i++) {
      const a = offset + i,
        b = offset + ((i + 1) % size),
        c = a + count,
        d = b + count
      if (diagonals[a] === '1') indices.push(b, a, d, d, a, c)
      else indices.push(b, a, c, b, c, d)
    }
    offset += size
  }
  // Use the same area weighting as indexed BufferGeometry.computeVertexNormals.
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i]! * 3,
      b = indices[i + 1]! * 3,
      c = indices[i + 2]! * 3
    const x = positions[b]! - positions[a]!,
      y = positions[b + 1]! - positions[a + 1]!,
      z = positions[b + 2]! - positions[a + 2]!
    const u = positions[c]! - positions[a]!,
      v = positions[c + 1]! - positions[a + 1]!,
      w = positions[c + 2]! - positions[a + 2]!
    for (const k of [a, b, c]) {
      normals[k] = normals[k]! + y * w - z * v
      normals[k + 1] = normals[k + 1]! + z * u - x * w
      normals[k + 2] = normals[k + 2]! + x * v - y * u
    }
  }
  for (let i = 0; i < 6 * count; i += 3) {
    const d = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!)
    if (!d || !Number.isFinite(d)) throw new Error('Degenerate stock section')
    for (let j = i; j < i + 3; j++) normals[j] = normals[j]! / d
  }
  // Duplicate just the rim for UV seams after averaging normals. A bevel
  // shifts the upper edge along U and increases the perpendicular span.
  // Flatten each parallelogram isometrically rather than projecting to XY.
  let sideIndex = back.length + front.length
  offset = 0
  for (const loop of loops) {
    const size = loop.length / 2
    for (let i = 0; i < size; i++) {
      const a = offset + i
      const b = offset + ((i + 1) % size)
      const base = 2 * count + 4 * a
      const dx = positions[b * 3]! - positions[a * 3]!
      const dy = positions[b * 3 + 1]! - positions[a * 3 + 1]!
      const width = Math.hypot(dx, dy)
      if (!width) throw new Error('Degenerate stock edge')
      const projection = (thickness * (bevelX * dx + bevelY * dy)) / width
      const height = thickness * Math.hypot(1, (bevelX * dy - bevelY * dx) / width)
      uvs.set([0, 0, width, 0, projection, height, width + projection, height], base * 2)
      for (let j = 0; j < 4; j++) {
        const from = ((j % 2 ? b : a) + (j >= 2 ? count : 0)) * 3
        positions.copyWithin((base + j) * 3, from, from + 3)
        normals.copyWithin((base + j) * 3, from, from + 3)
      }
      for (let j = 0; j < 6; j++) {
        const id = indices[sideIndex]!
        indices[sideIndex++] = base + (id >= count ? 2 : 0) + (id % count === b ? 1 : 0)
      }
    }
    offset += size
  }
  if (!uvs.every(Number.isFinite)) throw new Error('Invalid stock mapping')
  const x = length / 2 + half * Math.abs(bevelX),
    y = breadth / 2 + half * Math.abs(bevelY)
  return {
    partId: 'stock',
    materialSlot: 'body',
    positions,
    normals,
    uvs,
    indices: 6 * count > 65536 ? new Uint32Array(indices) : new Uint16Array(indices),
    bounds: [-x, -y, -half, x, y, half],
  }
}
