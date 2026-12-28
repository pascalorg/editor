import type { SceneSnapshot } from '../store/history-control'
import type { SaveWorkerRequest, SerializedScene } from './save.worker'
import type { SceneDocument } from './scene-document'
import { DocumentWorkerPool, type DocumentWorkerPort, StaleWorkerResultError } from './worker'

export type { SerializedScene } from './save.worker'
export class SceneSerializer {
  readonly pool: DocumentWorkerPool<SaveWorkerRequest, SerializedScene>
  constructor(
    private readonly document: SceneDocument,
    createWorker: () => DocumentWorkerPort = () =>
      new Worker(new URL('./save.worker.js', import.meta.url), { type: 'module' }),
  ) {
    this.pool = new DocumentWorkerPool(document, createWorker, 1)
  }
  async checkpoint(snapshot?: SceneSnapshot): Promise<SerializedScene> {
    if (this.document.isPartialLoad) throw new Error('Scene is still loading')
    try {
      return await this.pool.run({ snapshot })
    } catch (error) {
      if (error instanceof StaleWorkerResultError) throw error
      if (this.document.isPartialLoad) throw new Error('Scene is still loading')
      const saved = snapshot ?? this.document.snapshot()
      return { json: JSON.stringify(saved), nodeCount: Object.keys(saved.nodes).length }
    }
  }
  dispose(): void {
    this.pool.dispose()
  }
}
