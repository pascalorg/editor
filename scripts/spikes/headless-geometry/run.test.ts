// S5 gate: "a script with no browser outputs meshes by node id for walls, slabs, doors and
// stairs, identical on two runs." The spike is `run.ts` beside this file; this gate and its
// `gate-*.ts` helpers are not edited while implementing it. Run from the repository root:
//   bun test ./editor/scripts/spikes/headless-geometry/run.test.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkDoors,
  checkScene,
  checkSlabs,
  checkStairs,
  checkWalls,
  coverage,
  FAMILY_KINDS,
  type GateScene,
  listFiles,
  loadGateScene,
  readOutput,
  type SpikeOutput,
} from './gate-checks'

const HERE = import.meta.dir
const SCRIPT = join(HERE, 'run.ts')
const PRELOAD = join(HERE, 'gate-preload.ts')
const FIXTURES = join(HERE, '../../../packages/core/src/lib/__fixtures__/plate-corpus/review')
// Production scenes standing in for the captured office until one is named (gate G1).
const SCENES = {
  'scene-26': join(FIXTURES, 'scene-26.json'),
  'scene-07': join(FIXTURES, 'scene-07.json'),
}
const RUN_TIMEOUT_MS = 60_000

type HeadlessReport = {
  forbiddenModules: string[]
  domAssignments: string[]
  domPresentAtStart: string[]
  webgpu: boolean
  reactLoaded: boolean
  globalSceneStores: number
  globalSceneStoreWrites: number
  globalSceneNodesAtExit: number
}
type Run = {
  label: string
  out: string
  exitCode: number | null
  stderr: string
  report: HeadlessReport | null
  seconds: number
}

let tmp = ''
const runs: Record<'first' | 'second' | 'shuffled' | 'scene-07', Run> = {} as never
const scenes = {} as Record<keyof typeof SCENES, GateScene>
const outputs = {} as Record<keyof typeof SCENES, SpikeOutput>

async function runSpike(label: string, scene: string): Promise<Run> {
  const out = join(tmp, label)
  const reportPath = join(tmp, `${label}.headless.json`)
  const started = performance.now()
  const child = Bun.spawn([process.execPath, '--preload', PRELOAD, SCRIPT, scene, '--out', out], {
    cwd: process.cwd(),
    env: { ...process.env, S5_HEADLESS_REPORT: reportPath },
    stdout: 'ignore',
    stderr: 'pipe',
    timeout: RUN_TIMEOUT_MS,
  })
  const stderr = await new Response(child.stderr).text()
  const exitCode = await child.exited
  return {
    label,
    out,
    exitCode,
    stderr: stderr.slice(-4000),
    report: existsSync(reportPath)
      ? (JSON.parse(readFileSync(reportPath, 'utf8')) as HeadlessReport)
      : null,
    seconds: (performance.now() - started) / 1000,
  }
}

/** The same document with its object keys reordered at every depth (arrays keep their order). */
function shuffleKeys(value: unknown, random: () => number): unknown {
  if (Array.isArray(value)) return value.map((item) => shuffleKeys(item, random))
  if (!value || typeof value !== 'object') return value
  const keys = Object.keys(value)
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[keys[i], keys[j]] = [keys[j]!, keys[i]!]
  }
  return Object.fromEntries(
    keys.map((key) => [key, shuffleKeys((value as Record<string, unknown>)[key], random)]),
  )
}

function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function expectNone(problems: string[]) {
  expect({ count: problems.length, first: problems.slice(0, 25) }).toEqual({ count: 0, first: [] })
}

function sameFiles(a: string, b: string): string[] {
  const files = listFiles(a)
  const others = listFiles(b)
  const problems: string[] = []
  if (files.length === 0) problems.push(`${a} is empty`)
  if (JSON.stringify(files) !== JSON.stringify(others)) problems.push('different file lists')
  for (const file of files)
    if (others.includes(file) && !readFileSync(join(a, file)).equals(readFileSync(join(b, file))))
      problems.push(`${file} differs`)
  return problems
}

