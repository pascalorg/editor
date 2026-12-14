import '@pascal-app/core/worker-scope'
import {
  createDocumentWorkerHandler,
  type DocumentWorkerMessage,
  type GeometryWorkerRequest,
} from '@pascal-app/core/document'
import { buildHedgeArraysOn, type HedgeArrays, hedgeArrayTransfers } from './hedge-arrays'

const handle = createDocumentWorkerHandler<GeometryWorkerRequest, HedgeArrays>(
  buildHedgeArraysOn,
  (result, transfer) => self.postMessage(result, { transfer }),
  hedgeArrayTransfers,
)
self.onmessage = (event: MessageEvent<DocumentWorkerMessage<GeometryWorkerRequest>>) =>
  handle(event.data)
