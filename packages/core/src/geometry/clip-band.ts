import { geometryBounds, geometryBufferHash } from './buffers'
import { geometryHash } from './hash'
import type { PlainGeometryResult, PlainMeshPart } from './types'

type Vertex = number[]
type Triangle = { vertices: Vertex[]; subId?: string }
type Segment = [Vertex, Vertex]
const EPS = 1e-7

function mix(a: Vertex, b: Vertex, t: number): Vertex {
  return a.map((value, i) => value + (b[i]! - value) * t)
}

function cut(triangles: Triangle[], y: number, sign: number, uvOffsets: number[]): Triangle[] {
  const output: Triangle[] = []
  const segments: Segment[] = []
  for (const { vertices, subId } of triangles) {
    const polygon: Vertex[] = []
    const crossings: Vertex[] = []
    for (let i = 0; i < vertices.length; i++) {
      const a = vertices[i]!,
        b = vertices[(i + 1) % vertices.length]!
      const da = (a[1]! - y) * sign,
        db = (b[1]! - y) * sign
      if (da >= 0) polygon.push(a)
      if ((da < 0 && db > 0) || (da > 0 && db < 0)) {
        const vertex = mix(a, b, da / (da - db))
        vertex[1] = y
        polygon.push(vertex)
        crossings.push(vertex)
      } else if (da === 0) crossings.push(a)
    }
    if (vertices.some((v) => (v[1]! - y) * sign < 0) && crossings.length === 2)
      segments.push([crossings[0]!, crossings[1]!])
    for (let i = 1; i < polygon.length - 1; i++)
      output.push({ vertices: [polygon[0]!, polygon[i]!, polygon[i + 1]!], subId })
  }
  // Only closed cross sections get caps. Pairing crossings in each X strip preserves
  // concavities, disconnected solids and holes without bridging across empty space.
  const degree = new Map<string, number>()
  const key = (v: Vertex) => `${Math.round(v[0]! / EPS)},${Math.round(v[2]! / EPS)}`
  const unique = new Map<string, Segment>()
  for (const [a, b] of segments) {
    const ka = key(a),
      kb = key(b)
    if (ka !== kb) unique.set([ka, kb].sort().join(':'), [a, b])
  }
  const edges = [...unique.values()]
  for (const edge of edges) for (const v of edge) degree.set(key(v), (degree.get(key(v)) ?? 0) + 1)
  if (!edges.length || [...degree.values()].some((n) => n !== 2)) return output
  const xs = [...new Set(edges.flatMap(([a, b]) => [a[0]!, b[0]!]))].sort((a, b) => a - b)
  const at = ([a, b]: Segment, x: number) => mix(a, b, (x - a[0]!) / (b[0]! - a[0]!))
  for (let i = 1; i < xs.length; i++) {
    const left = xs[i - 1]!,
      right = xs[i]!
    if (right - left < EPS) continue
    const mid = (left + right) / 2
    const crossing = edges
      .filter(([a, b]) => mid > Math.min(a[0]!, b[0]!) && mid < Math.max(a[0]!, b[0]!))
      .sort((a, b) => at(a, mid)[2]! - at(b, mid)[2]!)
    for (let j = 0; j + 1 < crossing.length; j += 2) {
      const quad = [
        at(crossing[j]!, left),
        at(crossing[j]!, right),
        at(crossing[j + 1]!, right),
        at(crossing[j + 1]!, left),
      ]
      for (const v of quad) {
        v[1] = y
        v[3] = 0
        v[4] = -sign
        v[5] = 0
        // Cap UVs are measured in metres in the cut plane.
        for (const offset of uvOffsets) {
          v[offset] = v[0]!
          v[offset + 1] = v[2]!
        }
      }
      for (const indices of [
        [0, 1, 2],
        [0, 2, 3],
      ]) {
        const vertices = indices.map((index) => quad[index]!)
        if (sign < 0) vertices.reverse()
        output.push({ vertices })
      }
    }
  }
  return output
}

function determinant(m: ArrayLike<number>): number {
  return (
    m[0]! * (m[5]! * m[10]! - m[9]! * m[6]!) -
    m[4]! * (m[1]! * m[10]! - m[9]! * m[2]!) +
    m[8]! * (m[1]! * m[6]! - m[5]! * m[2]!)
  )
}

