import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  LevelNode,
  nodeRegistry,
  PipeSegmentNode,
  registerNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import { useViewer } from '@pascal-app/viewer'
import { duplicateNodeAndPickUp } from '../../../editor/src/components/editor/duplicate-node'
import { duplicateNodesToLevel } from '../../../editor/src/lib/scene-clipboard'
import useInteractionScope, { getMovingNode } from '../../../editor/src/store/use-interaction-scope'
import { pipeSegmentDefinition } from '../pipe-segment/definition'

const level = LevelNode.parse({ id: 'level_dup', level: 0 })
const wall = WallNode.parse({ id: 'wall_dup', parentId: level.id, start: [0, 0], end: [6, 0] })
const window = WindowNode.parse({
  id: 'window_dup',
  parentId: wall.id,
  wallId: wall.id,
  containedIn: level.id,
  position: [2, 1, 0],
})
const pipe = PipeSegmentNode.parse({
  id: 'pipe-segment_dup',
  parentId: level.id,
  path: [
    [0, 0.5, 1],
    [3, 0.5, 1],
  ],
})

let restore: () => void

beforeEach(() => {
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const scope = useInteractionScope.getState()
  const restoreRegistry = nodeRegistry._snapshot()
  restore = () => {
    useScene.setState(scene, true)
    useViewer.setState(viewer, true)
    useInteractionScope.setState(scope, true)
    restoreRegistry()
  }
  registerNode(pipeSegmentDefinition as never)
  useScene.getState().setScene(
    {
      [level.id]: { ...level, children: [wall.id, pipe.id] },
      [wall.id]: { ...wall, children: [window.id] },
      [window.id]: window,
      [pipe.id]: pipe,
    } as never,
    [level.id],
    familyVersionFields(),
  )
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: [] })
})

afterEach(() => restore())

test('every Duplicate puts the copy in the collections its source is in', () => {
  const collectionId = useScene.getState().createCollection('Facade', [window.id, pipe.id])
  const members = () => useScene.getState().collections[collectionId]!.nodeIds

  // A copy drafted in the scene (a window) is a member from its draft on.
  duplicateNodeAndPickUp(window)
  const windowCopy = getMovingNode()!
  expect(useScene.getState().nodes[windowCopy.id as AnyNodeId]).toBeDefined()
  expect(members()).toContain(windowCopy.id)
  useInteractionScope.getState().end()

  // So is a copy of a run.
  duplicateNodeAndPickUp(pipe)
  expect(members()).toContain(getMovingNode()!.id)
  useInteractionScope.getState().end()

  // Duplicating a selection does the same for every kind, hosted children included.
  const [wallCopyId, pipeCopyId] = duplicateNodesToLevel([wall.id, pipe.id], level.id)!.pastedIds
  const wallCopy = useScene.getState().nodes[wallCopyId!] as WallNode
  expect(members()).not.toContain(wallCopyId)
  expect(members()).toContain(wallCopy.children[0])
  expect(members()).toContain(pipeCopyId)
})

test('duplicating a stair keeps its deck-fitted flight and its arrival', () => {
  const deck = SlabNode.parse({
    id: 'slab_landing',
    parentId: level.id,
    elevation: 1.2,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
  })
  const stair = StairNode.parse({
    id: 'stair_deck',
    parentId: level.id,
    fromLevelId: level.id,
    deckSlabId: deck.id,
    stepCount: 7,
    slabOpeningMode: 'none',
    children: ['sseg_deck'],
  })
  const flight = StairSegmentNode.parse({
    id: 'sseg_deck',
    parentId: stair.id,
    height: 1.2,
    stepCount: 7,
    length: 1.8,
  })
  useScene.getState().applyNodeChanges({
    create: [deck, stair, flight].map((node) => ({ node, parentId: node.parentId! })),
  })
  useScene.temporal.getState().clear()
  const [copyId] = duplicateNodesToLevel([stair.id], level.id)!.pastedIds
  const nodes = useScene.getState().nodes
  const copy = nodes[copyId!] as StairNode
  expect(copy).toMatchObject({ deckSlabId: deck.id, stepCount: 7, slabOpeningMode: 'none' })
  expect(copy.children).toHaveLength(1)
  expect(copy.children[0]).not.toBe(flight.id)
  expect(nodes[copy.children[0]!]).toMatchObject({
    parentId: copy.id,
    height: 1.2,
    stepCount: 7,
    length: 1.8,
  })
  useScene.temporal.getState().undo()
  expect(useScene.getState().nodes[copy.id]).toBeUndefined()
  expect(useScene.getState().nodes[flight.id]).toMatchObject({ parentId: stair.id, height: 1.2 })
})
