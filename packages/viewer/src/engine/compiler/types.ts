import type { Revision } from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import type { Box3, Intersection, Material, Matrix4, Mesh, Object3D, Raycaster } from 'three'
import type { SceneEpoch } from '../stream-contracts'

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
  visualLevel?: 0 | 1 | 2
  animated?: boolean
  repeated?: boolean
}

export type CompilerPatch = {
  revision: Revision
  remove?: readonly string[]
  upsert: readonly CompilerPrimitive[]
  /** True when the patch only swaps visual LOD tiers without changing geometry or shadow depth. */
  tierOnly?: boolean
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

/** Plain data only. Geometry and material handles are resolved by the renderer at publication. */
export type TemplateEpoch = number | SceneEpoch
export type TemplateBounds = readonly [number, number, number, number, number, number]
export type TemplateRange = Readonly<{
  start: number
  count: number
  nodeId: string
  address: string
  partId: string
  sourceStart?: number
}>
export type TemplatePart = Readonly<{
  key: string
  shapeKey: string
  materialKey: string
  localMatrix: readonly number[]
  bounds: TemplateBounds
  ranges: readonly TemplateRange[]
  passMask: number
  layerMask: number
  receiveShadow: boolean
  renderOrder: number
  tier: 0 | 1 | 2
  room?: string
  furniture?: boolean
}>
export type TemplateOccurrence = Readonly<{
  levelId: string
  worldMatrix: readonly number[]
  visible?: boolean
  /** Null hands just this part to a private live drawable. */
  overrides?: Readonly<Record<string, TemplatePart | null>>
}>
export type TemplateSnapshot = Readonly<{
  buildingId: string
  prototypeId: string
  parts: readonly TemplatePart[]
  occurrences: readonly TemplateOccurrence[]
}>
export type SpatialRecord = Readonly<{
  handle: number
  levelId: string
  part: TemplatePart
  matrix: readonly number[]
  bounds: TemplateBounds
  mirrored: boolean
}>
export type TemplatePatch = Readonly<{
  epoch: TemplateEpoch
  buildingId: string
  prototypeId: string
  parts: readonly TemplatePart[]
  records: readonly SpatialRecord[]
}>
export type TemplateView = Readonly<{
  key: string
  passMask: number
  layerMask?: number
  /** Inward world-space planes, including any additional clipping half spaces. */
  planes?: readonly (readonly [number, number, number, number])[]
}>
export type TemplateVisibility = Readonly<{
  epoch: number
  generation?: number
  document?: string
  viewKey: string
  visible?: ReadonlySet<number>
}>
export type TemplatePool = Readonly<{
  epoch: TemplateEpoch
  buildingId: string
  prototypeId: string
  slots: readonly SpatialRecord[]
}>
export type PassDrawList = Readonly<{
  epoch: TemplateEpoch
  viewKey: string
  pools: readonly TemplatePool[]
}>
export type SemanticHit = Readonly<{
  buildingId: string
  levelId: string
  prototypeId: string
  nodeId: string
  address: string
  partId: string
  faceIndex: number
}>
