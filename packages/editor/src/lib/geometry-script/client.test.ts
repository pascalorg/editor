import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { collectGeometryTransferables } from '@pascal-app/core/geometry'
import { compileGeometryScript } from '@pascal-app/geometry-script'

test('the sandbox relays only requested results and transfers every geometry buffer', async () => {
  // Run FRAME_HTML's inline script against a fake parent window and Worker.
  const source = readFileSync(fileURLToPath(new URL('./client.ts', import.meta.url)), 'utf8')
  const iframeScript = source.match(/<script>([\s\S]*?)<\/script>/)![1]!
  const compiled = await compileGeometryScript({
    code: `import * as THREE from 'three'; export function build(){const m=new THREE.InstancedMesh(new THREE.BoxGeometry(1,2,1),new THREE.MeshStandardMaterial(),2);for(let i=0;i<2;i++)m.setMatrixAt(i,new THREE.Matrix4().makeTranslation(i*2,1,0));return m}`,
  })
  const expected = new Set([compiled.glb, ...collectGeometryTransferables(compiled.geometry!)])
  const posted: Array<{ message: unknown; transfer?: unknown[] }> = []
  const parent = {
    postMessage: (message: unknown, _origin: string, transfer?: unknown[]) =>
      posted.push({ message, transfer }),
  }
  let onMessage: (event: { source: unknown; data: unknown }) => void = () => {}
  let worker: { onmessage?: (event: { data: unknown }) => void } = {}
  class FakeWorker {
    onmessage?: (event: { data: unknown }) => void
    postMessage() {}
    constructor() {
      worker = this
    }
  }
  const listen = (type: string, handler: typeof onMessage) => {
    if (type === 'message') onMessage = handler
  }
  const url = { createObjectURL: () => 'blob:test' }
  new Function('parent', 'addEventListener', 'Worker', 'URL', 'Blob', iframeScript)(
    parent,
    listen,
    FakeWorker,
    url,
    Blob,
  )
  onMessage({ source: parent, data: { type: 'start', source: '' } })
  worker.onmessage!({ data: { ready: true } })
  worker.onmessage!({ data: { ready: true } })
  worker.onmessage!({ data: { id: 1, ok: true, output: compiled } })
  expect(posted.map(({ message }) => message)).toEqual([{ frame: true }, { ready: true }])
  onMessage({ source: parent, data: { id: 1, code: '' } })
  worker.onmessage!({ data: { id: 1, ok: true, output: compiled } })
  worker.onmessage!({ data: { id: 1, ok: true, output: compiled } })
  expect(posted).toHaveLength(3)
  onMessage({ source: parent, data: { id: 2, code: '' } })
  worker.onmessage!({ data: { id: 2, ok: false, error: 'x'.repeat(3000) } })
  expect(posted.at(-1)?.message).toEqual({ id: 2, ok: false, error: 'x'.repeat(2000) })
  let id = 2
  for (const metadata of [new Map(), new Set(), new Blob(['sample']), 1n]) {
    id++
    onMessage({ source: parent, data: { id, code: '' } })
    worker.onmessage!({ data: { id, ok: true, output: { metadata } } })
    expect(posted.at(-1)?.message).toMatchObject({ id, ok: false })
  }
  const reply = posted.find(({ message }) => typeof message === 'object' && 'id' in message!)
  const transferred = new Set(reply!.transfer)
  expect([transferred.size, [...expected].every((b) => transferred.has(b))]).toEqual([
    expected.size,
    true,
  ])
})
