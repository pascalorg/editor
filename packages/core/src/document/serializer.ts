import type { SceneSnapshot } from '../store/history-control'
import type { SaveWorkerRequest, SerializedScene } from './save.worker'
import type { SceneDocument } from './scene-document'
import { DocumentWorkerPool, type DocumentWorkerPort } from './worker'

export type { SerializedScene } from './save.worker'
export class SceneSerializer {
  readonly pool: DocumentWorkerPool<SaveWorkerRequest, SerializedScene>
  constructor(
    document: SceneDocument,
    createWorker: () => DocumentWorkerPort = () =>
      new Worker(new URL('./save.worker.js', import.meta.url), { type: 'module' }),
  ) {
    this.pool = new DocumentWorkerPool(document, createWorker, 1)
  }
  checkpoint(snapshot?: SceneSnapshot): Promise<SerializedScene> {
    return this.pool.run({ snapshot })
  }
  dispose(): void {
    this.pool.dispose()
  }
}
