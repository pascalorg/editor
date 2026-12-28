import { expect, test } from 'bun:test'
import {
  type AnyNodeId,
  applySceneOperationPatch,
  ItemNode,
  nodeRegistry,
  shownNode,
  useScene,
} from '@pascal-app/core'
import { createPlacementFamilyGesture, getMovingNode, useFloorplanMode } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { carried, chair, type Held, level, type Step, upstairs } from './carried'
import * as stage from './editor-scene'

stage.installEditorScene()

type At = [number, number, number]
const table = ItemNode.parse({
  ...chair,
  id: 'item_table',
  position: [3, 0, 0],
  asset: { ...chair.asset, id: 'table', dimensions: [2, 0.8, 1], surface: { height: 0.8 } },
})
const other = { ...chair, id: 'item_other', position: [-3, 0, 0] } as Held
const over = { over: table, at: [3, 0.8, 0] as At, normal: [0, 1, 0] as At }
const shown = (id: string = chair.id) => shownNode(id) as Held & { children: string[] }
const scene = () => useScene.getState()

const theyDelete = (id: string) => {
  const node = scene().nodes[id as AnyNodeId]!
  const { children } = scene().nodes[level.id as AnyNodeId] as unknown as { children: string[] }
  const nodeDeletes = [{ node, position: children.indexOf(id) }]
  const none = { nodeCreates: [], nodeUpdates: [], materialChanges: [] }
  return applySceneOperationPatch({ ...none, nodeDeletes })
}

/** The chair held still over the table while something else happens to the scene. */
async function meanwhile(edit: () => void, look: () => void) {
  const steps: Step[] = [{ at: [1, 0, 0] }, over, () => expect(shown().parentId).toBe(table.id)]
  const peer = () => useScene.transaction(edit, { origin: 'host', history: 'ignore' })
  return carried(chair, '3d', [...steps, peer, look], { others: [table, other] })
}

test('in hand it hangs where it would be put down, in both hosts at once', async () => {
  await meanwhile(
    () => {},
    () => {
      expect(shown(table.id).children).toEqual([chair.id])
      expect(shown(level.id).children).not.toContain(chair.id)
      expect(scene().nodes[chair.id as AnyNodeId]).toEqual(chair)
    },
  )
})

test('what someone else does beside it leaves it where it is held', async () => {
  const edits: [string, () => void][] = [
    ['renamed', () => scene().updateNode(chair.id as AnyNodeId, { name: 'Theirs' })],
    ['one more', () => scene().createNode({ ...chair, id: 'item_new' } as never, level.id)],
    ['one less', () => scene().deleteNode(other.id as AnyNodeId)],
  ]
  for (const [what, edit] of edits) {
    let held: unknown
    const told = () => [...useScene.document.transient.entries()].map(([, preview]) => preview)
    const theirs = () => {
      held = told()[0]
      edit()
    }
    const nodes = await meanwhile(theirs, () => {
      // It is the same proposal, not one made again.
      expect(told()[0], what).toBe(held)
      expect(shown().parentId, what).toBe(table.id)
      expect(shown().name, what).toBe(scene().nodes[chair.id as AnyNodeId]!.name)
      expect(!!getMovingNode(), what).toBe(true)
    })
    expect(nodes[chair.id as AnyNodeId]!.parentId, what).toBe(table.id)
  }
})

test('moved by someone else it is held from there, before the pointer moves again', async () => {
  await meanwhile(
    () => scene().updateNode(chair.id as AnyNodeId, { parentId: upstairs.id } as never),
    () => expect(shown().parentId).toBe(upstairs.id),
  )
})

test('deleted, or its new host, or taken where nobody sees it, it leaves the hand at once', async () => {
  const mode = useViewer.getState().levelMode
  try {
    const ends: [string, () => void, object | undefined][] = [
      ['itself', () => scene().deleteNode(chair.id as AnyNodeId), undefined],
      // As a save of theirs brings it, past what keeps a held thing from such a save.
      ['its host', () => expect(theyDelete(table.id)).toBe(true), chair],
      [
        'hidden storey',
        () => {
          useViewer.setState({ levelMode: 'solo' })
          scene().updateNode(chair.id as AnyNodeId, { parentId: upstairs.id } as never)
        },
        { ...chair, parentId: upstairs.id },
      ],
    ]
    for (const [what, edit, stands] of ends) {
      useFloorplanMode.setState({ notice: null })
      const nodes = await meanwhile(edit, () => {
        expect(getMovingNode(), what).toBeNull()
        expect(useFloorplanMode.getState().notice?.message, what).toMatch(
          /^Someone else changed this/,
        )
      })
      expect(nodes[chair.id as AnyNodeId], what).toEqual(stands as never)
    }
  } finally {
    useViewer.setState({ levelMode: mode })
  }
})

test('let go while another hand shows it elsewhere, it is not put where nobody saw it', async () => {
  const { transient } = useScene.document
  const theirs = { overrides: { [chair.id]: { parentId: upstairs.id, position: [2, 0, 2] } } }
  const seen: unknown[] = []
  await carried(chair, '3d', [
    { at: [1, 0, 0] },
    () => {
      const node = scene().nodes[chair.id as AnyNodeId]!
      const { placement: definition } = nodeRegistry.forNode(node)!
      const hand = createPlacementFamilyGesture({ node, definition: definition!, moving: true })
      const running = hand.start()
      running.preview({ point: [3, 0, 3], parentId: level.id, gridStep: 0 })
      transient.publish('another hand', theirs)
      running.commit()
      seen.push(running.active, scene().nodes[chair.id as AnyNodeId]!.parentId, shown().parentId)
      transient.clear('another hand')
      running.commit()
      seen.push(running.active, (scene().nodes[chair.id as AnyNodeId] as Held).position)
    },
  ])
  // Shown where it is held again, a release puts it there.
  expect(seen).toEqual([true, level.id, upstairs.id, false, [3, 0, 3]])
})

test('let go while another hand shows it elsewhere, nothing is written, and it says so', async () => {
  const { transient } = useScene.document
  const theirs = {
    overrides: { [chair.id]: { parentId: level.id, position: [-2, 0, 1] } },
  }
  const floor: Step = { at: [1, 0, 1] }
  for (const [view, held] of [
    ['3d', over],
    ['3d', floor],
    ['2d', floor],
  ] as const) {
    useFloorplanMode.setState({ notice: null })
    const nodes = await carried(
      chair,
      view,
      [held, () => transient.publish('another hand', theirs), () => {}],
      { others: [table] },
    )
    expect(nodes[chair.id as AnyNodeId]).toEqual(chair)
    expect(useFloorplanMode.getState().notice?.message).toMatch(/^Someone else changed this/)
    expect(getMovingNode()).toBeNull()
    transient.clear('another hand')
  }
})
