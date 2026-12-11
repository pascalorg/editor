import type { PassNode, RenderPipeline } from 'three/webgpu'
import type { LayerPassIndex } from './layer-pass'

// RenderPipeline.dispose() only releases its fullscreen material, so the owner
// must also release the passes and scene observers on failure and teardown.
export class PostProcessingResources {
  layerIndex: LayerPassIndex | null = null
  readonly passes: PassNode[] = []
  /** Effect nodes (AO, temporal AA, bloom) owning render targets. */
  readonly effects: Array<{ dispose(): void }> = []
  outline: { dispose(): void } | null = null
  pipeline: RenderPipeline | null = null
  prewarmer: { dispose(): unknown } | null = null

  dispose() {
    const pending = this.prewarmer?.dispose() ?? null
    this.prewarmer = null
    this.layerIndex?.dispose()
    this.layerIndex = null
    const passes = this.passes.splice(0, this.passes.length)
    const effects = this.effects.splice(0, this.effects.length)
    const outline = this.outline
    this.outline = null
    const pipeline = this.pipeline
    this.pipeline = null
    const releaseGpuResources = () => {
      for (const pass of passes) pass.dispose()
      for (const effect of effects) effect.dispose()
      outline?.dispose()
      pipeline?.dispose()
    }
    if (pending && typeof (pending as Promise<unknown>).finally === 'function') {
      void Promise.resolve(pending).finally(releaseGpuResources)
    } else {
      releaseGpuResources()
    }
  }
}
