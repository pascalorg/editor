import './worker-scope'
import type { SceneSnapshot } from '../store/history-control'
import { createDocumentWorkerHandler, type DocumentWorkerMessage } from './worker'

export type SaveWorkerRequest = { snapshot?: SceneSnapshot }
export type SerializedScene = { json: string; nodeCount: number }
const handle = createDocumentWorkerHandler<SaveWorkerRequest, SerializedScene>(
  (document, input) => {
    const snapshot = input.snapshot ?? document.snapshot()
    return { json: JSON.stringify(snapshot), nodeCount: Object.keys(snapshot.nodes).length }
  },
  (result) => self.postMessage(result),
)
self.onmessage = (event: MessageEvent<DocumentWorkerMessage<SaveWorkerRequest>>) =>
  handle(event.data)
