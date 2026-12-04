import type { SceneSnapshot } from '../store/history-control'
import { createDocumentWorkerHandler, type DocumentWorkerMessage } from './worker'

export type SaveWorkerRequest = { snapshot?: SceneSnapshot }
export type SerializedScene = { json: string; nodeCount: number }
const handle = createDocumentWorkerHandler<SaveWorkerRequest, SerializedScene>(
  (document, input) => {
    const { nodes, rootNodeIds, collections, materials, installedPlugins } =
      input.snapshot ?? document.snapshot()
    return {
      json: JSON.stringify({ nodes, rootNodeIds, collections, materials, installedPlugins }),
      nodeCount: input.snapshot ? Object.keys(nodes).length : document.nodeCount,
    }
  },
  (result) => self.postMessage(result),
)
self.onmessage = (event: MessageEvent<DocumentWorkerMessage<SaveWorkerRequest>>) =>
  handle(event.data)
