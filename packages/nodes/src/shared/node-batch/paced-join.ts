import type { BatchUploads } from './gpu-uploads'
import type { NodeBatchStore } from './store'
import type { BatchCandidate, BatchEntry, JoinStep, JoinSteps } from './types'

const MIB = 1024 ** 2
/** What a frame may copy for batches it does not draw yet, together with every other producer. */
export const RESTING_BYTES = 2 * MIB
export const MOVING_BYTES = MIB
/** Packing a bucket costs CPU time too: past this, the next one waits for another frame. */
const PACK_MS = 8
/** A buffer that never finds a frame of its own is copied all the same. */
const MAX_WAITS = 8
/** What such a buffer gets when it can be copied in parts. */
const MIN_SHARE = MIB / 4
const OWNER = 'node-batches'

type Budget = {
  readonly spentBytes: number
  tryStartBatch(owner: string, key: string, bytes: number): boolean
  chargeBytes(bytes: number): void
}

export type PacedFrame = {
  budget: Budget
  uploads: BatchUploads
  moving: boolean
  /** Whether a node could join right now. Asked on the frame that publishes the wave. */
  ready: (nodeId: string) => boolean
}

type Wave = {
  key: string
  candidates: BatchCandidate[]
  steps: JoinSteps
  /** What each node looked like when it was collected. */
  states: ReadonlyMap<string, string>
  cancelled: Set<string>
  /** The bucket whose buffers are being copied. */
  uploading?: JoinStep
}

export type PacedResult = {
  candidates: BatchCandidate[]
  joined: BatchEntry[]
  /** Nodes that changed while the wave was in flight: offer them again. */
  returned: string[]
}

/**
 * One wave of a level, joined over several frames: a bucket is packed off to the side, its
 * buffers are copied a share per frame, then the next. The last frame publishes them all, with
 * nothing left to copy. The sources draw themselves until then, so no frame shows a gap.
 */
export class PacedJoin {
  private wave?: Wave
  private waits = 0
  private ready: PacedFrame['ready'] = () => true

  constructor(
    private readonly store: Pick<NodeBatchStore, 'joinSteps'>,
    private readonly now = () => performance.now(),
  ) {}

  get active(): boolean {
    return this.wave !== undefined
  }

  /** `stateOf` describes a node: one that reads otherwise at the last frame stays out. */
  begin(
    key: string,
    candidates: BatchCandidate[],
    minEntries: number,
    stateOf: (nodeId: string) => string,
  ): void {
    const cancelled = new Set<string>()
    const states = new Map(candidates.map(({ nodeId }) => [nodeId, stateOf(nodeId)]))
    const keep = (nodeId: string) => {
      if (!cancelled.has(nodeId) && (stateOf(nodeId) !== states.get(nodeId) || !this.ready(nodeId)))
        cancelled.add(nodeId)
      return !cancelled.has(nodeId)
    }
    const steps = this.store.joinSteps(candidates, minEntries, { keep, paced: true })
    this.wave = { key, candidates, steps, states, cancelled }
    this.waits = 0
  }

  nodeIds(): Iterable<string> {
    return this.wave?.states.keys() ?? []
  }

  /** Leaves one node out: its meshes changed or left since they were collected. */
  cancel(nodeId: string): void {
    if (this.wave?.states.has(nodeId)) this.wave.cancelled.add(nodeId)
  }

  /** Drops the wave. Returns its nodes, which still draw themselves. */
  abort(): string[] {
    const { wave } = this
    this.wave = undefined
    wave?.steps.return(null)
    return wave ? [...wave.states.keys()] : []
  }

  /** The frame's part of the work. Returns a result on the frame that publishes the wave. */
  advance({ budget, uploads, moving, ready }: PacedFrame): PacedResult | undefined {
    const { wave } = this
    if (!wave) return
    this.ready = ready
    if (wave.cancelled.size === wave.states.size)
      return { candidates: [], joined: [], returned: this.abort() }
    // Packing and publishing wait for rest. Buffers already packed may still trickle.
    if (moving && !wave.uploading) return
    if (!budget.tryStartBatch(OWNER, wave.key, 0)) return
    const until = this.now() + PACK_MS
    let room = (moving ? MOVING_BYTES : RESTING_BYTES) - budget.spentBytes
    for (;;) {
      if (wave.uploading) {
        // A wave publishes at rest, so a buffer above the moving share loses nothing by waiting.
        const alone = !moving && (!budget.spentBytes || this.waits >= MAX_WAITS)
        const { mesh, geometry, mark } = wave.uploading
        const copy = () => {
          const { bytes, done } = uploads.upload(mesh, geometry, room, alone)
          budget.chargeBytes(bytes)
          room -= bytes
          this.waits = bytes ? 0 : this.waits + (moving ? 0 : 1)
          return done
        }
        if (!copy()) return
        if (alone) room = Math.max(room, MIN_SHARE)
        if (mark) {
          const more = mark(room)
          // Upload whatever was just marked; keep the step only if ranges remain or copy deferred.
          if (!copy() || more) return
        }
        this.waits = 0
        wave.uploading = undefined
      }
      if (moving || room <= 0 || this.now() >= until) return
      const step = wave.steps.next()
      if (step.done) {
        this.wave = undefined
        const joined = step.value
        return {
          candidates: joined ? wave.candidates.filter((c) => !wave.cancelled.has(c.nodeId)) : [],
          joined: joined ?? [],
          returned: joined ? [...wave.cancelled] : [...wave.states.keys()],
        }
      }
      wave.uploading = step.value
    }
  }
}
