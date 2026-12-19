import { expect, test } from 'bun:test'

const RETURN_BOUND_MS = 4_000

test('duplicating a wall whose loaded ancestors cycle returns', async () => {
  const child = Bun.spawn(
    [process.execPath, new URL('./cyclic-ancestor-clipboard.harness.ts', import.meta.url).pathname],
    { stdout: 'pipe', stderr: 'pipe', cwd: new URL('../..', import.meta.url).pathname },
  )
  const finished = await Promise.race([
    child.exited.then((code) => ({ code })),
    new Promise<{ code: 'timeout' }>((resolve) =>
      setTimeout(() => resolve({ code: 'timeout' }), RETURN_BOUND_MS),
    ),
  ])
  if (finished.code === 'timeout') child.kill(9)
  const stderr = await new Response(child.stderr).text()
  expect(finished.code, stderr).toBe(0)
})
