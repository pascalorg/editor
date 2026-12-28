import {
  type GeometryBounds,
  geometryBounds,
  geometryHash,
  type JsonValue,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { groupedGeometryToPlain } from '@pascal-app/viewer/geometry'
import { BufferGeometry, Float32BufferAttribute, Matrix4, Uint32BufferAttribute } from 'three'
import { clip, wallBand } from './band'

export type ScriptSurface = {
  key: string
  name: string
  slotId: string
  materialRef?: string
  matrix: number[]
  /** Shared with every other step and wall that shows it: copied before it is worked on. */
  positions: ArrayLike<number>
  normals?: ArrayLike<number>
  uv?: ArrayLike<number>
  indices?: ArrayLike<number>
  /** The parts of the face it is drawn on, when that is not all of it. */
  on?: { x0: number; y0: number; x1: number; y1: number }[]
  /** Metres along the wall it stands from where it was built. */
  shift?: number
  groups: { start: number; count: number; materialIndex?: number }[]
}

type Baked = PlainGeometryResult & {
  /** Of each part, the least and the greatest x and y of every triangle. */
  boxes: Float32Array[]
}
/** By the vertices a script shares with every wall and step that shows it. */
const baked = new WeakMap<object, Map<string, Baked>>()
const VARIANTS = 8
const ids = new WeakMap<object, number>()
let lastId = 0
/** Tells one array from another without reading it. */
const idOf = (values?: object) => {
  if (values && !ids.has(values)) ids.set(values, ++lastId)
  return values && ids.get(values)
}

/** Bake the authored local frame before clipping. Face decorations are open surfaces. */
function bake(surface: ScriptSurface, input: PlainGeometryInput<{ type: string }>): Baked {
  const { positions, normals, uv, indices, on: _on, shift: _shift, ...drawn } = surface
  const key = JSON.stringify([
    ...[drawn, input.node.type, input.band, input.detail],
    ...[normals, uv, indices].map((values) => idOf(values) ?? 0),
  ])
  const variants = baked.get(positions) ?? new Map<string, Baked>()
  const known = variants.get(key)
  if (known) return known
  let source = new BufferGeometry()
  source.setAttribute('position', new Float32BufferAttribute(positions, 3))
  if (normals) source.setAttribute('normal', new Float32BufferAttribute(normals, 3))
  if (uv) source.setAttribute('uv', new Float32BufferAttribute(uv, 2))
  if (indices) source.setIndex(new Uint32BufferAttribute(indices, 1))
  source.groups = surface.groups
  const transform = new Matrix4().fromArray(surface.matrix)
  source.applyMatrix4(transform)
  if (transform.determinant() < 0) {
    const turned = source.index
      ? Array.from(source.index.array)
      : Array.from({ length: source.getAttribute('position').count }, (_, i) => i)
    for (let i = 0; i < turned.length; i += 3)
      [turned[i], turned[i + 2]] = [turned[i + 2]!, turned[i]!]
    source.setIndex(turned)
  }
  if (input.band) source = wallBand(source, input.band, null)
  const result = groupedGeometryToPlain(
    source,
    input,
    [{ slotId: surface.slotId, materialRef: surface.materialRef }],
    () => ({
      name: surface.name,
      partId: surface.key,
      parentId: input.node.type === 'wall' ? undefined : `${surface.key}-pose`,
      pickable: input.node.type !== 'wall',
      metadata: { authoredMaterial: surface.key, slotId: surface.slotId },
    }),
  )
  const boxes = result.parts.map(({ positions, indices }) => {
    const box = new Float32Array(((indices?.length ?? positions.length / 3) / 3) * 4)
    for (let i = 0; i < box.length; i++) {
      const [a, b, c] = [0, 1, 2].map((j) => {
        const at = (i >> 2) * 3 + j
        return positions[(indices?.[at] ?? at) * 3 + (i & 1)]!
      }) as [number, number, number]
      box[i] = i & 2 ? Math.max(a, b, c) : Math.min(a, b, c)
    }
    return box
  })
  if (variants.size >= VARIANTS) variants.delete(variants.keys().next().value!)
  baked.set(positions, variants.set(key, { ...result, boxes }))
  return { ...result, boxes }
}

/** The triangles of a baked part inside the rectangles, moved along the wall. */
function within(
  input: PlainGeometryInput<{ type: string }>,
  part: PlainMeshPart,
  box: Float32Array,
  on: NonNullable<ScriptSurface['on']>,
  shift: number,
): PlainMeshPart {
  const { positions, normals, uvs, indices } = part
  /** Vertices of the part, or below zero one that a cut made. */
  const vertices: number[] = []
  const cuts: number[][] = []
  for (const { x0: from, x1: to, y0, y1 } of on) {
    const x0 = from - shift
    const x1 = to - shift
    for (let t = 0, i = 0; i < box.length; t += 3, i += 4) {
      const left = box[i]!
      const low = box[i + 1]!
      const right = box[i + 2]!
      const high = box[i + 3]!
      if (left > x1 || right < x0 || low > y1 || high < y0) continue
      const a = indices ? indices[t]! : t
      const b = indices ? indices[t + 1]! : t + 1
      const c = indices ? indices[t + 2]! : t + 2
      if (left >= x0 && right <= x1 && low >= y0 && high <= y1) {
        vertices.push(a, b, c)
        continue
      }
      let piece = [a, b, c].map((v) => [
        ...positions.subarray(v * 3, v * 3 + 3),
        ...normals.subarray(v * 3, v * 3 + 3),
        ...(uvs?.subarray(v * 2, v * 2 + 2) ?? []),
      ])
      if (left < x0) piece = clip(piece, x0, 1, 0)
      if (right > x1) piece = clip(piece, x1, -1, 0)
      if (low < y0) piece = clip(piece, y0, 1)
      if (high > y1) piece = clip(piece, y1, -1)
      for (let k = 2; k < piece.length; k++)
        for (const vertex of [piece[0]!, piece[k - 1]!, piece[k]!])
          vertices.push(-cuts.push(vertex))
    }
  }
  const take = (source: Float32Array, size: number, from: number) => {
    const values = new Float32Array(vertices.length * size)
    for (let i = 0, at = 0; i < vertices.length; i++) {
      const v = vertices[i]!
      const [given, start] = v < 0 ? [cuts[-v - 1]!, from] : [source, v * size]
      for (let j = 0; j < size; j++) values[at++] = given[start + j]!
    }
    return values
  }
  const moved = take(positions, 3, 0)
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < moved.length; i++) {
    const axis = i % 3
    if (axis === 0) moved[i]! += shift
    const value = moved[i]!
    if (value < low[axis]!) low[axis] = value
    if (value > high[axis]!) high[axis] = value
  }
  return {
    ...part,
    positions: moved,
    normals: take(normals, 3, 3),
    uvs: uvs && take(uvs, 2, 6),
    indices: undefined,
    bounds: [...low, ...high] as unknown as GeometryBounds,
    bufferHash: hash(input, { of: part.bufferHash!, on, shift }),
  }
}

