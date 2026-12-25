import { expect, test } from 'bun:test'
import type { ProceduralItemNode } from '../procedural-items'
import { LevelNode } from '../schema/nodes/level'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { type SceneCommit, subscribeSceneCommits } from './history-control'
import useScene from './use-scene'

globalThis.requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
globalThis.cancelAnimationFrame ??= () => {}

test('draft snapshots do not enumerate unaffected procedural attachment maps', () => {
  const saved = useScene.getState()
  const level = LevelNode.parse({})
  const draft = LevelNode.parse({ metadata: { isNew: true } })
  let enumerations = 0
  let reads = 0
  const maps = Array.from(
    { length: 1000 },
    (_, i) =>
      new Proxy(
        Object.fromEntries(Array.from({ length: 100 }, (_, j) => [`item_${i}_${j}`, 'top'])),
        {
          ownKeys(target) {
            enumerations++
            return Reflect.ownKeys(target)
          },
          get(target, key, receiver) {
            reads++
            return Reflect.get(target, key, receiver)
          },
        },
      ),
  )
  const nodes = Object.fromEntries([
    [level.id, level],
    [draft.id, draft],
    ...maps.map((attachments, i) => {
      const id = `procedural-item_${i}` as AnyNodeId
      return [
        id,
        { id, type: 'procedural-item', metadata: {}, children: [], attachments } as AnyNode,
      ]
    }),
  ]) as Record<AnyNodeId, AnyNode>
  // `updateNode` batches its dirty-node flush through rAF, which bun's test
  // runtime has no DOM to supply. Every other core test that reaches this path
  // stubs it; this one used to pass only when one of them happened to run first
  // and leak the global, so on a runner that ordered the files differently it
  // failed with a bare ReferenceError.
  const savedRaf = globalThis.requestAnimationFrame
  const savedCancelRaf = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame
  // Observers isolate listener exceptions. Check every snapshot in the test
  // body, after the paused setup has published its owned attachment map.
  const snapshots: SceneCommit['current'][] = []
  const stop = subscribeSceneCommits((commit) => {
    snapshots.push(commit.current)
  })
  try {
    useScene.temporal.getState().pause()
    useScene.setState({
      nodes,
      rootNodeIds: [level.id, draft.id],
      collections: {},
      materials: {},
      installedPlugins: [],
    })
    useScene.temporal.getState().clear()
    const ownedAttachments = (useScene.getState().nodes['procedural-item_0'] as ProceduralItemNode)
      .attachments
    enumerations = 0
    reads = 0
    useScene.temporal.getState().resume()
    const count = snapshots.length
    useScene.getState().updateNode(level.id, { name: 'Snapshot trigger' })
    expect(snapshots.length).toBeGreaterThan(count)
    for (const snapshot of snapshots) {
      expect(snapshot.nodes[draft.id]).toBeUndefined()
      expect((snapshot.nodes['procedural-item_0'] as ProceduralItemNode).attachments).toBe(
        ownedAttachments,
      )
    }
    console.log(`100k attachment snapshot: enumerations=${enumerations}, entry reads=${reads}`)
    expect(enumerations).toBe(0)
    expect(reads).toBe(0)
  } finally {
    stop()
    useScene.temporal.getState().pause()
    useScene.setState(saved)
    useScene.temporal.getState().clear()
    useScene.temporal.getState().resume()
    globalThis.requestAnimationFrame = savedRaf
    globalThis.cancelAnimationFrame = savedCancelRaf
  }
})
