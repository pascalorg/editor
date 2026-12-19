import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  type AnyNode,
  type AnyNodeId,
  CeilingNode,
  DuctSegmentNode,
  type GeometryContext,
  LevelNode,
  PipeSegmentNode,
} from '@pascal-app/core'
import { FAMILY_VERSIONS, normalizeScene } from '@pascal-app/core/scene-migrations'
import { apiGraphSchema } from '../../../../apps/editor/lib/graph-schema'
import { buildDuctSegmentFloorplan } from '../duct-segment/floorplan'
import { buildDuctSegmentGeometry } from '../duct-segment/geometry'
import { buildPipeSegmentFloorplan } from '../pipe-segment/floorplan'
import { buildPipeSegmentGeometry } from '../pipe-segment/geometry'
import { resolveRecipeDependencies } from './recipe-dependencies'
import { buildRunHangers } from './run-hangers'

/**
 * A few-meter run must not materialize one support per spacing step.
 * 2500 pieces is far above a support every couple of centimeters and far
 * below the step count of the spacing below (length / 1e-9).
 */
const MAX_PIECES = 2500
const ATTACK_SPACING = 1e-9
const PROBE_MS = 8_000

type Report = {
  bounded: boolean
  rejectedAt?: 'load' | 'draw'
  counts: Record<string, number>
  savedSpacing?: number
}

if (process.argv.includes('--probe')) {
  process.stdout.write(`${JSON.stringify(await probe())}\n`)
  process.exit(0)
}

test('opening a pipe or duct with tiny hanger spacing stays bounded', async () => {
  const report = await probeInChild()
  expect(report.bounded, JSON.stringify(report)).toBe(true)
  for (const count of Object.values(report.counts)) {
    expect(count).toBeLessThanOrEqual(MAX_PIECES)
  }
}, 20_000)

function probeInChild(): Promise<Report> {
  const script = fileURLToPath(import.meta.url)
  const cwd = fileURLToPath(new URL('../..', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, '--probe'], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=512' },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, PROBE_MS)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (signal === 'SIGKILL' || code === null) {
        resolve({
          bounded: false,
          counts: {},
        })
        return
      }
      const line = stdout.trim().split('\n').at(-1)
      if (code !== 0 || !line) {
        reject(new Error(`probe exited ${code}: ${stderr.slice(-2000) || stdout.slice(-2000)}`))
        return
      }
      resolve(JSON.parse(line) as Report)
    })
  })
}

async function probe(): Promise<Report> {
  const attack = sceneGraph(ATTACK_SPACING)
  const saved = apiGraphSchema.safeParse(attack)
  const stored = saved.success ? saved.data : attack
  const pipeId = Object.values(stored.nodes).find((node) => node?.type === 'pipe-segment')?.id
  const loaded = loadOrReject(stored, sceneGraph(1.5))
  if (loaded.rejected) return { bounded: true, rejectedAt: 'load', counts: {} }

  const scene = loaded.scene
  const counts: Record<string, number> = {}
  try {
    for (const kind of ['pipe-segment', 'duct-segment'] as const) {
      const node = Object.values(scene.nodes).find((entry) => entry?.type === kind)
      if (!node) throw new Error(`missing ${kind}`)
      const ctx = context(scene.nodes, node)
      const label = kind === 'pipe-segment' ? 'pipe' : 'duct'
      counts[`${label}Dependencies`] = resolveRecipeDependencies(node, ctx).hangers?.length ?? 0
      counts[`${label}Hangers`] = objectCount(buildRunHangers(node, ctx))
      counts[`${label}Geometry`] = objectCount(
        kind === 'pipe-segment'
          ? buildPipeSegmentGeometry(node, ctx)
          : buildDuctSegmentGeometry(node, ctx),
      )
      counts[`${label}Floorplan`] = objectCount(
        kind === 'pipe-segment'
          ? buildPipeSegmentFloorplan(node, ctx)
          : buildDuctSegmentFloorplan(node, ctx),
      )
    }
  } catch (error) {
    // Refusal counts only when ordinary spacing still draws. A throw from both
    // means the fixture or the builder is broken, not that the tiny spacing was stopped.
    if (!draws(sceneGraph(1.5))) throw error
    return { bounded: true, rejectedAt: 'draw', counts }
  }

  const savedPipe = pipeId ? stored.nodes[pipeId] : undefined
  return {
    bounded: Object.values(counts).every((count) => count <= MAX_PIECES),
    counts,
    savedSpacing:
      savedPipe && typeof savedPipe === 'object' && 'hangerSpacing' in savedPipe
        ? Number(savedPipe.hangerSpacing)
        : undefined,
  }
}

/** Load refusal counts only when the same scene with ordinary spacing still loads. */
function loadOrReject(
  attack: ReturnType<typeof sceneGraph>,
  control: ReturnType<typeof sceneGraph>,
): { rejected: true } | { rejected: false; scene: ReturnType<typeof normalizeScene>['scene'] } {
  try {
    return { rejected: false, scene: normalizeScene(attack).scene }
  } catch (error) {
    try {
      normalizeScene(control)
    } catch {
      throw error
    }
    return { rejected: true }
  }
}

function draws(graph: ReturnType<typeof sceneGraph>): boolean {
  const scene = normalizeScene(graph).scene
  for (const kind of ['pipe-segment', 'duct-segment'] as const) {
    const node = Object.values(scene.nodes).find((entry) => entry?.type === kind)
    if (!node) return false
    const ctx = context(scene.nodes, node)
    resolveRecipeDependencies(node, ctx)
    buildRunHangers(node, ctx)
    if (kind === 'pipe-segment') {
      buildPipeSegmentGeometry(node, ctx)
      buildPipeSegmentFloorplan(node, ctx)
    } else {
      buildDuctSegmentGeometry(node, ctx)
      buildDuctSegmentFloorplan(node, ctx)
    }
  }
  return true
}

function context(nodes: Record<string, AnyNode>, node: AnyNode): GeometryContext {
  const parent = node.parentId ? (nodes[node.parentId] ?? null) : null
  return {
    resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
    parent,
    children: [],
    siblings: [],
    sceneNodes: nodes,
  }
}

function objectCount(value: { children?: readonly unknown[] } | null | undefined): number {
  if (!value) return 0
  let count = 1
  for (const child of value.children ?? [])
    count += objectCount(child as { children?: readonly unknown[] })
  return count
}

function sceneGraph(spacing: number) {
  const level = LevelNode.parse({ height: 3 })
  const ceiling = CeilingNode.parse({
    parentId: level.id,
    polygon: [
      [-1, -1],
      [6, -1],
      [6, 3],
      [-1, 3],
    ],
    height: 2.8,
  })
  const pipe = PipeSegmentNode.parse({
    parentId: level.id,
    path: [
      [0, 2.2, 1],
      [4, 2.2, 1],
    ],
    autoHangers: true,
    hangerSpacing: spacing,
    hangerMaxReach: 2,
  })
  const duct = DuctSegmentNode.parse({
    parentId: level.id,
    path: [
      [0, 2.2, 1.5],
      [3, 2.2, 1.5],
    ],
    autoHangers: true,
    hangerSpacing: spacing,
    hangerMaxReach: 2,
  })
  level.children = [ceiling.id, pipe.id, duct.id]
  return {
    nodes: {
      [level.id]: level,
      [ceiling.id]: ceiling,
      [pipe.id]: pipe,
      [duct.id]: duct,
    },
    rootNodeIds: [level.id],
    familyVersions: { ...FAMILY_VERSIONS },
  }
}