describe('S5: headless geometry', () => {
  beforeAll(async () => {
    if (!existsSync(SCRIPT))
      throw new Error(
        `The spike script ${SCRIPT} does not exist: S5 is not implemented yet (see its contract).`,
      )
    tmp = mkdtempSync(join(tmpdir(), 's5-gate-'))
    const raw = JSON.parse(readFileSync(SCENES['scene-26'], 'utf8'))
    const shuffled = shuffleKeys(raw, seeded(26)) as Record<string, unknown>
    if (JSON.stringify(Object.keys(shuffled)) === JSON.stringify(Object.keys(raw)))
      throw new Error('the shuffle left the node order unchanged')
    const shuffledPath = join(tmp, 'scene-26-shuffled.json')
    writeFileSync(shuffledPath, JSON.stringify(shuffled))
    const [first, second, shuffledRun, other] = await Promise.all([
      runSpike('first', SCENES['scene-26']),
      runSpike('second', SCENES['scene-26']),
      runSpike('shuffled', shuffledPath),
      runSpike('scene-07', SCENES['scene-07']),
    ])
    Object.assign(runs, { first, second, shuffled: shuffledRun, 'scene-07': other })
    scenes['scene-26'] = await loadGateScene(SCENES['scene-26'])
    scenes['scene-07'] = await loadGateScene(SCENES['scene-07'])
    outputs['scene-26'] = readOutput(first.out)
    outputs['scene-07'] = readOutput(other.out)
  }, 4 * RUN_TIMEOUT_MS)

  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  })

  test('every run exits cleanly with no browser, canvas, GPU, reconciler or editor store', () => {
    for (const run of Object.values(runs)) {
      console.log(
        `[s5] ${run.label}: exit ${run.exitCode} in ${run.seconds.toFixed(1)} s; react loaded as a library: ${run.report?.reactLoaded}`,
      )
      expect({
        run: run.label,
        exitCode: run.exitCode,
        stderr: run.exitCode === 0 ? '' : run.stderr,
      }).toEqual({
        run: run.label,
        exitCode: 0,
        stderr: '',
      })
      expect(run.report).not.toBeNull()
      expect({
        run: run.label,
        forbiddenModules: run.report?.forbiddenModules,
        domAssignments: run.report?.domAssignments,
        domPresentAtStart: run.report?.domPresentAtStart,
        webgpu: run.report?.webgpu,
        globalSceneStoreWrites: run.report?.globalSceneStoreWrites,
        globalSceneNodesAtExit: run.report?.globalSceneNodesAtExit,
      }).toEqual({
        run: run.label,
        forbiddenModules: [],
        domAssignments: [],
        domPresentAtStart: [],
        webgpu: false,
        globalSceneStoreWrites: 0,
        globalSceneNodesAtExit: 0,
      })
    }
  })

  test('two runs in fresh processes write the same bytes', () => {
    expectNone(sameFiles(runs.first.out, runs.second.out))
  })

  test('the order of keys in the scene file does not change a byte', () => {
    expectNone(sameFiles(runs.first.out, runs.shuffled.out))
  })

  for (const name of Object.keys(SCENES) as (keyof typeof SCENES)[]) {
    describe(name, () => {
      test('the output is well-formed', () => {
        expectNone(outputs[name].problems)
      })

      for (const kind of FAMILY_KINDS)
        test(`every ${kind} is listed${kind === 'stair' ? '' : ' with a mesh'}`, () => {
          expectNone(coverage(scenes[name], outputs[name], kind))
        })

      test('walls match the document', () => {
        expectNone(checkWalls(scenes[name], outputs[name]))
      }, 30_000)

      test('slabs match the document', () => {
        expectNone(checkSlabs(scenes[name], outputs[name]))
      }, 30_000)

      test('doors match the document', () => {
        expectNone(checkDoors(scenes[name], outputs[name]))
      }, 30_000)

      test('stairs match the document', () => {
        expectNone(checkStairs(scenes[name], outputs[name]).problems)
      })

      test('every mesh sits in the scene, level above level', () => {
        expectNone(checkScene(scenes[name], outputs[name]))
      })
    })
  }

  test('scene-26 has a stair that reaches the floor above (what S6 routes up)', () => {
    const { arrivals } = checkStairs(scenes['scene-26'], outputs['scene-26'])
    expect(arrivals.length).toBeGreaterThan(0)
  })
})
