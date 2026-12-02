import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { collectGeometryTransferables } from '@pascal-app/core/geometry'
import { compileGeometryScript } from '@pascal-app/geometry-script'

test('defect 10: sandbox iframe forwards glb and every plain-geometry typed array buffer as transferables', async () => {
  const source = readFileSync(fileURLToPath(new URL('./client.ts', import.meta.url)), 'utf8')
  // Extract the inline <script> inside FRAME_HTML and run it with mock parent/Worker.
  const match = source.match(/<script>([\s\S]*?)<\/script>/)
  expect(match).not.toBeNull()
  const iframeScript = match![1]!

  const compiled = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build(){const m=new THREE.InstancedMesh(new THREE.BoxGeometry(1,2,1),new THREE.MeshStandardMaterial(),2);for(let i=0;i<2;i++)m.setMatrixAt(i,new THREE.Matrix4().makeTranslation(i*2,1,0));return m}`,
  })
  expect(compiled.geometry).toBeDefined()
  const expectedBuffers = new Set<ArrayBuffer>([
    compiled.glb,
    ...collectGeometryTransferables(compiled.geometry!),
  ])

  const posted: Array<{ message: unknown; transfer?: unknown[] }> = []
  let onMessage: ((event: { source: unknown; data: unknown }) => void) | undefined
  let workerInstance:
    | { onmessage?: (e: { data: unknown }) => void; postMessage: () => void }
    | undefined
  const fakeParent = {
    postMessage(message: unknown, _targetOrigin: string, transfer?: unknown[]) {
      posted.push({ message, transfer })
    },
  }
  class FakeWorker {
    onmessage?: (e: { data: unknown }) => void
    onerror?: (e: { message?: string }) => void
    postMessage() {}
    constructor() {
      workerInstance = this
    }
  }
  const fakeUrl = { createObjectURL: () => 'blob:test' }

  const run = new Function('parent', 'addEventListener', 'Worker', 'URL', 'Blob', iframeScript)
  run(
    fakeParent,
    (type: string, handler: (event: { source: unknown; data: unknown }) => void) => {
      if (type === 'message') onMessage = handler
    },
    FakeWorker,
    fakeUrl,
    Blob,
  )
  onMessage!({ source: fakeParent, data: { type: 'start', source: '' } })
  workerInstance!.onmessage!({ data: { id: 1, ok: true, output: compiled } })

  const reply = posted.find(
    (entry) => typeof entry.message === 'object' && entry.message !== null && 'id' in entry.message,
  )
  expect(reply).toBeDefined()
  const transferred = new Set(reply!.transfer ?? [])
  expect(transferred.size).toBe(expectedBuffers.size)
  for (const buffer of expectedBuffers) expect(transferred.has(buffer)).toBe(true)
})
