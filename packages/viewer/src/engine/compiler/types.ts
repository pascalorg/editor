import type { Revision } from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import type { Material, Matrix4, Mesh, Object3D } from 'three'

/** One primitive of a semantic address. An address may have several material slots. */
export type CompilerPrimitive = {
  key: string
  address: string
  nodeId: string
  parentId?: string | null
  nodeVisible?: boolean
  nodeType?: string
  frame?: Matrix4
  /** Semantic stand-in stays in this storey when parts are sliced. */
  baseStoreyId?: string
  storeyId: string
  part: PlainMeshPart
  geometryHash: string
  material: Material
  matrix: Matrix4
  visualLevel?: 0 | 1 | 2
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

/** Supplied by the host; the engine does not import application stores or React. */
export type CompilerSceneRegistry = {
  nodes: Map<string, Object3D>
  byType: { [kind: string]: Set<string> }
}
