import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/**
 * An interior view must return for a scene an agent can save, including one
 * whose items parent each other. The child runs the save acceptance checks,
 * loads through the scene store, then plans the view and verifies the scene.
 */
test('an interior view of a scene with cyclic item parents returns', async () => {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('./cyclic-item-parent-view.child.ts', import.meta.url))],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const finished = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
      }, 15_000)
      child.on('exit', (code, signal) => {
        clearTimeout(timer)
        resolve({ code, signal })
      })
    },
  )
  expect(finished.signal, `interior planning did not return\n${stderr}\n${stdout}`).toBeNull()
  expect(finished.code, stderr || stdout).toBe(0)
  const reported = JSON.parse(stdout) as {
    ok: boolean
    results: { zoneId: string; retained: boolean }[]
  }
  expect(reported.ok).toBe(true)
  expect(reported.results.map((result) => result.zoneId)).toEqual([
    'zone_plain',
    'zone_mutual',
    'zone_self',
  ])
  // The acyclic room is the control: the same load and view path returns a plan.
  expect(reported.results[0]?.retained).toBe(false)
})
