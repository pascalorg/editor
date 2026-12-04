import type { Revision } from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import type { Material, Matrix4, Mesh } from 'three'

/** One primitive of a semantic address. An address may have several material slots. */
export type CompilerPrimitive = {
  key: string
  address: string
  nodeId: string
  storeyId: string
  part: PlainMeshPart
  geometryHash: string
  material: Material
  matrix: Matrix4
  animated?: boolean
  repeated?: boolean
}

export type CompilerPatch = {
  revision: Revision
  remove?: readonly string[]
  upsert: readonly CompilerPrimitive[]
}

export type CompilerSlot = {
  pageId: number
  instanceId: number
  primitive: CompilerPrimitive
  proxy?: Mesh
}
