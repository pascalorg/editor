import { sceneRegistry, useScene } from '@pascal-app/core'
import type { Vector3 } from 'three'
import type { RenderCompiler } from '../../../engine/compiler/render-compiler'
import type { FrameWorkBudget } from '../../../engine/stream-contracts'
import { colliderSourceRevision } from './collider-invalidation'
import { createColliderStream } from './collider-stream'
import { type WalkWorld, withinWalkCoverage } from './walk-world'

type StreamEntry = {
  nodes: ReturnType<typeof useScene.getState>['nodes']
  sources: string
  sourceRevision: number
  registryRevision: number
  stream: ReturnType<typeof createColliderStream>
  users: number
  timer?: ReturnType<typeof setTimeout>
}
let streamEntry: StreamEntry | undefined

/**
 * The cells of the scene as it is now, or those that are still being built. While models stream in,
 * the sources change more often than a build takes: one that started over each time would never
 * end. Its lease is `behind` then, and whoever holds it asks again once it is there.
 *
 * With nothing under their feet (`grounded` is false) a walker takes finished cells that are behind.
 */
export function acquireWalkColliderCells(workers: RenderCompiler['workers'], grounded = true) {
  const { nodes } = useScene.getState()
  const sourceRevision = colliderSourceRevision
  const registryRevision = sceneRegistry.revision
  const sources = `${registryRevision}|${sourceRevision}`
  const known = streamEntry?.nodes === nodes ? streamEntry : undefined
  const behind = known?.sources !== sources
  const usable = known && (!behind || known.stream.building || (!grounded && known.stream.standing))
  const entry = usable
    ? known
    : {
        nodes,
        sources,
        sourceRevision,
        registryRevision,
        stream: createColliderStream(workers),
        users: 0,
      }
  streamEntry = entry
  clearTimeout(entry.timer)
  entry.users++
  let released = false
  const forget = () => {
    if (streamEntry === entry) streamEntry = undefined
  }
  const release = () => {
    if (released) return
    released = true
    if (--entry.users > 0) return
    entry.timer = setTimeout(() => {
      forget()
      entry.stream.dispose()
    }, 150)
  }
  return {
    stream: entry.stream,
    /** Nothing is there, and that is how the scene is now. A build that is `behind` cannot tell. */
    get empty() {
      return entry.stream.empty && !(usable && behind)
    },
    /** The document that its holder asked for. */
    revision: useScene.document.revision(),
    /** Collider source and registry revisions captured when the underlying stream began. */
    sourceRevision: entry.sourceRevision,
    registryRevision: entry.registryRevision,
    behind: !!usable && behind,
    release,
    /** For cells that were built while their own floor was: nobody else gets them. */
    discard() {
      forget()
      release()
    },
  }
}

export type WalkCells = ReturnType<typeof acquireWalkColliderCells>

/**
 * Builds on `next`, and keeps the ground of `installed` under the walker until `next` covers the
 * place they have walked to meanwhile, or has found that nothing is left there. Returns whose
 * `world` it is: null is no news while the lease is the installed one. While `landing` nothing is
 * taken away, as walls without a floor count for nothing then.
 */
export function advanceWalkCells(
  next: WalkCells,
  installed: WalkCells | null,
  position: Vector3,
  spawnColumn: boolean,
  budget: FrameWorkBudget | undefined,
  landing: boolean,
): { lease: WalkCells; world: WalkWorld | null } {
  const world = next.stream.advance(position, spawnColumn, budget, landing)
  if (
    !installed ||
    installed === next ||
    (world ? withinWalkCoverage(world, position) : !landing && next.empty)
  )
    return { lease: next, world }
  const { stream } = installed
  const kept = stream.needsUpdate(position) ? stream.advance(position, false, budget) : null
  return { lease: installed, world: kept }
}
