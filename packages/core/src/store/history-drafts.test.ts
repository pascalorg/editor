import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { BuildingNode, ItemNode, LevelNode, WallNode } from '../schema'
import { ElementNode } from '../schema/nodes/element'
import type { AnyNodeId } from '../schema/types'
import {
  beginSceneHistoryPauseSession,
  getSceneHistoryPauseDepth,
  pauseSceneHistory,
  resumeSceneHistory,
  type SceneCommit,
  subscribeSceneCommits,
} from './history-control'
import useScene, {
  applySceneSnapshot,
  beginSceneHistoryDraft,
  clearSceneHistory,
  getSceneDocument,
  runSceneHistoryDraftWrite,
  sceneHistoryDraftRevertUpdates,
} from './use-scene'

// `updateNodesAction` batches dirty-marking through requestAnimationFrame.
type RafFn = (callback: (time: number) => void) => number
;(globalThis as { requestAnimationFrame?: RafFn }).requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
;(globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame ??= () => {}

const level = LevelNode.parse({ id: 'level_history_drafts', level: 0 })
const wall = WallNode.parse({
  id: 'wall_history_drafts',
  parentId: level.id,
  start: [0, 0],
  end: [4, 0],
})
const item = ItemNode.parse({
  id: 'item_history_drafts',
  parentId: level.id,
  asset: { id: 'box', name: 'Box', category: 'decor', thumbnail: '', src: '/box.glb' },
  position: [1, 0, 1],
})
const levelId = level.id as AnyNodeId
const wallId = wall.id as AnyNodeId
const itemId = item.id as AnyNodeId

let saved: ReturnType<typeof useScene.getState>
beforeEach(() => {
  saved = useScene.getState()
  useScene.setState({
    nodes: {
      [level.id]: { ...level, children: [wall.id, item.id] },
      [wall.id]: structuredClone(wall),
      [item.id]: structuredClone(item),
    },
    rootNodeIds: [level.id],
    collections: {},
    materials: {},
    installedPlugins: [],
    dirtyNodes: new Set(),
    readOnly: false,
  } as never)
  clearSceneHistory()
})
afterEach(() => {
  useScene.setState(saved, true)
  clearSceneHistory()
})

const past = () => useScene.temporal.getState().pastStates.length
const node = (id: AnyNodeId) => useScene.getState().nodes[id]
const wallStart = () => (node(wallId) as WallNode).start
const levelChildren = () => (node(levelId) as LevelNode).children

describe('scene history drafts', () => {
  test('saving during a move keeps its original pose and host, then saves the committed drop', () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    try {
      runSceneHistoryDraftWrite(() =>
        useScene.getState().updateNode(itemId, {
          position: [3, 0, 3],
          parentId: wallId,
          visible: false,
          metadata: { isTransient: true },
        }),
      )
      useScene.getState().updateNode(itemId, { name: 'Renamed while moving' })
      const document = getSceneDocument()
      expect(document.nodes[itemId]).toMatchObject({
        position: [1, 0, 1],
        parentId: levelId,
        visible: true,
        name: 'Renamed while moving',
      })
      expect(document.nodes[itemId]!.metadata?.isTransient).toBeUndefined()
      expect((document.nodes[levelId] as LevelNode).children).toContain(itemId)
      expect((document.nodes[wallId] as WallNode).children).not.toContain(itemId)
      expect((node(itemId) as ItemNode).position).toEqual([3, 0, 3])
    } finally {
      end()
    }
    expect(getSceneDocument().nodes[itemId]).toBe(node(itemId)!)
    expect((getSceneDocument().nodes[itemId] as ItemNode).position).toEqual([3, 0, 3])
  })

  test.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])('nested draft writes preserve their outer pause (raw=%s, throws=%s)', (raw, throws) => {
    const endDraft = beginSceneHistoryDraft(itemId, node(itemId)!)
    const owner = raw ? null : beginSceneHistoryPauseSession(useScene)
    if (raw) useScene.temporal.getState().pause()
    const write = () =>
      runSceneHistoryDraftWrite(() =>
        runSceneHistoryDraftWrite(() => {
          pauseSceneHistory(useScene)
          try {
            useScene.getState().updateNode(itemId, { position: [3, 0, 3] })
          } finally {
            resumeSceneHistory(useScene)
          }
          if (throws) throw new Error('Draft callback failed')
        }),
      )
    if (throws) expect(write).toThrow('Draft callback failed')
    else write()
    expect(getSceneHistoryPauseDepth()).toBe(raw ? 0 : 1)
    expect(useScene.temporal.getState().isTracking).toBe(false)
    expect(past()).toBe(0)
    expect(sceneHistoryDraftRevertUpdates([itemId])).toEqual([
      { id: itemId, data: { position: item.position } },
    ])
    endDraft()
    if (owner) owner.end()
    else useScene.temporal.getState().resume()
    expect(getSceneHistoryPauseDepth()).toBe(0)
    expect(useScene.temporal.getState().isTracking).toBe(true)
    useScene.getState().updateNode(wallId, { name: 'After owner release' })
    expect(past()).toBe(1)
  })

  test('ending a counted owner during a draft write does not leave a raw pause', () => {
    const owner = beginSceneHistoryPauseSession(useScene)
    runSceneHistoryDraftWrite(() => owner.end())
    expect(getSceneHistoryPauseDepth()).toBe(0)
    expect(useScene.temporal.getState().isTracking).toBe(true)
  })

  test.each([true, false])(
    'a co-holder never re-records carry metadata after restoration (metadata present=%s)',
    (present) => {
      if (!present) {
        const { metadata: _metadata, ...withoutMetadata } = node(itemId)!
        useScene.setState({
          nodes: { ...useScene.getState().nodes, [itemId]: withoutMetadata },
        } as never)
        clearSceneHistory()
      }
      const endMover = beginSceneHistoryDraft(itemId, node(itemId)!)
      const endOverlay = beginSceneHistoryDraft(itemId, node(itemId)!)
      runSceneHistoryDraftWrite(() =>
        useScene.getState().updateNode(itemId, { metadata: { isTransient: true } }),
      )
      useScene.getState().updateNode(itemId, { metadata: { isTransient: true, tag: 'agent' } })
      runSceneHistoryDraftWrite(() =>
        useScene.getState().updateNodes(sceneHistoryDraftRevertUpdates([itemId]) as never),
      )
      endMover()
      useScene.getState().updateNode(wallId, { name: 'Foreign wall edit' })
      expect(useScene.temporal.getState().pastStates.at(-1)!.nodes![itemId]?.metadata).toEqual({
        tag: 'agent',
      })
      endOverlay()
      useScene.temporal.getState().undo()
      expect(node(itemId)?.metadata).toEqual({ tag: 'agent' })
    },
  )

  test('foreign metadata remains undoable while carry metadata stays out of history', () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    runSceneHistoryDraftWrite(() =>
      useScene.getState().updateNode(itemId, { metadata: { isTransient: true } }),
    )
    useScene.getState().updateNode(itemId, { metadata: { isTransient: true, tag: 'agent' } })
    useScene.getState().updateNode(wallId, { name: 'Agent wall' })
    const recorded = useScene.temporal.getState().pastStates[1]!.nodes![itemId]!
    expect(recorded.metadata).toEqual({ tag: 'agent' })
    useScene.temporal.getState().undo(2)
    expect(node(itemId)?.metadata).toEqual({ isTransient: true })
    expect(useScene.temporal.getState().futureStates).toHaveLength(2)
    end()
  })

  test.each([false, true])(
    'undoing a new host keeps the carried draft attached (created=%s)',
    (created) => {
      const host = WallNode.parse({ parentId: levelId, start: [0, 2], end: [4, 2] })
      useScene.getState().createNode(host, levelId)
      const carried = created ? ItemNode.parse({ parentId: levelId, asset: item.asset }) : item
      const end = beginSceneHistoryDraft(carried.id as AnyNodeId, created ? null : node(itemId)!)
      runSceneHistoryDraftWrite(() => {
        if (created) useScene.getState().createNode(carried, levelId)
        useScene.getState().updateNode(carried.id as AnyNodeId, { parentId: host.id })
      })

      useScene.temporal.getState().undo()

      expect(node(host.id as AnyNodeId)).toBeUndefined()
      expect(node(carried.id as AnyNodeId)?.parentId).toBe(levelId)
      expect(levelChildren()).toContain(carried.id)
      expect(useScene.temporal.getState().futureStates).toHaveLength(1)
      end()
    },
  )

  test("an adopted draft's own writes record nothing; a foreign write records it as it was", () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    runSceneHistoryDraftWrite(() => {
      useScene.getState().updateNode(itemId, { metadata: { isTransient: true } })
      useScene.getState().updateNode(itemId, { parentId: wall.id, position: [2, 1, 0] })
    })
    expect(past()).toBe(0)

    useScene.getState().updateNode(wallId, { start: [0, 1] })
    expect(past()).toBe(1)
    const recorded = useScene.temporal.getState().pastStates[0]!.nodes!
    expect(recorded[itemId]).toEqual(item)

    const carried = node(itemId)
    useScene.temporal.getState().undo()
    expect(wallStart()).toEqual([0, 0])
    expect(node(itemId)).toEqual(carried)
    expect((node(wallId) as WallNode).children).toContain(itemId)
    end()
  })

  test('a created draft never reaches history and survives an undo', () => {
    useScene.getState().updateNode(wallId, { start: [0, 1] })
    const draft = ItemNode.parse({
      parentId: level.id,
      asset: item.asset,
      metadata: { isTransient: true },
    })
    const end = beginSceneHistoryDraft(draft.id as AnyNodeId, null)
    useScene.getState().createNode(draft, levelId)
    expect(past()).toBe(1)

    useScene.temporal.getState().undo()
    expect(wallStart()).toEqual([0, 0])
    expect(node(draft.id as AnyNodeId)).toBeDefined()
    expect(levelChildren()).toContain(draft.id)
    end()
  })

  test("the gesture's commitStep records the drop even while the draft is registered", () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    const drop = beginSceneHistoryPauseSession(useScene, { gesture: item.id })
    drop.commitStep(() => useScene.getState().updateNode(itemId, { position: [3, 0, 1] }))
    drop.end()
    expect(past()).toBe(1)
    end()
    useScene.temporal.getState().undo()
    expect((node(itemId) as ItemNode).position).toEqual([1, 0, 1])
  })

  test('clearing history drops an abandoned keyed session, so no co-owner can re-take it', () => {
    const abandoned = beginSceneHistoryPauseSession(useScene, { gesture: 'item_a' })
    const coOwner = beginSceneHistoryPauseSession(useScene, { gesture: 'item_a' })
    clearSceneHistory()
    expect(getSceneHistoryPauseDepth()).toBe(0)
    expect(useScene.temporal.getState().isTracking).toBe(true)

    coOwner.commitStep(() => useScene.getState().updateNode(itemId, { position: [2, 0, 1] }))
    coOwner.end()
    expect(getSceneHistoryPauseDepth()).toBe(0)
    expect(useScene.temporal.getState().isTracking).toBe(true)
    expect(past()).toBe(1)
    abandoned.end()
    expect(getSceneHistoryPauseDepth()).toBe(0)
  })
  test("a foreign edit to a carried item's other fields is recorded, not masked", () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    runSceneHistoryDraftWrite(() => useScene.getState().updateNode(itemId, { position: [3, 0, 3] }))
    const commits: SceneCommit[] = []
    const stop = subscribeSceneCommits((commit) => commits.push(commit))
    useScene.getState().updateNode(itemId, { name: 'Renamed by a collaborator' })
    stop()
    expect(past()).toBe(1)
    const current = commits.at(-1)!.current.nodes[itemId] as ItemNode
    expect(current.name).toBe('Renamed by a collaborator')
    // The carry's own field is still recorded as it was before the pickup.
    expect(current.position).toEqual([1, 0, 1])
    end()
  })

  test('a carried item whose original host is deleted mid-carry is never recorded under it', () => {
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [levelId]: { ...level, children: [wall.id] },
        [wallId]: { ...structuredClone(wall), children: [item.id] },
        [itemId]: { ...structuredClone(item), parentId: wall.id },
      },
    } as never)
    clearSceneHistory()
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    // The carry detaches the item to the level, then a collaborator deletes the wall.
    runSceneHistoryDraftWrite(() => useScene.getState().updateNode(itemId, { parentId: levelId }))
    const commits: SceneCommit[] = []
    const stop = subscribeSceneCommits((commit) => commits.push(commit))
    useScene.getState().deleteNode(wallId)
    stop()
    const current = commits.at(-1)!.current.nodes
    expect(current[wallId]).toBeUndefined()
    expect(current[itemId]?.parentId).toBe(levelId)
    expect((current[levelId] as LevelNode).children).toContain(itemId)
    end()
  })

  test('a host snapshot cannot replace the scene while a draft is carried', () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    const snapshot = {
      nodes: useScene.getState().nodes,
      rootNodeIds: useScene.getState().rootNodeIds,
      collections: {},
      materials: {},
      installedPlugins: [],
    }
    expect(() => applySceneSnapshot(snapshot as never, { origin: 'host' })).toThrow()
    end()
    expect(() => applySceneSnapshot(snapshot as never, { origin: 'host' })).not.toThrow()
  })

  test('undoing a foreign rename mid-carry reverts only the rename and keeps redo', () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    runSceneHistoryDraftWrite(() => useScene.getState().updateNode(itemId, { position: [3, 0, 3] }))
    useScene.getState().updateNode(itemId, { name: 'Renamed by a collaborator' })
    expect(past()).toBe(1)

    useScene.temporal.getState().undo()
    expect((node(itemId) as ItemNode).name).toBe(item.name)
    expect((node(itemId) as ItemNode).position).toEqual([3, 0, 3])
    expect(useScene.temporal.getState().futureStates).toHaveLength(1)

    useScene.temporal.getState().redo()
    expect((node(itemId) as ItemNode).name).toBe('Renamed by a collaborator')
    expect((node(itemId) as ItemNode).position).toEqual([3, 0, 3])
    end()
  })

  test('a foreign write to a field the carry wrote is its own step, not masked', () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    runSceneHistoryDraftWrite(() => useScene.getState().updateNode(itemId, { position: [3, 0, 3] }))
    const commits: SceneCommit[] = []
    const stop = subscribeSceneCommits((commit) => commits.push(commit))
    useScene.getState().updateNode(itemId, { position: [5, 0, 5] })
    stop()
    expect(past()).toBe(1)
    expect((commits.at(-1)!.current.nodes[itemId] as ItemNode).position).toEqual([5, 0, 5])
    // The carry writing the field again owns it again, from the foreign value.
    runSceneHistoryDraftWrite(() => useScene.getState().updateNode(itemId, { position: [2, 0, 2] }))
    useScene.getState().updateNode(wallId, { start: [0, 1] })
    expect(
      (useScene.temporal.getState().pastStates[1]!.nodes![itemId] as ItemNode).position,
    ).toEqual([5, 0, 5])
    end()
  })

  test('revert updates cover only the fields the carry still holds', () => {
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    runSceneHistoryDraftWrite(() =>
      useScene.getState().updateNode(itemId, { position: [3, 0, 3], rotation: [0, 1, 0] }),
    )
    useScene.getState().updateNode(itemId, { name: 'Renamed', rotation: [0, 2, 0] })
    expect(sceneHistoryDraftRevertUpdates([itemId])).toEqual([
      { id: itemId, data: { position: [1, 0, 1] } },
    ])
    end()
  })

  test('a same-host surface move cancelled mid-carry never comes back on undo', () => {
    const shelfId = 'procedural-item_history_drafts' as AnyNodeId
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [levelId]: { ...level, children: [wall.id, shelfId] },
        [shelfId]: {
          id: shelfId,
          type: 'procedural-item',
          parentId: levelId,
          metadata: {},
          children: [itemId],
          attachments: { [itemId]: 'top' },
        } as unknown as ItemNode,
        [itemId]: { ...structuredClone(item), parentId: shelfId },
      },
    } as never)
    clearSceneHistory()
    const attachment = () =>
      (node(shelfId) as unknown as { attachments: Record<string, string> }).attachments[itemId]
    const end = beginSceneHistoryDraft(itemId, node(itemId)!)
    runSceneHistoryDraftWrite(() => {
      useScene.getState().updateNodes([
        { id: itemId, data: { position: [0, 0.5, 0] } },
        { id: shelfId, data: { attachments: { [itemId]: 'middle' } } as never },
      ])
    })
    useScene.getState().updateNode(wallId, { start: [0, 1] })
    // Cancel: the carry puts back what it holds, then ends.
    runSceneHistoryDraftWrite(() => {
      const updates = sceneHistoryDraftRevertUpdates([itemId])
      useScene.getState().updateNodes(updates as never)
    })
    end()
    expect(attachment()).toBe('top')
    useScene.temporal.getState().undo()
    expect(wallStart()).toEqual([0, 0])
    expect(attachment()).toBe('top')
    expect((node(itemId) as ItemNode).position).toEqual([1, 0, 1])
  })

  test('two holders share one draft; it ends with the last one', () => {
    const endOverlay = beginSceneHistoryDraft(itemId, node(itemId)!)
    const endMover = beginSceneHistoryDraft(itemId, node(itemId)!)
    runSceneHistoryDraftWrite(() => useScene.getState().updateNode(itemId, { position: [3, 0, 3] }))
    endOverlay()
    endOverlay()
    useScene.getState().updateNode(wallId, { start: [0, 1] })
    expect(
      (useScene.temporal.getState().pastStates[0]!.nodes![itemId] as ItemNode).position,
    ).toEqual([1, 0, 1])
    endMover()
    useScene.getState().updateNode(wallId, { start: [0, 2] })
    expect(
      (useScene.temporal.getState().pastStates[1]!.nodes![itemId] as ItemNode).position,
    ).toEqual([3, 0, 3])
  })
})

