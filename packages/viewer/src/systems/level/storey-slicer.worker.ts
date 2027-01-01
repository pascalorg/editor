import type { TypedArray } from 'three'
import { Box3 } from 'three/src/math/Box3.js'
import { Vector3 } from 'three/src/math/Vector3.js'

type Band = { lo: number; hi: number }
type Range = { start: number; count: number; materialIndex?: number }
type Field = { name: string; size: number; data: Float32Array }

export type SliceInput = {
  fields: Field[]
  index?: TypedArray
  groups?: Range[]
  draw: Range
  worldMatrix: readonly number[]
  cuts: readonly number[]
  bands: readonly Band[]
  trackFaces: boolean
}

export type SliceBuffers = {
  bandIndex: number
  fields: Field[]
  index: Uint16Array | Uint32Array
  groups: Range[]
  faces?: Uint32Array
  min: number[]
  max: number[]
  radius: number
}

export type SliceRequest = { kind: 'storey-slice'; id: number; input: SliceInput }
export type SliceResponse = { id: number; slices: SliceBuffers[] | null }

function locate(cuts: readonly number[], y: number) {
  let lo = 0,
    hi = cuts.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (cuts[mid]! <= y) lo = mid + 1
    else hi = mid
  }
  return lo
}

function unit(values: number[], offset: number) {
  const length = Math.hypot(values[offset]!, values[offset + 1]!, values[offset + 2]!)
  if (!(length > 1e-12)) throw new Error('Undefined interpolated surface frame')
  for (let k = 0; k < 3; k++) values[offset + k] = values[offset + k]! / length
}

function builder(
  band: Band,
  fields: Field[],
  heights: Float64Array,
  position: Float32Array,
  trackFaces: boolean,
) {
  const vertices = new Map<number, number>()
  const edges = new Map<number, number>()
  const indices: number[] = []
  const faces = trackFaces ? ([] as number[]) : null
  const groups: Range[] = []
  const channels = fields.map((field) => ({ ...field, out: [] as number[] }))
  const p = channels.find((field) => field.name === 'position')!.out
  const normal = channels.find((field) => field.name === 'normal')?.out
  const tangent = channels.find((field) => field.name === 'tangent')?.out
  const polygon = new Uint32Array(6)
  const ab = new Vector3(),
    ac = new Vector3(),
    sourceNormal = new Vector3(),
    origin = new Vector3()
  let previous: Range | undefined

  function copy(id: number) {
    const known = vertices.get(id)
    if (known !== undefined) return known
    const index = p.length / 3
    vertices.set(id, index)
    for (const { out, size, data } of channels)
      for (let j = 0; j < size; j++) out.push(data[id * size + j]!)
    return index
  }

  // Always interpolate the original edge low to high. Adjacent polygons then round the
  // same point identically, even for opposite windings and triangles spanning many floors.
  function edge(low: number, high: number, cut: number, side: number) {
    const code = (low * heights.length + high) * 2 + side
    const known = edges.get(code)
    if (known !== undefined) return known
    const index = p.length / 3
    edges.set(code, index)
    const t = (cut - heights[low]!) / (heights[high]! - heights[low]!)
    for (const { name, out, size, data } of channels) {
      const i = low * size,
        k = high * size
      if (name === 'tangent' && data[i + 3] !== data[k + 3]) throw new Error('Unsplit tangent seam')
      for (let j = 0; j < size; j++)
        out.push(Math.fround(data[i + j]! + (data[k + j]! - data[i + j]!) * t))
    }
    const i = index * 3,
      k = index * 4
    if (normal) unit(normal, i)
    if (tangent) {
      if (normal) {
        const dot =
          normal[i]! * tangent[k]! +
          normal[i + 1]! * tangent[k + 1]! +
          normal[i + 2]! * tangent[k + 2]!
        for (let j = 0; j < 3; j++) tangent[k + j] = tangent[k + j]! - dot * normal[i + j]!
      }
      unit(tangent, k)
    }
    return index
  }

  function emit(a: number, b: number, c: number, range: Range, face: number, clipped: boolean) {
    origin.fromArray(p, 3 * a)
    ab.fromArray(p, 3 * b).sub(origin)
    ac.fromArray(p, 3 * c).sub(origin)
    ab.cross(ac)
    // Reject strips that collapsed or flipped after Float32 quantization.
    if (clipped ? ab.dot(sourceNormal) <= 0 : ab.lengthSq() === 0) return
    if (previous !== range) {
      groups.push({ start: indices.length, count: 0, materialIndex: range.materialIndex ?? 0 })
      previous = range
    }
    groups[groups.length - 1]!.count += 3
    indices.push(a, b, c)
    faces?.push(face)
  }

  function add(a: number, b: number, c: number, range: Range, face: number, clipped: boolean) {
    if (!clipped) {
      emit(copy(a), copy(b), copy(c), range, face, false)
      return
    }
    origin.fromArray(position, 3 * a)
    ab.fromArray(position, 3 * b).sub(origin)
    ac.fromArray(position, 3 * c).sub(origin)
    sourceNormal.crossVectors(ab, ac)
    const { lo, hi } = band
    let n = 0
    for (let i = 0; i < 3; i++) {
      const u = i === 0 ? a : i === 1 ? b : c,
        v = i === 0 ? b : i === 1 ? c : a
      const y = heights[u]!,
        z = heights[v]!
      if (y >= lo && y <= hi) polygon[n++] = copy(u)
      if (y < z) {
        if (y < lo && lo < z) polygon[n++] = edge(u, v, lo, 0)
        if (y < hi && hi < z) polygon[n++] = edge(u, v, hi, 1)
      } else {
        if (z < hi && hi < y) polygon[n++] = edge(v, u, hi, 1)
        if (z < lo && lo < y) polygon[n++] = edge(v, u, lo, 0)
      }
    }
    for (let i = 1; i + 1 < n; i++)
      emit(polygon[0]!, polygon[i]!, polygon[i + 1]!, range, face, true)
  }

  function finish(bandIndex: number, grouped: boolean): SliceBuffers | undefined {
    if (!indices.length) return
    const fields: Field[] = []
    const remap = new Int32Array(p.length / 3).fill(-1)
    let count = 0
    for (const id of indices) remap[id] = 0
    for (let i = 0; i < remap.length; i++) if (remap[i] === 0) remap[i] = count++
    for (const { name, size, out } of channels) {
      const packed = new Float32Array(count * size)
      for (let i = 0; i < remap.length; i++) {
        const target = remap[i]!
        if (target >= 0)
          for (let j = 0; j < size; j++) packed[target * size + j] = out[i * size + j]!
      }
      fields.push({ name, size, data: packed })
    }
    const index = count <= 65535 ? new Uint16Array(indices.length) : new Uint32Array(indices.length)
    for (let i = 0; i < indices.length; i++) index[i] = remap[indices[i]!]!
    // Match BufferGeometry's static bounds without scanning the vertices on the UI thread.
    const positions = fields.find((field) => field.name === 'position')!.data
    const box = new Box3().setFromArray(positions)
    const center = box.getCenter(origin)
    let radiusSq = 0
    for (let i = 0; i < positions.length; i += 3)
      radiusSq = Math.max(radiusSq, center.distanceToSquared(ab.fromArray(positions, i)))
    return {
      bandIndex,
      fields,
      index,
      groups: grouped ? groups : [],
      faces: faces ? new Uint32Array(faces) : undefined,
      min: box.min.toArray(),
      max: box.max.toArray(),
      radius: Math.sqrt(radiusSq),
    }
  }
  return { add, finish }
}

