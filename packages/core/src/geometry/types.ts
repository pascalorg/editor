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
  materialSlot: string
  surfaceRole?: string
  ifcRole?: string
  positions: Float32Array
  normals: Float32Array
  uvs?: Float32Array
  uvs2?: Float32Array
  indices?: Uint16Array | Uint32Array
  /** Column-major affine transform from part coordinates to result coordinates. */
  localMatrix?: Float64Array
  /** Contains positions BEFORE localMatrix. */
  bounds: GeometryBounds
  /** Triangle-aligned index offsets (or vertex offsets for non-indexed parts). */
  pickRanges?: readonly { start: number; count: number; subId: string }[]
  castShadow?: boolean
  receiveShadow?: boolean
  occluder?: boolean
  side?: 'front' | 'double'
}

export interface PlainGeometryResult {
  parts: readonly PlainMeshPart[]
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