test('undoing a host creation detaches a carried element draft consistently', () => {
  const host = ElementNode.parse({
    parentId: levelId,
    containedIn: levelId,
    bimClass: 'plate',
    contracts: {
      hostsOpening: [
        {
          surfaceId: 'front',
          frame: { origin: [0, 0, 0], uAxis: [1, 0, 0], normal: [0, 0, 1] },
          polygon: [
            [0, 0],
            [4, 0],
            [4, 4],
          ],
          thickness: 0.2,
          cutMode: 'analytic-2d',
        },
      ],
    },
  })
  useScene.getState().createNode(host)
  const draft = ElementNode.parse({
    parentId: host.id,
    containedIn: levelId,
    bimClass: 'window',
    hostedBy: { hostId: host.id, surfaceId: 'front', cutMode: 'none' },
  })
  const end = beginSceneHistoryDraft(draft.id, null)
  try {
    runSceneHistoryDraftWrite(() => useScene.getState().createNode(draft))
    useScene.temporal.getState().undo()
    expect(node(host.id)).toBeUndefined()
    expect(node(draft.id)).toMatchObject({ parentId: levelId, containedIn: levelId })
    expect((node(draft.id) as ElementNode).hostedBy).toBeUndefined()
    expect(ElementNode.safeParse(node(draft.id)).success).toBe(true)
    useScene.temporal.getState().redo()
    expect(ElementNode.safeParse(node(draft.id)).success).toBe(true)
  } finally {
    end()
  }
})

