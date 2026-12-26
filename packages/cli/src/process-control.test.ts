import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import spawn from 'cross-spawn'
import { isProcessRunning, killCommand } from './process-control.js'

const directory = await mkdtemp(path.join(os.tmpdir(), 'pascal-process-control-test-'))

afterAll(() => rm(directory, { recursive: true, force: true }))

test('stops the process behind an npm command', async () => {
  const script = path.join(directory, 'command.mjs')
  await writeFile(script, 'console.log(process.pid)\nsetInterval(() => {}, 1000)\n')
  const windows = process.platform === 'win32'
  const command = path.join(directory, windows ? 'command.cmd' : 'command')
  await writeFile(
    command,
    windows
      ? `@"${process.execPath}" "${script}"\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,
    { mode: 0o755 },
  )

  const child = spawn(command, [], { stdio: ['ignore', 'pipe', 'ignore'] })
  const pid = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.stdout?.once('data', (chunk: Buffer) => resolve(Number(chunk.toString())))
  })
  expect(isProcessRunning(pid)).toBe(true)

  killCommand(child)

  const deadline = Date.now() + 5_000
  while (isProcessRunning(pid) && Date.now() < deadline) await Bun.sleep(50)
  const stopped = !isProcessRunning(pid)
  if (!stopped) process.kill(pid, 'SIGKILL')
  expect(stopped).toBe(true)
}, 15_000)