const hash = ({ node, detail }: PlainGeometryInput<{ type: string }>, geometry: JsonValue) =>
  geometryHash({ builderId: node.type, builderVersion: 1, detail, geometry })

export function scriptGeometry(
  input: PlainGeometryInput<{ type: string }>,
  surfaces: ScriptSurface[],
): PlainGeometryResult {
  const builds = surfaces.map((surface) => {
    const whole = bake(surface, input)
    const { on, shift = 0 } = surface
    if (!on) return whole
    const parts = whole.parts
      .map((part, i) => within(input, part, whole.boxes[i]!, on, shift))
      .filter((part) => part.positions.length)
    return {
      ...whole,
      parts,
      geometryHash: hash(
        input,
        parts.map((part) => part.bufferHash!),
      ),
    }
  })
  const parts = builds.flatMap((build) => build.parts)
  for (const part of parts)
    if (part.pickable)
      part.pickRanges = [
        {
          start: 0,
          count: part.indices?.length ?? part.positions.length / 3,
          subId: part.materialSlot,
        },
      ]
  return {
    parts,
    groups:
      input.node.type === 'wall'
        ? undefined
        : surfaces.map((s) => ({
            id: `${s.key}-pose`,
            name: s.name,
            matrix: new Matrix4().toArray(),
          })),
    materialSlots: builds.flatMap((build) => build.materialSlots),
    bounds: geometryBounds(
      parts.map((part) => ({ ...part, positions: new Float32Array(part.bounds) })),
    ),
    geometryHash: geometryHash({
      builderId: input.node.type,
      builderVersion: 1,
      detail: input.detail,
      geometry: builds.map((b) => b.geometryHash),
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
  }
}
