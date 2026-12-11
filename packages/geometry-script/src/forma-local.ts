import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GeometryScriptParamValue } from '@pascal-app/core'
import { assertScriptSize, readParamSpecs, resolveParams } from './compile'
import { type FormaRun, formaRun, parseFormaHeader } from './forma'

const PARAM_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORMA_LINE_ERROR_RE = /^ERR:\s*(?:line\s+(\d+):\s*)?(.+)$/m

function buildScalarPrefix(resolved: Record<string, GeometryScriptParamValue>): string[] {
  const lines: string[] = []
  for (const [id, value] of Object.entries(resolved)) {
    if (!PARAM_IDENT_RE.test(id)) {
      throw new Error(`Forma param "${id}" must be a valid identifier`)
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error(`Forma param "${id}" is not finite`)
      lines.push(`${id} = ${value}`)
    } else if (typeof value === 'boolean') {
      lines.push(`${id} = ${value ? 1 : 0}`)
    } else {
      throw new Error(`Forma param "${id}" must be a number or boolean (got string)`)
    }
  }
  return lines
}

function parseFormaError(stderr: string, prefixLines: number): { error: string; line?: number } {
  const trimmed = stderr.trim()
  const match = FORMA_LINE_ERROR_RE.exec(trimmed)
  if (!match) return { error: trimmed || 'Forma failed' }
  const rawLine = match[1] ? Number.parseInt(match[1], 10) : undefined
  const line =
    rawLine !== undefined && Number.isFinite(rawLine)
      ? Math.max(1, rawLine - prefixLines)
      : undefined
  return { error: match[2]!.trim(), line }
}

/**
 * Runs a Forma-Pipe module with a local Forma binary (`forma eval --strict --no-fs --scene`).
 * `--no-fs` disables filesystem mesh imports inside the script, while keeping execution
 * out-of-process like `runBlenderLocally`.
 */
export async function runFormaLocally(input: {
  forma: string
  code: string
  params?: Record<string, GeometryScriptParamValue>
  timeoutMs?: number
}): Promise<FormaRun> {
  assertScriptSize(input.code)
  const header = parseFormaHeader(input.code)
  const specs = readParamSpecs(header.params)
  const resolved = resolveParams(specs, input.params ?? {})
  const prefixLines = buildScalarPrefix(resolved)
  const script = prefixLines.length > 0 ? `${prefixLines.join('\n')}\n${input.code}` : input.code

  const directory = await mkdtemp(join(tmpdir(), 'pascal-forma-'))
  try {
    const scriptPath = join(directory, 'model.forma')
    const outPath = join(directory, 'model.glb')
    await writeFile(scriptPath, script, 'utf8')

    let stderr = ''
    let exitCode: number | null = null
    await new Promise<void>((resolveProc, rejectProc) => {
      const child = spawn(
        input.forma,
        ['eval', '--strict', '--no-fs', '--scene', '--out', outPath, scriptPath],
        { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH ?? '' } },
      )
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        rejectProc(new Error(`The script ran longer than ${(input.timeoutMs ?? 30_000) / 1000} s`))
      }, input.timeoutMs ?? 30_000)
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-4000)
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        rejectProc(error)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        exitCode = code
        resolveProc()
      })
    })

    if (exitCode !== 0) {
      const parsed = parseFormaError(stderr, prefixLines.length)
      return formaRun({ ok: false, error: parsed.error, line: parsed.line }, null)
    }

    const glb = new Uint8Array(await readFile(outPath))
    return formaRun(
      {
        ok: true,
        mount: header.mount,
        params: header.params,
        resolved,
        partTypes: header.partTypes,
        anchors: header.anchors,
      },
      glb,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
