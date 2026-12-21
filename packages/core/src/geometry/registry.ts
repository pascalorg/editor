import type { AnyNode } from '../schema/types'
import type { JsonValue, PlainGeometryBuilder, PlainGeometryInput } from './types'

/** Owned by the caller, so documents and worker hosts do not share mutable registrations. */
export function createPlainGeometryRegistry() {
  const builders = new Map<string, { builder: PlainGeometryBuilder }>()
  return {
    register<N extends { type: string }, D extends JsonValue = JsonValue>(
      kind: N['type'],
      builder: PlainGeometryBuilder<N, D>,
    ): () => void {
      if (builders.has(kind)) throw new Error(`Plain geometry builder already registered: ${kind}`)
      // The kind owns its node/dependency schema, just as it owns its builder.
      const entry = { builder: builder as unknown as PlainGeometryBuilder }
      builders.set(kind, entry)
      return () => {
        if (builders.get(kind) === entry) builders.delete(kind)
      }
    },
    get(kind: string): PlainGeometryBuilder | undefined {
      return builders.get(kind)?.builder
    },
    build(input: PlainGeometryInput<AnyNode>) {
      const builder = builders.get(input.node.type)?.builder
      if (!builder) throw new Error(`No plain geometry builder for ${input.node.type}`)
      return builder(input)
    },
  }
}
export type PlainGeometryRegistry = ReturnType<typeof createPlainGeometryRegistry>
