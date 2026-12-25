import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { spawn } from 'bun'

test('every placement tool works in plan before 3D was ever shown', async () => {
  // The fixture swaps the engine's GPU with a module mock, and Bun module mocks persist across
  // files: keep that out of the package suite.
  const fixture = fileURLToPath(new URL('./plan-tools-hidden-3d.fixture.tsx', import.meta.url))
  const child = spawn([process.execPath, 'test', fixture], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`${stdout}\n${stderr}`)
  expect(Number(stderr.match(/^ *(\d+) pass$/m)?.[1])).toBeGreaterThan(20)
}, 120_000)
