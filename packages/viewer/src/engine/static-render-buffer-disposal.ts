import type { BufferAttribute, InterleavedBuffer } from 'three'

type GpuBuffer = BufferAttribute | InterleavedBuffer
/** Three's render object, as far as it is read here. */
type DrawnBuffers = {
  [key: string]: any
  getNodeBuilderState(): { bindings: { bindings: Record<string, any>[] }[] }
}

/**
 * Whether the renderer still holds every buffer `draw` reads, as three checks for its own bundles.
 * Storage buffers are added to that: a bind group keeps the one it was made with. An unknown
 * renderer holds nothing, so its draws refresh.
 */
export function holdsBuffers(draw: DrawnBuffers): boolean {
  const attributes: { has?: (buffer: GpuBuffer) => boolean } = draw._geometries.attributes
  if (typeof attributes.has !== 'function') return false
  const index: GpuBuffer | null = draw.getIndex()
  if (index && !attributes.has(index)) return false
  for (const buffer of draw.getVertexBuffers() as GpuBuffer[])
    if (!attributes.has(buffer)) return false
  const { indirect } = draw.geometry
  if (indirect && !attributes.has(indirect)) return false
  for (const { bindings } of draw.getNodeBuilderState().bindings) {
    for (const { isStorageBuffer, attribute } of bindings) {
      if (isStorageBuffer && attribute && !attributes.has(attribute)) return false
    }
  }
  return true
}
