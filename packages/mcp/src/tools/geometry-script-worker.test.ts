import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('defect 10: MCP geometry-script worker strips PlainGeometryResult instead of JSON-exploding typed arrays', async () => {
  const workerPath = fileURLToPath(new URL('./geometry-script-worker.ts', import.meta.url))
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath], {
      env: {},
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`worker exited ${code}: ${stderr}`))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
    child.stdin.end(
      JSON.stringify({
        code: `import * as THREE from 'three'; export function build(){ return new THREE.Mesh(new THREE.BoxGeometry(1, 2, 1), new THREE.MeshStandardMaterial()) }`,
      }),
    )
  })
  const message = JSON.parse(stdout) as {
    ok: boolean
    compiled?: Record<string, unknown>
    glb?: string
  }
  expect(message.ok).toBe(true)
  expect(typeof message.glb).toBe('string')
  expect(message.glb!.length).toBeGreaterThan(0)
  expect(message.compiled).toBeDefined()
  expect('geometry' in message.compiled!).toBe(false)
})
