/** A document stamp plus the lifetime of the renderer which owns its resources. */
export interface SceneEpoch {
  readonly epoch: string
  readonly sequence: number
  readonly generation: number
}

export function sameEpoch(a: SceneEpoch, b: SceneEpoch): boolean {
  return a.generation === b.generation && a.epoch === b.epoch && a.sequence === b.sequence
}

export type ViewPose = {
  readonly viewMatrix: readonly number[]
  readonly projectionMatrix: readonly number[]
  readonly projection: 'perspective' | 'orthographic'
  readonly clipping: readonly [near: number, far: number]
}

/** Column-major, unjittered matrices. Times are absolute in the engine's monotonic clock. */
export interface ViewRequest extends ViewPose {
  readonly epoch: SceneEpoch
  readonly viewport: Readonly<{ width: number; height: number; dpr: number }>
  readonly pass: 'beauty' | 'shadow' | 'reflection' | 'capture' | 'xr'
  readonly capture: boolean
  readonly moving: boolean
  readonly deadline: number
}

export type WorkPriority = 0 | 1 | 2
export type RunSlice = (budget: FrameWorkBudget) => void

export interface FrameWorkBudget {
  readonly deadline: number
  readonly remainingMs: number
  readonly remainingBytes: number
  readonly pending: number
  beginFrame(view: ViewRequest): FrameWorkBudget
  enqueue(
    epoch: SceneEpoch,
    priority: WorkPriority,
    predictedCost: number,
    bytes: number,
    signal: AbortSignal,
    runSlice: RunSlice,
  ): () => void
  /** Inline producers retain their existing frame order and their own resumable cursor. */
  tryStart(owner: string, predictedCost?: number, bytes?: number): boolean
  chargeBytes(bytes: number): void
}

export interface Lease {
  readonly generation: number
  readonly ready: Promise<void>
  readonly signal: AbortSignal
  readonly isReady: boolean
  cancel(): void
  release(): void
}

export type SupportBounds = {
  readonly min: readonly [number, number, number]
  readonly max: readonly [number, number, number]
}
export type ResidencyHandle = string | number
export type ViewerMode = 'walk' | 'drone' | 'orbit'
export type ReadyView = Lease & { readonly mode: ViewerMode; readonly pose: ViewPose }

export interface ResidencyProducer {
  claimResidency?(view: ViewRequest, handles: readonly ResidencyHandle[]): Lease | undefined
  prepareMode?(mode: ViewerMode, pose: ViewPose, epoch: SceneEpoch, signal: AbortSignal): Lease
  acquireSupport?(bounds: SupportBounds, epoch: SceneEpoch): Lease
}
