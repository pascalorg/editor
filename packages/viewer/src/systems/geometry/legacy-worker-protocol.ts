import type {
  AnyNode,
  AnyNodeId,
  WallFinishLayout,
  WallMiterData,
  WallSlabSupport,
} from '@pascal-app/core'
import type { PlainGeometryInput, PlainGeometryResult } from '@pascal-app/core/geometry'
import type { PageWorkerOutput, PageWorkerRequest } from '../../engine/compiler/page-worker'
import type { DoorGeometryDeps } from '../door/door-recipe'
import type { WindowGeometryDeps } from '../window/window-recipe'

export type GeometryBuffers = {
  attributes: Record<string, { array: Float32Array; itemSize: number }>
  indices?: Uint16Array | Uint32Array
  groups: { start: number; count: number; materialIndex?: number }[]
  userData: Record<string, unknown>
}
export type LegacyWorkerRequest =
  | PageWorkerRequest
  | { kind: 'miters'; nodeId: AnyNodeId }
  | {
      kind: 'prepare-opening'
      nodeId: AnyNodeId
      swingAngle?: number
      operationState?: number
      shutterOpen?: number
      rollerShutterOpen?: number
      renderContent?: boolean
    }
  | {
      kind: 'opening'
      nodeId: AnyNodeId
      override?: AnyNode
      deps: DoorGeometryDeps | WindowGeometryDeps
    }
  | {
      kind: 'wall'
      nodeId: AnyNodeId
      support: WallSlabSupport
      planeTop: number
      children: AnyNode[]
      finish: WallFinishLayout
    }
export type LegacyWorkerOutput = PageWorkerOutput & {
  miters?: WallMiterData
  opening?: {
    placement: { position: [number, number, number]; rotation: [number, number, number] }
    deps: DoorGeometryDeps & WindowGeometryDeps
  }
  result?: PlainGeometryResult
  wall?: GeometryBuffers
  collision?: GeometryBuffers
}
export type OpeningWorkerBuilder = (input: PlainGeometryInput) => PlainGeometryResult
