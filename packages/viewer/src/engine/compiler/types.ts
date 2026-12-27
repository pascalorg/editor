import type { Revision } from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import type { Box3, Intersection, Material, Matrix4, Mesh, Object3D, Raycaster } from 'three'

/** One primitive of a semantic address. An address may have several material slots. */
export type CompilerPrimitive = {
  key: string
  address: string
  nodeId: string
  parentId?: string | null
  nodeVisible?: boolean
  nodeType?: string
  frame?: Matrix4
  /** Keep small hosted assemblies in their host cell, even across a grid boundary. */
  cellAnchor?: Matrix4
  /** A semantic hit volume may extend beyond the visible triangles, e.g. an open door. */
  pickVolume?: {
    box: Box3
    raycast(frame: Matrix4, raycaster: Raycaster, hits: Intersection[]): void
    dispose(): void
  }
  pickOnly?: boolean
  swingOpen?: boolean
  /** Hidden model geometry retained only while the asset template is leased. */
  cutterModel?: Object3D
  cutterScale?: readonly [number, number, number]
  /** Semantic stand-in stays in this storey when parts are sliced. */
  baseStoreyId?: string
  storeyId: string
  part: PlainMeshPart
  groups?: import('@pascal-app/core/geometry').PlainGeometryResult['groups']
  alternateMaterial?: Material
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

/** Supplied by the host; the engine does not import application stores or React. */
export type CompilerSceneRegistry = {
  nodes: Map<string, Object3D>
  byType: { [kind: string]: Set<string> }
}
