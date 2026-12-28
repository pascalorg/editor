import { geometryBufferHash } from '../geometry/buffers'
import type { PlainGeometryResult } from '../geometry/types'
import type { AnyNode, AnyNodeId } from '../schema/types'

export type GeometryWorkerRequest = {
  nodeId: AnyNodeId
  rows?: readonly number[]
  /** Only transient previews need an override; committed inputs come from the replica. */
  override?: AnyNode
  /** The nodes a preview shows otherwise than they are stored, or adds. */
  shown?: readonly AnyNode[]
  /** Small host-resolved inputs such as plugin cutters that the replica cannot elect. */
  dependencies?: import('../geometry/types').JsonValue
}
export type GeometryWorkerOutput = {
  result: PlainGeometryResult
  dependencies: string[]
}

/** Transfer only buffers owned by the reply; cached builder arrays must be copied first. */
export function ownedGeometryOutput(output: GeometryWorkerOutput): GeometryWorkerOutput {
  const owned = structuredClone(output)
  for (const part of owned.result.parts) part.bufferHash ??= geometryBufferHash(part)
  return owned
}
export function geometryTransfers(output: GeometryWorkerOutput): Transferable[] {
  const buffers = new Set<ArrayBuffer>()
  for (const part of output.result.parts)
    for (const value of Object.values(part))
      if (ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer)
        buffers.add(value.buffer)
  return [...buffers]
}
