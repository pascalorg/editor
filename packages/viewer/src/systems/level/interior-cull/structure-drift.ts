import { type AnyNode, type AnyNodeId, sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { getLayoutRevision } from '../../../lib/layer-pass'
import { readPerfBatchStats } from '../../../lib/perf-panel-store'
import {
  type InteriorStructure,
  type StructureDelta,
  structureDelta,
} from '../interior-structure-build'
import type { InteriorCullViewerState } from './cull-view'
import { type FloorOccluders, opaquePlane } from './floor-occlusion'
import type { InteriorHolds } from './interior-holds'
import { packedFloorDrifted } from './packed-floor-detail'
import {
  _hashA,
  _hashB,
  computeAncestorTransformHash,
  computeObjectStructureHash,
} from './structure-hash'

const SAFETY_SLICE_MS = 0.1
/** A resting view is inspected whole, then left alone for this many frames. */
const SAFETY_REST_FRAMES = 60

function readDraws(structure: InteriorStructure | undefined) {
  if (!structure) return false
  const last = structure.epoch
  const batch = readPerfBatchStats()
  return (
    last.layout === getLayoutRevision() &&
    structure.draws.current() &&
    (last.batch === batch ||
      (last.batch.items === batch.items &&
        last.batch.instances === batch.instances &&
        last.batch.containers === batch.containers &&
        last.batch.joins === batch.joins &&
        last.batch.releases === batch.releases &&
        last.batch.geometryReplacements === batch.geometryReplacements &&
        last.batch.overflowRebuilds === batch.overflowRebuilds &&
        last.batch.geometryBytesCopied === batch.geometryBytesCopied))
  )
}

/** One answer per frame: the frame loop asks before an update, and the update asks again. */
export function createFrameFacts() {
  let facts: { delta?: StructureDelta; draws?: boolean } | undefined
  return {
    delta(
      structure: InteriorStructure | undefined,
      nodes: Readonly<Record<string, AnyNode>>,
      viewer: InteriorCullViewerState,
      checkProofs: boolean,
    ) {
      if (facts?.delta) return facts.delta
      const delta = structureDelta(structure, nodes, viewer, checkProofs)
      if (facts && (checkProofs || delta !== 'current')) facts.delta = delta
      return delta
    },
    drawsCurrent(structure: InteriorStructure | undefined) {
      if (!facts) return readDraws(structure)
      facts.draws ??= readDraws(structure)
      return facts.draws
    },
    /** Share the live-scene comparisons of one frame. */
    share(run: () => void) {
      facts = {}
      try {
        run()
      } finally {
        facts = undefined
      }
    },
  }
}

// Direct callers still get an exhaustive answer. The frame loop resumes this
// same walk in bounded slices only when the camera is stationary.
function* inspectStructure(
  structure: InteriorStructure | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
  planes: FloorOccluders,
  pages: ReadonlySet<THREE.Object3D>,
) {
  if (!structure) return
  for (const [levelId, entry] of structure.transforms) {
    const levelObj = sceneRegistry.nodes.get(levelId)
    if (levelObj) {
      computeAncestorTransformHash(levelObj)
      yield !entry.mounted || _hashA !== entry.a || _hashB !== entry.b
    } else yield entry.mounted
  }
  for (const [plate, height] of planes) yield opaquePlane(plate) !== height
  for (const obj of pages) {
    if (!(obj instanceof THREE.Mesh) || !obj.userData.nodeBatch || structure.draws.indoor.has(obj))
      continue
    yield packedFloorDrifted(obj, nodes)
  }
  for (const [id, metrics] of structure.metrics) {
    if (!nodes[id as AnyNodeId]) continue
    const obj = sceneRegistry.nodes.get(id)
    if (!obj) yield true
    else {
      computeObjectStructureHash(obj, id)
      yield _hashA !== metrics.sigA || _hashB !== metrics.sigB
    }
  }
}

/** Finds what moved in the scene without a revision to tell of it. */
export function createDriftScan(planes: FloorOccluders, holds: InteriorHolds) {
  let rawDrift = false
  let safetyScan: ReturnType<typeof inspectStructure> | undefined
  let safetyRest = 0
  return {
    get found() {
      return rawDrift
    },
    /** The structure was read again. */
    settle() {
      rawDrift = false
      safetyScan = undefined
    },
    cancel() {
      safetyScan = undefined
      safetyRest = 0
    },
    whole(
      structure: InteriorStructure | undefined,
      nodes: Readonly<Record<string, AnyNode>>,
    ): boolean {
      if (nodes !== structure?.epoch.nodes || sceneRegistry.revision !== structure.epoch.registry)
        return true
      for (const changed of inspectStructure(structure, nodes, planes, holds.heldObjects)) {
        if (changed) {
          rawDrift = true
          return true
        }
      }
      return false
    },
    slice(structure: InteriorStructure | undefined, nodes: Readonly<Record<string, AnyNode>>) {
      if (!safetyScan && safetyRest > 0) {
        safetyRest--
        return false
      }
      const deadline = performance.now() + SAFETY_SLICE_MS
      safetyScan ??= inspectStructure(structure, nodes, planes, holds.packedHolds)
      for (let row = 1; ; row++) {
        const step = safetyScan.next()
        if (step.done || step.value) {
          safetyScan = undefined
          safetyRest = step.done ? SAFETY_REST_FRAMES : 0
          rawDrift = !step.done
          return rawDrift
        }
        if (row >= 16 && (row & 3) === 0 && performance.now() >= deadline) return false
      }
    },
  }
}