function transformed(v: Vertex, m: ArrayLike<number>): Vertex {
  const [x, y, z, nx, ny, nz] = v as [number, number, number, number, number, number]
  const a = m[0]!,
    b = m[4]!,
    c = m[8]!,
    d = m[1]!,
    e = m[5]!,
    f = m[9]!,
    g = m[2]!,
    h = m[6]!,
    i = m[10]!
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
  const normal = [
    ((e * i - f * h) * nx + (f * g - d * i) * ny + (d * h - e * g) * nz) / det,
    ((c * h - b * i) * nx + (a * i - c * g) * ny + (b * g - a * h) * nz) / det,
    ((b * f - c * e) * nx + (c * d - a * f) * ny + (a * e - b * d) * nz) / det,
  ]
  const length = Math.hypot(...normal) || 1
  return [
    a * x + b * y + c * z + m[12]!,
    d * x + e * y + f * z + m[13]!,
    g * x + h * y + i * z + m[14]!,
    ...normal.map((n) => n / length),
    ...v.slice(6),
  ]
}

/** Clips in result coordinates, baking part/instance transforms and capping closed parts. */
export function clipPlainGeometryToBand(
  result: PlainGeometryResult,
  band: readonly [number, number],
): PlainGeometryResult {
  if (!band.every(Number.isFinite) || band[0] >= band[1]) throw new Error('Invalid vertical band')
  const parts: PlainMeshPart[] = []
  for (const part of result.parts) {
    for (
      let instance = 0;
      instance < (part.instanceMatrices ? part.instanceMatrices.length / 16 : 1);
      instance++
    ) {
      const matrices: ArrayLike<number>[] = []
      if (part.localMatrix) matrices.push(part.localMatrix)
      if (part.instanceMatrices)
        matrices.push(part.instanceMatrices.subarray(instance * 16, instance * 16 + 16))
      let parent = part.parentId
      while (parent) {
        const group = result.groups?.find((g) => g.id === parent)
        if (!group) break
        matrices.push(group.matrix)
        parent = group.parentId
      }
      const determinants = matrices.map(determinant)
      if (determinants.some((det) => !Number.isFinite(det) || det === 0)) continue
      const mirrored = determinants.reduce((sign, det) => sign * Math.sign(det), 1) < 0
      const read = (index: number): Vertex => {
        let v = [
          ...part.positions.subarray(index * 3, index * 3 + 3),
          ...part.normals.subarray(index * 3, index * 3 + 3),
          ...(part.uvs?.subarray(index * 2, index * 2 + 2) ?? []),
          ...(part.uvs2?.subarray(index * 2, index * 2 + 2) ?? []),
          ...(part.colors?.subarray(index * 3, index * 3 + 3) ?? []),
        ]
        for (const matrix of matrices) v = transformed(v, matrix)
        return v
      }
      let triangles: Triangle[] = []
      for (
        let offset = 0;
        offset < (part.indices?.length ?? part.positions.length / 3);
        offset += 3
      ) {
        triangles.push({
          vertices: (mirrored ? [2, 1, 0] : [0, 1, 2]).map((i) =>
            read(part.indices?.[offset + i] ?? offset + i),
          ),
          subId: part.pickRanges?.find((r) => offset >= r.start && offset < r.start + r.count)
            ?.subId,
        })
      }
      const uvOffsets = [...(part.uvs ? [6] : []), ...(part.uvs2 ? [part.uvs ? 8 : 6] : [])]
      triangles = cut(cut(triangles, band[0], 1, uvOffsets), band[1], -1, uvOffsets)
      if (!triangles.length) continue
      const vertices = triangles.flatMap((t) => t.vertices)
      const attribute = (offset: number, size: number) =>
        new Float32Array(vertices.flatMap((v) => v.slice(offset, offset + size)))
      let offset = 6
      const clipped: PlainMeshPart = {
        ...part,
        partId: part.instanceMatrices ? `${part.partId}:${instance}` : part.partId,
        parentId: undefined,
        positions: attribute(0, 3),
        normals: attribute(3, 3),
        indices: undefined,
        localMatrix: undefined,
        instanceMatrices: undefined,
        instanceKeys: undefined,
        instanceColors: undefined,
        bufferHash: undefined,
        pickRanges: triangles.flatMap((t, index) =>
          t.subId ? [{ start: index * 3, count: 3, subId: t.subId }] : [],
        ),
      }
      if (part.uvs) {
        clipped.uvs = attribute(offset, 2)
        offset += 2
      }
      if (part.uvs2) {
        clipped.uvs2 = attribute(offset, 2)
        offset += 2
      }
      if (part.colors) clipped.colors = attribute(offset, 3)
      clipped.bounds = geometryBounds([clipped])
      if (part.instanceKeys) {
        clipped.instanceMatrices = new Float64Array([
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
        ])
        clipped.instanceKeys = [part.instanceKeys[instance]!]
      }
      clipped.bufferHash = geometryBufferHash(clipped)
      parts.push(clipped)
    }
  }
  return {
    ...result,
    groups: undefined,
    parts,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'clip-band',
      builderVersion: 1,
      detail: result.detail,
      geometry: { band, parts: parts.map((p) => p.bufferHash!) },
    }),
  }
}
