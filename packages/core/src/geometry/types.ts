import type { MaterialSchema } from '../schema/material'
import type { AnyNode } from '../schema/types'

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }
export type GeometryDetail = 'low' | 'medium' | 'high'
/** Minimum XYZ, then maximum XYZ, in metres. Empty geometry uses six zeros. */
export type GeometryBounds = readonly [number, number, number, number, number, number]

export interface PlainGeometryInput<N = AnyNode, D extends JsonValue = JsonValue> {
  node: N
  /** Optional closed vertical slice, in result coordinates, for band-aware builders. */
  band?: readonly [number, number]
  detail: GeometryDetail
  /** Already resolved data only: no scene store, resolver functions or rendering objects. */
  deps: D
  depsVersion: string
  previewGeneration?: number
}

/** Appearance is separate from the geometry hash and can be replaced without rebuilding buffers. */
export interface MaterialSlotDescriptor {
  slotId: string
  materialRef?: string
  fallbackRef?: string
  variant?: string
  material?: MaterialSchema
  presetRef?: string
  defaultRef?: string
  surfaceRole?: string
  shader?: 'standard' | 'basic' | 'default' | 'glass'
  /** Mutable animated materials are owned per mesh and never shared in the material cache. */
  mutable?: boolean
  /** Viewer-only appearance parameters; builders never allocate renderer materials. */
  parameters?: Readonly<Record<string, string | number | boolean>>
  default?: {
    color: string
    metalness: number
    roughness: number
    opacity?: number
    transparent?: boolean
  }
}

export interface PlainMeshPart {
  partId: string
  name?: string
  parentId?: string
  metadata?: Readonly<Record<string, JsonValue>>
  geometryMetadata?: Readonly<Record<string, JsonValue>>
  materialSlot: string
  surfaceRole?: string
  ifcRole?: string
  positions: Float32Array
  normals: Float32Array
  colors?: Float32Array
  uvs?: Float32Array
  uvs2?: Float32Array
  indices?: Uint16Array | Uint32Array
  /** One column-major local matrix per instance; shared vertex buffers stay unexpanded. */
  instanceMatrices?: Float32Array | Float64Array
  /** Full semantic address per instance, independent of its draw index. */
  instanceKeys?: readonly string[]
  subId?: string
  instanceColors?: Float32Array
  /** Column-major affine transform from part coordinates to result coordinates. */
  localMatrix?: Float64Array
  /** Contains positions BEFORE localMatrix. */
  bounds: GeometryBounds
  /** Triangle-aligned index offsets (or vertex offsets for non-indexed parts). */
  pickRanges?: readonly { start: number; count: number; subId: string }[]
  /** Precomputed `geometryBufferHash(part)` so adapters do not re-hash immutable buffers. */
  bufferHash?: string
  /** Mutable animated buffers are owned by one source mesh. */
  mutable?: boolean
  visible?: boolean
  renderOrder?: number
  castShadow?: boolean
  receiveShadow?: boolean
  pickable?: boolean
  occluder?: boolean
  side?: 'front' | 'back' | 'double'
}

/** Optional transform hierarchy for addressable moving parts, such as furniture hinges. */
export interface PlainGeometryGroup {
  id: string
  parentId?: string
  name: string
  matrix: readonly number[]
  rotation?: readonly [number, number, number]
  metadata?: Readonly<Record<string, JsonValue>>
  visible?: boolean
}

export interface PlainGeometryResult {
  parts: readonly PlainMeshPart[]
  groups?: readonly PlainGeometryGroup[]
  materialSlots: readonly MaterialSlotDescriptor[]
  /** Contains every part AFTER localMatrix. */
  bounds: GeometryBounds
  /** Identifies reusable shape buffers, not appearance, placement or request freshness. */
  geometryHash: string
  detail: GeometryDetail
  depsVersion: string
  previewGeneration?: number
}

export type PlainGeometryBuilder<N = AnyNode, D extends JsonValue = JsonValue> = (
  input: PlainGeometryInput<N, D>,
) => PlainGeometryResult
