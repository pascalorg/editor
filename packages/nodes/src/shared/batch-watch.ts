import { sceneRegistry, useDrawnOverrides, useDrawnTransforms } from '@pascal-app/core'
import { effectiveHeldReasons, SCENE_LAYER, useViewer } from '@pascal-app/viewer'
import { Matrix4, type Object3D, Vector3 } from 'three'

/** Sources re-read per frame while the view moves. */
const SOURCES_PER_MOVING_FRAME = 48

export function isNodeInteractionExcluded(id: string): boolean {
  const viewer = useViewer.getState()
  return (
    viewer.isExporting ||
    viewer.hoveredId === id ||
    viewer.selection.selectedIds.includes(id) ||
    viewer.previewSelectedIds.includes(id) ||
    viewer.externalSelectedIds.includes(id) ||
    viewer.pointedIds.includes(id) ||
    useDrawnTransforms.getState().transforms.has(id) ||
    useDrawnOverrides.getState().overrides.has(id)
  )
}

export function isObjectVisibleChain(obj: Object3D): boolean {
  for (let cur: Object3D | null = obj; cur; cur = cur.parent)
    if (cur.visible === false) return false
  return true
}

/** Drawn on its own, or held by a batch and nothing else. */
export function isEligibleVisibility(obj: Object3D): boolean {
  if (obj.layers.isEnabled(SCENE_LAYER)) return true
  const reasons = effectiveHeldReasons(obj)
  return Boolean(reasons && reasons.size === 1 && reasons.has('batched'))
}

/** The scene store the batch draws. */
export type SceneSource = { getState(): unknown }

/** `moving` is the engine's word: a rig can draw a pose the camera no longer holds at this point. */
export type BatchView = { moving?: boolean; wake?: () => void }

export const batchView = (
  request: { moving: boolean; capture: boolean } | undefined,
  wake?: () => void,
): BatchView => ({ moving: Boolean(request?.moving && !request.capture), wake })

/**
 * What a batch reads from the stores. The viewer store itself is a new object every Orbit frame
 * (camera drag flags), which says nothing about a batch.
 */
function readInputs(scene: SceneSource): unknown[] {
  const viewer = useViewer.getState()
  return [
    sceneRegistry.revision,
    scene.getState(),
    useDrawnTransforms.getState(),
    useDrawnOverrides.getState(),
    viewer.isExporting,
    viewer.textures,
    viewer.hoveredId,
    viewer.selection.selectedIds,
    viewer.previewSelectedIds,
    viewer.externalSelectedIds,
    viewer.pointedIds,
    viewer.geometryRevision,
    viewer.cameraMode,
  ]
}

/**
 * Tells whether the sources a batch was built from still stand, so a frame where only the view
 * moves leaves the batch alone. Store edits and moved or hidden ancestors are seen in the frame they
 * land. Direct writes to a source (a replaced mesh, a hold, a moved host) publish nothing: a resting
 * view re-reads every source, a moving one a few per frame, and then asks for one more frame.
 */
export class BatchWatch<T extends { host: Object3D }> {
  private inputs?: unknown[]
  private root: Object3D | null = null
  private readonly rootWorld = new Matrix4()
  private sources: { parent: Object3D | null; entry: T }[] = []
  private readonly parents = new Set<Object3D>()
  private readonly eye = new Vector3(Number.NaN, 0, 0)
  private cursor = 0
  /** Read since the eye last moved. */
  private quiet = 0

  /** `unchanged` finds the host's world matrix current. It composes what hangs below it. */
  constructor(
    private readonly scene: SceneSource,
    private readonly unchanged: (entry: T) => boolean,
  ) {}

  /** The batch is complete: everything it read is current. */
  remember(root: Object3D, entries: Iterable<T>) {
    this.inputs = readInputs(this.scene)
    this.root = root
    this.rootWorld.copy(root.matrixWorld)
    this.sources = [...entries].map((entry) => ({ parent: entry.host.parent, entry }))
    this.parents.clear()
    for (const { parent } of this.sources) if (parent) this.parents.add(parent)
    this.cursor = 0
  }

  forget() {
    this.inputs = undefined
    this.root = null
    this.sources = []
    this.parents.clear()
  }

  stands(root: Object3D, eye: Vector3, view: BatchView = {}): boolean {
    const eyeMoved = !this.eye.equals(eye)
    const moving = eyeMoved || view.moving
    this.eye.copy(eye)
    const { inputs, sources } = this
    if (!inputs || this.root !== root || !this.rootWorld.equals(root.matrixWorld)) return false
    if (readInputs(this.scene).some((value, i) => value !== inputs[i])) return false
    // Hundreds of sources share a few parents: walk each chain once.
    for (const parent of this.parents) {
      if (!isObjectVisibleChain(parent)) return false
      parent.updateWorldMatrix(true, false)
    }
    const count = moving ? Math.min(SOURCES_PER_MOVING_FRAME, sources.length) : sources.length
    for (let read = 0; read < count; read++) {
      const { parent, entry } = sources[this.cursor]!
      const { host } = entry
      if (host.parent !== parent || host.visible === false) return false
      host.updateWorldMatrix(false, false)
      if (!this.unchanged(entry)) return false
      this.cursor = (this.cursor + 1) % sources.length
    }
    this.quiet = eyeMoved ? count : this.quiet + count
    // A view that only trembles is read once over, not kept awake.
    if (count < sources.length && this.quiet < 2 * sources.length) view.wake?.()
    return true
  }
}
