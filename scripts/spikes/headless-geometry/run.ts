// Spike S5: meshes by node id for the walls, slabs, doors and stairs of a saved scene, built by the
// viewer's own geometry code with no browser, no React renderer and no editor store.
//
//   bun ./editor/scripts/spikes/headless-geometry/run.ts <scene.json> --out <dir>
//
// Run from the repository root (never with the working directory inside `editor/`). Writes
// `<dir>/manifest.json` and `<dir>/meshes/<id>.bin`; logs go to stderr. See FINDINGS.md.
import { type AnyNode, resolveLevelId, worldPoses } from '@pascal-app/core'
import { createSnapshotSpatialGrid, withSpatialGrid } from '@pascal-app/core/spatial-grid'
import { BUILDERS, BuildContext, type Outcome } from './families'
import type { Frame } from './mesh'
import {
  type Entry,
  type Family,
  meshBytes,
  meshRecord,
  OUTPUT_FORMAT,
  writeOutput,
} from './output'
import { levelOf, loadDocument, registerStairDefinitions } from './scene'
import { HeadlessUnsupported } from './unsupported'

function parseArgs(argv: string[]): { scene: string; out: string } {
  const outAt = argv.indexOf('--out')
  const out = outAt >= 0 ? argv[outAt + 1] : undefined
  const scene = argv.find((arg, i) => !arg.startsWith('--') && i !== outAt + 1)
  if (!scene || !out) {
    console.error(
      'usage: bun ./editor/scripts/spikes/headless-geometry/run.ts <scene.json> --out <dir>',
    )
    process.exit(2)
  }
  return { scene, out }
}

function attempt(build: () => Outcome): Outcome {
  try {
    return build()
  } catch (error) {
    if (error instanceof HeadlessUnsupported)
      return { status: 'unsupported', reason: error.message }
    const message = error instanceof Error ? error.message : String(error)
    return { status: 'unsupported', reason: `builder threw: ${message.split('\n')[0]}` }
  }
}

const round = (value: number) => Math.round(value * 1e6) / 1e6

async function main() {
  const { scene, out } = parseArgs(process.argv.slice(2))
  const started = performance.now()
  registerStairDefinitions()
  const { nodes, materials } = await loadDocument(scene)
  const loaded = performance.now()

  const ids = Object.keys(nodes).sort()
  // `worldPose` of every node, resolved up front and outside the support grid's scope, as any
  // other headless host would ask it.
  const poses = worldPoses(nodes as never)
  const poseOf = new Map<string, Frame | null>(
    ids.map((id) => [id, poses.pose(id as never) as Frame | null]),
  )
  const ctx = new BuildContext(nodes, materials, poseOf)
  const grid = createSnapshotSpatialGrid(() => nodes as Record<string, AnyNode>, resolveLevelId)

  const entries: Record<string, Entry> = {}
  const files = new Map<string, Uint8Array>()
  const timings = new Map<Family, { seconds: number; ok: number; other: number }>()
  withSpatialGrid(
    () => grid,
    () => {
      for (const id of ids) {
        const node = nodes[id]!
        if (!(node.type in BUILDERS)) continue
        const kind = node.type as Family
        const from = performance.now()
        const outcome = attempt(() => BUILDERS[kind](ctx, node as never))
        const timing = timings.get(kind) ?? { seconds: 0, ok: 0, other: 0 }
        timing.seconds += (performance.now() - from) / 1000
        const entry: Entry = { kind, levelId: levelOf(nodes, id), status: outcome.status }
        if (outcome.status !== 'ok') {
          entry.reason = outcome.reason
          timing.other += 1
        } else if (!outcome.sink.positions.every(Number.isFinite)) {
          entry.status = 'unsupported'
          entry.reason = 'the builder produced non-finite positions'
          timing.other += 1
        } else {
          const bytes = meshBytes(outcome.sink)
          entry.producedBy = outcome.producedBy
          entry.mesh = meshRecord(id, bytes, outcome.sink.positions.length / 3)
          if (outcome.parts) entry.parts = outcome.parts
          if (outcome.opening) entry.opening = outcome.opening
          files.set(entry.mesh.file, bytes)
          timing.ok += 1
        }
        timings.set(kind, timing)
        entries[id] = entry
      }
    },
  )

  writeOutput(
    out,
    {
      format: OUTPUT_FORMAT,
      frame: 'site',
      nodes: entries,
      // Where `worldPose` disagrees with what the viewer draws, the mesh follows the viewer; the
      // distance between the two frames, in metres.
      worldPoseDisagreements: Object.fromEntries(
        [...ctx.disagreements].map(([id, gap]) => [id, Number.isFinite(gap) ? round(gap) : null]),
      ),
    },
    files,
  )

  for (const [kind, { seconds, ok, other }] of [...timings].sort()) {
    console.error(`[s5] ${kind}: ${ok} ok, ${other} not ok, ${seconds.toFixed(2)} s`)
  }
  const byKind = new Map<string, number>()
  for (const id of ctx.disagreements.keys()) {
    const kind = nodes[id]?.type ?? '?'
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
  }
  console.error(
    `[s5] worldPose disagreements: ${[...byKind].map(([kind, n]) => `${n} ${kind}`).join(', ') || 'none'}`,
  )
  console.error(
    `[s5] load ${((loaded - started) / 1000).toFixed(2)} s, total ${((performance.now() - started) / 1000).toFixed(2)} s`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
