import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('the MCP geometry-script worker strips plain geometry instead of JSON-exploding typed arrays', async () => {
  const workerPath = fileURLToPath(new URL('./geometry-script-worker.ts', import.meta.url))
  const child = spawn(process.execPath, [workerPath], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] })
  const chunks: Buffer[] = []
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk))
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  child.stdin.end(
    JSON.stringify({
      code: `import * as THREE from 'three'; export function build(){ return new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshStandardMaterial()) }`,
    }),
  )
  expect(await exited, stderr).toBe(0)
  const message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  expect(message).toMatchObject({ ok: true, glb: expect.stringMatching(/.+/) })
  expect(message.compiled).toBeObject()
  expect('geometry' in message.compiled).toBe(false)
})