const elementHost = (parentId: string) =>
  ElementNode.parse({
    parentId,
    containedIn: parentId,
    bimClass: 'plate',
    contracts: {
      hostsOpening: [
        {
          surfaceId: 'front',
          frame: { origin: [0, 0, 0], uAxis: [1, 0, 0], normal: [0, 0, 1] },
          polygon: [
            [0, 0],
            [4, 0],
            [4, 4],
          ],
          thickness: 0.2,
          cutMode: 'analytic-2d',
        },
      ],
    },
  })
const hostedDraft = (host: ElementNode) =>
  ElementNode.parse({
    ...elementHost(host.containedIn!),
    parentId: host.id,
    hostedBy: { hostId: host.id, surfaceId: 'front', cutMode: 'none' },
  })

test('undo restores containment throughout a created draft subtree', () => {
  const building = BuildingNode.parse({})
  useScene.getState().createNode(building)
  clearSceneHistory()
  const createdLevel = LevelNode.parse({ parentId: building.id })
  const host = elementHost(createdLevel.id)
  useScene.getState().createNodes([{ node: createdLevel }, { node: host }])
  const draft = hostedDraft(host)
  const child = hostedDraft(draft)
  const end = beginSceneHistoryDraft(draft.id, null)
  try {
    runSceneHistoryDraftWrite(() =>
      useScene.getState().createNodes([{ node: draft }, { node: child }]),
    )
    useScene.temporal.getState().undo()
    expect(node(createdLevel.id)).toBeUndefined()
    expect(node(draft.id)).toMatchObject({ parentId: building.id, containedIn: building.id })
    expect(node(child.id)).toMatchObject({
      parentId: draft.id,
      containedIn: building.id,
      hostedBy: { hostId: draft.id },
    })
    for (const id of [draft.id, child.id])
      expect(ElementNode.safeParse(node(id)).success).toBe(true)
    useScene.temporal.getState().redo()
    for (const id of [draft.id, child.id])
      expect(ElementNode.safeParse(node(id)).success).toBe(true)
  } finally {
    end()
  }
})

