import { type BufferGeometry, type Material, type Object3D, Vector3 } from 'three'
import type { BundleGroup, MeshPhysicalNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { DrawRanges } from './render-bundles-draw-ranges'
import { supportedMaterial } from './render-bundles-eligibility'
import { generation, geometryReady, Inputs, materialReady } from './render-bundles-inputs'
import type { Leader, Leaders } from './render-bundles-leaders'
import type { Recording } from './render-bundles-recording'
import type { List } from './render-bundles-types'
import type { EngineRenderResources } from './types'

const MOVING_RECORD_MS = 3.5

// Counts are draws across the submission, including a second beauty render when
// Ultra primes history. Readiness describes the last matching pass.
export function emptyBundleDiagnostics() {
  return {
    totalOpaque: 0,
    eligibleCount: 0,
    materialRejected: 0,
    geometryRejected: 0,
    ownerRejected: 0,
    variantRejected: 0,
    cellTooSmall: 0,
    warming: 0,
    passReady: false,
    blockerActive: false,
  }
}

/** What the projected lists, the renderer hooks and the glass spans of one engine frame share. */
export class BundleCache {
  constructor(readonly drawGuard: ReturnType<WebGPURenderer['getRenderObjectFunction']>) {}

  readonly recordings = new Map<BundleGroup, Recording>()
  last?: BundleGroup
  glassList?: List
  readonly ranges = new DrawRanges()

  readonly pass = new Inputs()
  /** Rises with each projected list, so shared inputs are compared once per list. */
  stamp = 0
  readonly resources = new WeakMap<BufferGeometry | Material, Inputs>()
  readonly ancestors = new Map<Object3D, Object3D | null>()
  selected = new Uint8Array(0)
  moving?: boolean
  readonly direction = new Vector3()

  recordMs = 0
  movingRecordMs = MOVING_RECORD_MS

  readonly leaders: Leaders = new WeakMap()
  readonly instanceLeaders: Leaders = new WeakMap()
  readonly updatedShared = new Set<object>()
  readonly checkedLeaders = new Map<Leader, boolean>()

  counts = emptyBundleDiagnostics()
  passes: Record<string, number> = {}
  groups = 0
  draws = 0
  replayed = 0

  inspect(resource: BufferGeometry | Material, resources?: EngineRenderResources, glass = false) {
    let inputs = this.resources.get(resource)
    if (!inputs) {
      inputs = new Inputs()
      this.resources.set(resource, inputs)
    }
    if (inputs.checked !== this.stamp) {
      inputs.checked = this.stamp
      if (!('isBufferGeometry' in resource) && !supportedMaterial(resource, glass)) {
        inputs.allowed = false
        return inputs
      }
      inputs.add(generation(resource))
      inputs.allowed =
        'isBufferGeometry' in resource
          ? geometryReady(resource, inputs)
          : materialReady(resource as MeshPhysicalNodeMaterial, inputs) &&
            resources?.materialMapsSettled(resource) !== false
    }
    return inputs
  }
}