/** Compile in source space. Only the local-to-building Y row determines the cuts. */
export function clipStoreyBands(input: SliceInput): SliceBuffers[] {
  const { fields, index, groups, draw, worldMatrix: e, cuts, bands, trackFaces } = input
  const p = fields.find((field) => field.name === 'position')!.data
  const count = p.length / 3
  const heights = new Float64Array(count),
    ids = new Uint32Array(count)
  for (let i = 0; i < count; i++) {
    const y = e[1]! * p[i * 3]! + e[5]! * p[i * 3 + 1]! + e[9]! * p[i * 3 + 2]! + e[13]!
    if (!Number.isFinite(y)) throw new Error('Invalid elevation')
    heights[i] = y
    ids[i] = locate(cuts, y)
  }
  const builders: ReturnType<typeof builder>[] = []
  const total = index?.length ?? count
  const ranges = groups ?? [{ start: 0, count: total }]
  let previousEnd = 0
  if (
    draw.start < 0 ||
    draw.start % 3 ||
    draw.count < 0 ||
    (draw.count !== Infinity && draw.count % 3)
  )
    throw new Error('Invalid draw range')
  for (const range of ranges) {
    if (
      range.start < previousEnd ||
      range.start % 3 ||
      range.count % 3 ||
      range.count < 0 ||
      range.start + range.count > total
    )
      throw new Error('Invalid groups')
    previousEnd = range.start + range.count
    const end = Math.min(draw.start + draw.count, previousEnd)
    for (let k = Math.max(draw.start, range.start); k < end; k += 3) {
      const a = index?.[k] ?? k,
        b = index?.[k + 1] ?? k + 1,
        c = index?.[k + 2] ?? k + 2
      if (a >= count || b >= count || c >= count) throw new Error('Invalid triangle')
      const first = Math.min(ids[a]!, ids[b]!, ids[c]!),
        last = Math.max(ids[a]!, ids[b]!, ids[c]!)
      const highest = Math.max(heights[a]!, heights[b]!, heights[c]!)
      for (let j = first; j <= last; j++) {
        const band = bands[j]!
        if (first !== last && band.lo >= highest) break
        builders[j] ??= builder(band, fields, heights, p, trackFaces)
        builders[j]!.add(a, b, c, range, k / 3, first !== last)
      }
    }
  }
  const result: SliceBuffers[] = []
  for (const [i, part] of builders.entries()) {
    const slice = part?.finish(i, !!groups)
    if (slice) result.push(slice)
  }
  return result
}

export function sliceTransfers(slices: SliceBuffers[]) {
  const buffers: Transferable[] = []
  for (const { fields, index, faces } of slices) {
    for (const field of fields) buffers.push(field.data.buffer)
    buffers.push(index.buffer)
    if (faces) buffers.push(faces.buffer)
  }
  return buffers
}

// The synchronous compiler imports this entry too. Never install a window handler.
if ('DedicatedWorkerGlobalScope' in globalThis) {
  globalThis.addEventListener('message', ({ data }: MessageEvent<SliceRequest>) => {
    if (data?.kind !== 'storey-slice') return
    const { id, input } = data
    let slices: SliceBuffers[] | null
    try {
      slices = clipStoreyBands(input)
    } catch {
      // Invalid static geometry takes the same whole-object fallback as the sync path.
      slices = null
    }
    globalThis.postMessage({ id, slices } satisfies SliceResponse, {
      transfer: slices ? sliceTransfers(slices) : [],
    })
  })
}
