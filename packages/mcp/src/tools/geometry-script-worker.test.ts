import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

async function runWorker(code: string) {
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
  child.stdin.end(JSON.stringify({ code }))
  expect(await exited, stderr).toBe(0)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

test('the MCP geometry-script worker strips plain geometry instead of JSON-exploding typed arrays', async () => {
  const message = await runWorker(
    `import * as THREE from 'three'; export function build(){ return new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshStandardMaterial()) }`,
  )
  expect(message).toMatchObject({ ok: true, glb: expect.stringMatching(/.+/) })
  expect(message.compiled).toBeObject()
  expect('geometry' in message.compiled).toBe(false)
})

test('the MCP geometry-script worker answers the bytes of every visual tier its manifest names', async () => {
  const { compiled, sidecars } = await runWorker(
    `import * as THREE from 'three'; export function build(){ return new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1, 24, 24, 24), new THREE.MeshStandardMaterial()) }`,
  )
  const { lod1, lod2 } = compiled.manifest.lods
  expect([lod1.kind, lod2.kind]).toEqual(['mesh', 'mesh'])
  for (const { artifact } of [lod1, lod2]) {
    const bytes = Buffer.from(sidecars[artifact], 'base64')
    expect(new Bun.CryptoHasher('sha256').update(bytes).digest('hex')).toBe(artifact)
  }
})
