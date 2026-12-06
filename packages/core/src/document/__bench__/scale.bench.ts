import { familyVersionFields } from '../../ingress/family-versions'
import { ElementNode } from '../../schema/nodes/element'
import type { SceneSnapshot } from '../../store/history-control'
import { overridePlacement, placeElementSet } from '../element-ops'
import { SceneDocument } from '../scene-document'
import { saveReplicaPatch, serializeSceneSnapshot } from '../serialization'

const measure = <T>(run: () => T): [T, number] => {
  const start = performance.now()
  return [run(), performance.now() - start]
}
for (const size of [10000, 30000, 50000]) {
  const nodes = Array.from({ length: size }, () =>
    ElementNode.parse({ bimClass: 'column', containedIn: null }),
  )
  const snapshot: SceneSnapshot = {
    ...familyVersionFields(),
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: nodes.map((node) => node.id),
    collections: {},
    materials: {},
    installedPlugins: [],
  }
  const [doc, loadMs] = measure(() => new SceneDocument(snapshot))
  const { node } = placeElementSet(doc, {
    bimClass: 'column',
    generator: {
      kind: 'linear',
      count: 10000,
      axis: [1, 0, 0],
      pitch: 1,
      align: 'start',
      namePattern: '{i}',
    },
  })
  const placementId = node.placements!.rows[5000]!.placementId
  const [result, editMs] = measure(() =>
    overridePlacement(doc, { nodeId: node.id, placementId }, { name: 'Edited' }),
  )
  const [, undoMs] = measure(() => doc.history.undo())
  const [, serializeMs] = measure(() => serializeSceneSnapshot(doc.snapshot()))
  const [, revisionPreparationMs] = measure(() => structuredClone(saveReplicaPatch(result.commit!)))
  const chunks: number[] = []
  const staged = new SceneDocument()
  const chunkStart = performance.now()
  await staged.loadChunked(doc.snapshot(), { budgetMs: 4, onChunk: (ms) => chunks.push(ms) })
  const chunkedLoadMs = performance.now() - chunkStart
  const maxChunkMs = Math.max(...chunks)
  const [, loadedRowPoseEditMs] = measure(() =>
    overridePlacement(
      staged,
      { nodeId: node.id, placementId },
      { poseDelta: [0, 0.25, 0, 0, 0, 0] },
    ),
  )
  const [, loadedRowUndoMs] = measure(() => staged.history.undo())
  staged.dispose()
  console.log(
    JSON.stringify({
      size,
      loadMs,
      editMs,
      undoMs,
      serializeMs,
      revisionPreparationMs,
      loadedRowPoseEditMs,
      loadedRowUndoMs,
      chunkedLoadMs,
      maxChunkMs,
      chunks: chunks.length,
      slowChunks: chunks.flatMap((ms, i) => (ms > 15 ? [{ i, ms }] : [])),
      patchBytes: JSON.stringify(result.commit!.patch).length,
      inverseBytes: JSON.stringify(result.commit!.inverse).length,
    }),
  )
  doc.dispose()
}
