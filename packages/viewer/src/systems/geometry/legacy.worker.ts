import '@pascal-app/core/worker-scope'
import { createDocumentWorkerHandler, type DocumentWorkerMessage } from '@pascal-app/core/document'
import {
  buildPageWorkerResult,
  type PageWorkerOutput,
  type PageWorkerRequest,
  pageTransfers,
} from '../../engine/compiler/page-worker'

const handle = createDocumentWorkerHandler<PageWorkerRequest, PageWorkerOutput>(
  (_document, input) => buildPageWorkerResult(input),
  (result, transfer) => self.postMessage(result, { transfer }),
  pageTransfers,
)
self.onmessage = (event: MessageEvent<DocumentWorkerMessage<PageWorkerRequest>>) =>
  handle(event.data)
