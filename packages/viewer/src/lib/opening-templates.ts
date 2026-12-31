import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { keepInputs, sameInputs } from '../engine/compiler/document-compiler'

const MAX_BYTES = 4 * 1024 * 1024
const MAX_TEMPLATES = 32

type Shape = PlainGeometryResult
type Entry = {
  builder: object
  inputs: unknown
  result: Shape | Promise<Shape>
  bytes: number
}

/** Per compiler. A pending job is shared too, but each caller publishes through its own ticket. */
export class OpeningTemplates {
  private readonly entries: Entry[] = []
  private bytes = 0
  private hits = 0
  private misses = 0

  census() {
    return { hits: this.hits, misses: this.misses, bytes: this.bytes, entries: this.entries.length }
  }

  clear() {
    this.entries.length = 0
    this.bytes = 0
  }

  private drop(index: number) {
    this.bytes -= this.entries[index]!.bytes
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
    const entry: Entry = { builder, inputs: keepInputs(inputs), result: build(), bytes: 0 }
    this.entries.unshift(entry)
    if (this.entries.length > MAX_TEMPLATES) this.drop(this.entries.length - 1)
    const remember = (shape: Shape) => {
      // An old completion must never populate a new document or undo an eviction.
      if (!this.entries.includes(entry)) return shape
      entry.result = shape
      for (const part of shape.parts)
        for (const value of Object.values(part))
          if (ArrayBuffer.isView(value)) entry.bytes += value.buffer.byteLength
      this.bytes += entry.bytes
      if (entry.bytes > MAX_BYTES) this.drop(this.entries.indexOf(entry))
      while (this.bytes > MAX_BYTES) this.drop(this.entries.length - 1)
      return shape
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