test('undo removes a created draft support even when its parent survives', () => {
  const support = WallNode.parse({ ...wall, id: 'wall_draft_support' })
  useScene.getState().createNode(support)
  const draft = ElementNode.parse({ ...elementHost(levelId), supportedBy: { nodeId: support.id } })
  const end = beginSceneHistoryDraft(draft.id, null)
  try {
    runSceneHistoryDraftWrite(() => useScene.getState().createNode(draft))
    useScene.temporal.getState().undo()
    expect(node(draft.id)).toMatchObject({ parentId: levelId, containedIn: levelId })
    expect((node(draft.id) as ElementNode).supportedBy).toBeUndefined()
    expect(ElementNode.safeParse(node(draft.id)).success).toBe(true)
    useScene.temporal.getState().redo()
    expect(ElementNode.safeParse(node(draft.id)).success).toBe(true)
  } finally {
    end()
  }
})

test.each(['save', 'revert'] as const)(
  'an adopted draft retains its current binding on %s after its original host is deleted',
  (operation) => {
    const hostA = elementHost(levelId)
    const hostB = elementHost(levelId)
    const draft = hostedDraft(hostA)
    useScene.getState().createNodes([hostA, hostB, draft].map((node) => ({ node })))
    const end = beginSceneHistoryDraft(draft.id, node(draft.id)!)
    try {
      runSceneHistoryDraftWrite(() =>
        useScene.getState().updateNode(draft.id, {
          parentId: hostB.id,
          hostedBy: { ...draft.hostedBy!, hostId: hostB.id },
        }),
      )
      useScene.getState().deleteNode(hostA.id)
      if (operation === 'revert')
        runSceneHistoryDraftWrite(() =>
          useScene.getState().updateNodes(sceneHistoryDraftRevertUpdates([draft.id]) as never),
        )
      const restored = operation === 'save' ? getSceneDocument().nodes[draft.id] : node(draft.id)
      expect(restored).toMatchObject({
        parentId: hostB.id,
        containedIn: levelId,
        hostedBy: { hostId: hostB.id },
      })
      expect(ElementNode.safeParse(restored).success).toBe(true)
    } finally {
      end()
    }
  },
)
