import { getRootState } from '@react-three/fiber'
import { type Camera, Group, type Object3D } from 'three'
import { type LinkedVisualSource, linkedSourceVersion } from './linked-visual'
import {
  boundsInView,
  isCoarseBoxFallback,
  projectedLevel,
  registerVisualOwner,
  type VisualLevel,
  visualBudgetForCamera,
  visualLod0Required,
} from './visual-lod'

/** A linked copy of a model, which chooses its detail by its own distance. */
export class LinkedVisual extends Group {
  installedVersion?: number
  retryTier = true
  get emptyTier() {
    return this.appliedHash === null
  }
  private level: VisualLevel = 0
  private projection = { foreground: false, distanceSq: 0, pixels: 0 }
  private budget?: ReturnType<typeof visualBudgetForCamera>
  private hash: string | null | undefined
  private appliedHash: string | null | undefined
  private pending = Promise.resolve()
  private release?: () => void
  private revision = 0
  private disposed = false
  private unregister: () => void
  constructor(
    private source: LinkedVisualSource,
    private installed: (root: Object3D) => void,
  ) {
    super()
    this.userData.linkedVisual = true
    this.unregister = registerVisualOwner(
      () => this.select(0),
      () => {
        this.retryTier = true
      },
    )
  }
  setSource(source: LinkedVisualSource) {
    if (source !== this.source) {
      this.source = source
      this.retryTier = true
      this.revision++
      this.hash = undefined
      this.appliedHash = undefined
      this.pending = Promise.resolve()
    }
  }
  update(camera: Camera, height: number, storeyVisible = true) {
    if (this.disposed) return
    const locked = visualLod0Required()
    // LinkedLevelSystem skips child matrix updates for out-of-view storeys.
    const checkHidden = !storeyVisible && isCoarseBoxFallback(this.source.lods)
    if (checkHidden && !locked) this.updateWorldMatrix(true, false)
    const next: VisualLevel = locked
      ? 0
      : !storeyVisible && !checkHidden
        ? 2
        : projectedLevel(
            this.source.bounds,
            this.matrixWorld,
            camera,
            height,
            this.level,
            this.source.lods,
            this.projection,
          )
    const hash = this.source.hash(next)
    this.retryTier = false
    if (this.hash === hash) {
      this.level = next
      return
    }
    if (!locked && this.appliedHash !== hash && (hash || this.children.length)) {
      let root: Object3D = this
      while (root.parent) root = root.parent
      const viewer = getRootState(root) ?? this.source.viewer?.()
      // Imperative consumers can supply their own frame clock. A detached visual otherwise
      // follows the animation timeline of the camera passed to update.
      const id =
        viewer?.clock.elapsedTime ??
        Number(
          globalThis.document?.timeline?.currentTime ?? Math.floor(performance.now() / (1000 / 60)),
        )
      const budget = visualBudgetForCamera(
        viewer?.gl ?? (root === this ? camera : root),
        id,
        camera,
      )
      this.budget = budget
      if (
        !budget.tryTier(
          !this.children.length &&
            hash &&
            storeyVisible &&
            (next < 2 || boundsInView(this.source.bounds, this.matrixWorld, camera))
            ? 'missing'
            : next < this.level
              ? 'upgrade'
              : 'downgrade',
          storeyVisible && this.projection.foreground,
          hash,
        )
      ) {
        this.retryTier = true
        viewer?.invalidate()
        return
      }
    }
    this.level = next
    void this.select(this.level).catch(() => {})
  }
  private select(level: VisualLevel) {
    const hash = this.source.hash(level)
    if (this.hash === hash) return this.pending
    if (this.appliedHash === hash) {
      this.revision++
      this.hash = hash
      this.pending = Promise.resolve()
      return this.pending
    }
    const revision = ++this.revision
    this.hash = hash
    let request!: Promise<void>
    const run = async () => {
      try {
        const next = hash ? await this.source.load(hash) : null
        if (this.disposed || revision !== this.revision) {
          next?.release()
          return
        }
        if (hash && !next) throw new Error('Unresolved linked storey geometry')
        this.clear()
        this.release?.()
        this.release = next?.release
        this.appliedHash = hash
        this.installedVersion = linkedSourceVersion(this.source)
        if (next) {
          if (hash) this.budget?.loaded(hash, next.root)
          this.add(next.root)
          this.installed(next.root)
        }
      } catch (error) {
        if (!this.disposed && revision === this.revision && this.hash === hash) {
          this.retryTier = true
          this.hash = this.appliedHash
          if (this.pending === request) this.pending = Promise.resolve()
          // A cold linked copy has no resident mesh to retain on sidecar failure.
          if (!this.appliedHash && level && hash !== this.source.hash(0)) return this.select(0)
        }
        throw error
      }
    }
    request = run()
    this.pending = request
    return request
  }
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.revision++
    this.unregister()
    this.clear()
    this.release?.()
  }
}
