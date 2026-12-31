import type { PlainGeometryResult, PlainMeshPart } from '@pascal-app/core/geometry'
import { keepInputs, sameInputs } from '../engine/compiler/document-compiler'

type Shape = PlainGeometryResult
type Entry = {
  builder: object
  inputs: unknown
  result: Shape | Promise<Shape>
  buffers: ArrayBufferLike[]
}

const attributes = ['positions', 'normals', 'colors', 'uvs', 'uvs2', 'indices'] as const
function equalBytes(a?: ArrayBufferView, b?: ArrayBufferView) {
  if (a === b) return true
  if (!a || !b || a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false
  const left = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
  const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false
  return true
}

// Different sizes can still have identical hardware. Only the six attributes covered
// by the geometry hash can be shared. Keep the new part's labels, bounds and placement.
function shareParts(shape: Shape, entries: Entry[]): Shape {
  const known = new Map<string, PlainMeshPart>()
  for (const { result } of entries) {
    if (result instanceof Promise || result === shape) continue
    for (const part of result.parts) if (part.bufferHash) known.set(part.bufferHash, part)
  }
  let shared = false
  const parts = shape.parts.map((part) => {
    if (!part.bufferHash) return part
    const other = known.get(part.bufferHash)
    if (!other) {
      known.set(part.bufferHash, part)
      return part
    }
    if (!attributes.every((key) => equalBytes(part[key], other[key]))) return part
    shared = true
    const copy = { ...part }
    for (const key of attributes) if (part[key]) Object.assign(copy, { [key]: other[key] })
    return copy
  })
  return shared ? { ...shape, parts } : shape
}

/** Per compiler. A pending job is shared too, but each caller publishes through its own ticket. */
export class GeometryTemplates {
  constructor(
    private readonly capacity = 64,
    private readonly maxBytes = 4 * 1024 * 1024,
  ) {}

  private readonly entries: Entry[] = []
  private readonly references = new Map<ArrayBufferLike, number>()
  private bytes = 0
  private hits = 0
  private misses = 0

  census() {
    return { hits: this.hits, misses: this.misses, bytes: this.bytes, entries: this.entries.length }
  }

  clear() {
    this.references.clear()
    this.entries.length = 0
    this.bytes = 0
  }

  private drop(index: number) {
    for (const buffer of this.entries[index]!.buffers) {
      const count = this.references.get(buffer)!
      if (count > 1) this.references.set(buffer, count - 1)
      else {
        this.references.delete(buffer)
        this.bytes -= buffer.byteLength
      }
    }
    this.entries.splice(index, 1)
  }

  get(
    builder: object,
    inputs: unknown,
    build: () => Shape | Promise<Shape>,
  ): Shape | Promise<Shape> {
    const index = this.entries.findIndex(
      (e) => e.builder === builder && sameInputs(e.inputs, inputs),
    )
    if (index >= 0) {
      this.hits++
      const entry = this.entries[index]!
      if (index) {
        this.entries.splice(index, 1)
        this.entries.unshift(entry)
      }
      return entry.result
    }
    this.misses++
    const entry: Entry = { builder, inputs: keepInputs(inputs), result: build(), buffers: [] }
    this.entries.unshift(entry)
    if (this.entries.length > this.capacity) this.drop(this.entries.length - 1)
    const remember = (shape: Shape) => {
      // An old completion must never populate a new document or undo an eviction.
      if (!this.entries.includes(entry)) return shape
      if (shape.parts.some((part) => part.mutable)) {
        this.drop(this.entries.indexOf(entry))
        return shape
      }
      const result = shareParts(shape, this.entries)
      entry.result = result
      const buffers = new Set<ArrayBufferLike>()
      for (const part of result.parts)
        for (const value of Object.values(part))
          if (ArrayBuffer.isView(value)) buffers.add(value.buffer)
      let size = 0
      for (const buffer of buffers) {
        size += buffer.byteLength
        entry.buffers.push(buffer)
        const refs = this.references.get(buffer) ?? 0
        if (!refs) this.bytes += buffer.byteLength
        this.references.set(buffer, refs + 1)
      }
      if (size > this.maxBytes) this.drop(this.entries.indexOf(entry))
      while (this.bytes > this.maxBytes) this.drop(this.entries.length - 1)
      return result
    }
    if (!(entry.result instanceof Promise)) return remember(entry.result)
    entry.result = entry.result.then(remember, (error) => {
      const index = this.entries.indexOf(entry)
      if (index >= 0) this.drop(index)
      throw error
    })
    return entry.result
  }
}
