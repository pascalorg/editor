import type { AnyNode, LevelNode } from '@pascal-app/core'
import type * as THREE from 'three'
import type { mergeTemplateGeometry } from '../../../engine/compiler/template-batch'
import type { TemplatePart, TemplatePatch } from '../../../engine/compiler/types'
import type { linkedVisualSources } from '../../../lib/linked-visual'
import type { LinkedVisual } from '../../../lib/linked-visual-group'
import type { enclosedFloorPlates } from '../interior-cull/enclosing-rooms'
import type { FloorRegion } from '../interior-cull/packed-floor-detail'
import type { LinkedAuthoring } from '../linked-authoring-inputs'
import type { VisitedLevel } from '../linked-level-visits'
import type { LinkedShadowCasters } from '../linked-shadow-casters'
import type { PrototypeWatch } from '../linked-snapshot-watch'
import type { PrototypeWaits } from '../prototype-wait'
import type { StoreyPlanner } from '../storey-plan-frame'

export type GroupSubset = {
  indices: ReadonlySet<number>
  geometry?: THREE.BufferGeometry
  users: number
}

export type StructureDetail = {
  bounds: THREE.Box3
  material: THREE.Material
  plates?: ReturnType<typeof enclosedFloorPlates>
}
export type SlabFace = { triangle: THREE.Triangle; material: THREE.Material }

export type DetailGate = { visible: boolean; detail: StructureDetail }

export type CollectedDrawable = {
  subset?: GroupSubset
  detail?: StructureDetail
  source: THREE.Mesh
  baseMask: number
  matrixElements: readonly number[]
  furnitureKey?: string
  nodeId: string
  dynamic: boolean
}

export type FurnitureCluster = {
  indoor?: boolean
  ids: Set<string>
  bounds: THREE.Box3
  radius: number
  zoned: boolean
  regions?: FloorRegion[]
  plates?: ReturnType<typeof enclosedFloorPlates>
  belowOnly?: boolean
  floorOnly?: boolean
}

export type PrototypeSnapshot = {
  mergedPages?: Map<string, ReturnType<typeof mergeTemplateGeometry>>
  faces: SlabFace[]
  visualBounds: THREE.Box3
  furniture: Map<string, FurnitureCluster>
  sources: {
    key: string
    source: NonNullable<ReturnType<typeof linkedVisualSources.get>>
    furnitureKey?: string
    matrix: THREE.Matrix4
  }[]
  version: number
  registryVersion: number
  fingerprint: string
  drawables: CollectedDrawable[]
  template?: LinkedTemplate
  consolidated?: LinkedTemplate
  watch: PrototypeWatch
  changed: () => boolean
  sourceNodesChanged: (current: Readonly<Record<string, AnyNode>>) => boolean
}

export type TemplateBinding = {
  swings: boolean
  detail?: StructureDetail
  furnitureKey?: string
  borrow: boolean
  shared: boolean
  geometry: THREE.BufferGeometry
  material: THREE.Material
  source?: THREE.BatchedMesh
  sourceSlot?: number
}
export type LinkedTemplate = {
  parts: TemplatePart[]
  bindings: Map<string, TemplateBinding>
  residual: CollectedDrawable[]
  admitted: CollectedDrawable[]
}
export type Placement = {
  detached?: string[]
  levelId: string
  root: THREE.Group
  structure: THREE.Group
  furniture: THREE.Group
}
export type LinkedGroup = {
  parent: THREE.Object3D
  prototypeId: string
  buildingId: string
  snapshot: PrototypeSnapshot
  placements: Placement[]
}
export type PublishedGroup = {
  version: number
  registryVersion: number
  placements: { levelId: string; root: THREE.Group; world: THREE.Matrix4; detached?: string[] }[]
  patch: TemplatePatch
  batches: THREE.BatchedMesh[]
  casters: LinkedShadowCasters
  resident: Map<string, THREE.BatchedMesh>
  sourceChanged: (deadline?: number) => boolean
  updateVisibility: (distanceChanges?: ReadonlySet<THREE.Group | DetailGate>) => boolean
}

export type PrivateParts = ReadonlyMap<string, ReadonlySet<string>>
export type LastSync = {
  inputs: unknown[]
  world: THREE.Matrix4
  projection: THREE.Matrix4
  placements: (() => boolean)[]
}

/** One linked storey as the eye sees it. Kept between frames, so a frame can visit only a few. */
export type EyeLevel = VisitedLevel & {
  levelObj: THREE.Object3D
  level: LevelNode
  snapshot: PrototypeSnapshot
  proxyRoot: THREE.Group
  structureGroup: THREE.Group
  furnitureGroup: THREE.Group
  /** Groups and details its last visit left hidden. */
  hidden: Set<{ visible: boolean }>
  visuals: { child: LinkedVisual; inView: boolean }[]
}

export type LinkedLevelSyncState = {
  last?: LastSync
  /** Live owners of individual template parts, keyed by physical level and part key. */
  privateParts?: PrivateParts
  templates: boolean
  /** Spread eye-only work over frames. Imperative hosts get complete answers instead. */
  sliced?: boolean
  planStoreys?: StoreyPlanner
  authoring: LinkedAuthoring
  levels: Map<string, EyeLevel>
  /** Storeys left in the current pass, nearest first. */
  queue: string[]
  view: number
  toggleHidden: (visible: boolean) => void
  epoch: number
  published: Map<string, PublishedGroup>
  prototypes: Map<
    string,
    {
      root?: THREE.Object3D
      groups: readonly THREE.Object3D[]
      nodes: Readonly<Record<string, AnyNode>>
      revision: number
      baseY: number
      snapshot: PrototypeSnapshot
    }
  >
  signatures: Map<string, string>
  proxyRoots: Map<string, THREE.Group>
  waits: PrototypeWaits
}
