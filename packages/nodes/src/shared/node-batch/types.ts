import type { BufferGeometry, Material, Matrix4, Mesh, Object3D } from 'three'

/**
 * Contract for node draw-call batching (charter backlog #3a/#3b).
 *
 * One indexed mesh per level, material, attribute layout, room and render state.
 * New members append to reserved capacity and hidden slices use degenerate indices.
 * Dense static GLTF repeats keep one source shape and compact visible instance matrices.
 *
 * Batched kinds declare `capabilities.batchable`: items, procedural items, imported meshes,
 * blocks and the rest of what mounts its own meshes. What the compiler draws (walls, openings,
 * slabs, ceilings, columns, elements) mounts none, and joins only when it falls back to a mount.
 *
 * Invariants every module must respect:
 * - Source meshes STAY MOUNTED. They are draw-hidden via
 *   `hideFromScene(mesh, 'batched')` while batched; picking, measuring,
 *   outlines and the GLB exporter keep working through them. Batch meshes
 *   are draw-only: `raycast` is a noop, name is `'item-batch'`.
 * - Batch meshes are parented under the LEVEL ROOT, so level visibility and
 *   isolation cull batches exactly like every other level child.
 * - A tinted node (selected, externally selected, preview-selected or hovered)
 *   is released and draws itself, as do hosted openings whose host wall is
 *   tinted or mid-gesture.
 * - Membership follows the scene dirty signal + the node-count tell; a batch
 *   never chases per-frame transforms. Live transforms and slot paint previews
 *   release sources until they end. A dirty host wall releases its
 *   openings (their level-space transforms move with the wall).
 * - Doors/windows with an active animation record are excluded while it
 *   runs; the completion dirty mark re-joins them at the settled pose.
 *   Procedural items are excluded while a motion plays and whenever they
 *   carry part lights.
 */

/** One batchable mesh of one node. */
export type BatchEntry = {
  nodeId: string
  partIndex?: number
  roomId?: string
  renderOrder?: number
  /** Which copy of an instanced source mesh this entry stands for. */
  instanceIndex?: number
  /** Physical floor copies have independent LinkedVisual owners. */
  linkedVisual?: boolean
  /** Immutable GLTF shapes can be borrowed by one instanced draw. */
  sharedShape?: boolean
  /** A separate switch state is required for every managed bulb. */
  emitter?: boolean
  subId?: string
  levelId: string
  /** Stable node/part identity for mutable surface geometry. */
  allocationKey?: string
  /** Source mesh in the node's mounted subtree; draw-hidden while batched. */
  mesh: Mesh
  geometry: BufferGeometry
  /**
   * The mesh's resolved material — a shared/cached instance; its `uuid` is
   * part of the batch key. Array-material meshes are not batchable.
   */
  material: Material
  castShadow: boolean
  receiveShadow: boolean
  /** Source mesh world matrix expressed in level-root space, captured at join. */
  matrixInLevel: Matrix4
}

/** Everything batchable about one node. `entries` empty ⇒ not batchable. */
export type BatchCandidate = {
  nodeId: string
  levelId: string
  entries: BatchEntry[]
}

export type NodeBatchStats = {
  batches: number
  instances: number
  nodes: number
  releases: number
  joins: number
  geometryReplacements: number
  /** Existing geometries replaced because appended slices exceeded capacity. */
  overflowRebuilds: number
  /** Vertex and index payload bytes packed, including survivors moved by a rebuild. */
  geometryBytesCopied: number
}

/**
 * Owns every merged mesh. Implementation in `store.ts`; consumed only by
 * `system.tsx`.
 */
export type NodeBatchStoreApi = {
  /**
   * Adds a wave of candidates, growing/creating batches as needed, and
   * returns the entries actually joined — the caller draw-hides exactly
   * those meshes and no others. An existing batch can accept a single rejoin.
   * Entries that exceed its allocation budget keep drawing individually. A new batch is
   * only created when the wave brings at least `minEntriesForNewBatch`
   * matching entries — below that, a batch trades plain draws for
   * bookkeeping and wins nothing.
   */
  join(candidates: BatchCandidate[], minEntriesForNewBatch: number): BatchEntry[]
  /** Hides draws immediately; deletion is coalesced by flushReleases. Caller reveals sources. */
  release(nodeId: string): boolean
  /** Refreshes bounds and switches immediately. Returns whether compaction still needs an idle frame. */
  flushReleases(now?: number, allowCompaction?: boolean): boolean
  pruneEmpty(
    now?: number,
    retainedLevels?: ReadonlySet<string>,
    earliestDisposalAt?: number,
  ): boolean
  /** Drops batches orphaned by a level-subtree remount; returns their nodes. */
  pruneDetached(): Set<string>
  /**
   * Compares a batched node's live candidate entries against what is currently
   * packed. Returns `'same'` when nothing changed, `'mesh-refs-changed'` when
   * geometry/material/transform are identical and only source mesh references
   * were replaced (updated in place), or `'changed'` when the node must release.
   */
  syncUnchangedNode(
    nodeId: string,
    candidate: BatchCandidate,
  ): 'same' | 'mesh-refs-changed' | 'changed'
  has(nodeId: string): boolean
  nodeIds(): ReadonlySet<string>
  /** Tears down every batch on a level (level deleted / isolation). */
  disposeLevel(levelId: string): void
  disposeAll(): void
  stats(): NodeBatchStats
}

/** What a draw will read once the join commits. */
export type JoinStep = {
  mesh: Mesh
  geometry: BufferGeometry
  /**
   * A bucket packed into buffers that are already drawn: marks at most `room` bytes of them for
   * the next copy, and returns whether any were left. Marked bytes must be copied on the same
   * frame, or the next draw copies them.
   */
  mark?: (room: number) => boolean
}
/** Returns the joined entries, or null when a bucket it had packed for was disposed. */
export type JoinSteps = Generator<JoinStep, BatchEntry[] | null, void>
export type JoinOptions = {
  /** Asked once per node at the commit: a refused node keeps drawing itself. */
  keep?: (nodeId: string) => boolean
  /** The steps span frames: compaction is left to the caller. */
  paced?: boolean
}

export type GetLevelRoot = (levelId: string) => Object3D | undefined

/** A (level, material) bucket below this many entries is not worth a batch. */
export const MIN_BATCH_ENTRIES = 2
/** Quiet window after the last node change before joins run (walls: 180). */
export const NODE_BATCH_SETTLE_MS = 180
