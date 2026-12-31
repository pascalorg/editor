import { expect, test } from 'bun:test'
import {
  type AnyNode,
  ColumnNode,
  clearSceneHistory,
  createSceneApi,
  type ExtentHandle,
  nodeRegistry,
  planRock,
  RockNode,
  registerNode,
  type SceneApi,
  SiteNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import useFloorplanMode from '../../../store/use-floorplan-mode'
import usePlacementPreview from '../../../store/use-placement-preview'
import { createExtentDrag, type ShownPlan } from './descriptor-drag'
import { runHandleGesture } from './handle-gesture'

test('an invalid point-list drag publishes its outline and reason without committing or writing previews', () => {
  const restore = nodeRegistry._snapshot()
  const previous = useScene.getState()
  const site = SiteNode.parse({ id: 'site_handle' })
  const rock = RockNode.parse({
    id: 'rock_handle',
    parentId: site.id,
    polygon: [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
    ],
  })
  nodeRegistry._reset()
  registerNode({
    kind: 'rock',
    schemaVersion: 1,
    schema: RockNode,
    defaults: () => ({}),
    capabilities: {},
    floorplanScope: 'site',
    placement: {
      goesOn: [{ facing: 'up', takes: 'load' }],
      pose: 'vertical',
      plan: (node: typeof rock) => ({
        node,
        ...(planRock(node).problem && { refused: { reason: 'Invalid outline' } }),
      }),
    },
  } as never)
  useScene.getState().setScene({ [site.id]: site, [rock.id]: rock }, [site.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  try {
    const original = useScene.document.get(rock.id)
    const polygon: [number, number][] = [
      [0, 0],
      [2, 2],
      [0, 2],
      [2, 0],
    ]
    const gesture = runHandleGesture(
      { overrideId: rock.id, move: () => ({ polygon }) },
      { nodeId: rock.id, onEnd() {} },
    )
    gesture.preview(null)
    expect(writes).toBe(0)
    expect(usePlacementPreview.getState()).toMatchObject({
      valid: false,
      reason: 'Invalid outline',
      node: { polygon },
    })
    gesture.commit()
    expect(useScene.document.get(rock.id)).toEqual(original)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(usePlacementPreview.getState()).toMatchObject({ node: null, valid: true, reason: null })
  } finally {
    stop()
    restore()
    useScene.setState(previous)
    usePlacementPreview.getState().clear()
  }
})

for (const [name, plan] of [
  ['comes out otherwise', () => ({ key: 'other', refused: false })],
  ['is refused', () => ({ key: 'other', refused: true })],
  [
    'cannot be planned',
    () => {
      throw new Error('gone')
    },
  ],
] as const)
  test(`a release always ends the drag: over a scene written meanwhile it ${name}`, () => {
    const previous = useScene.getState()
    const site = SiteNode.parse({ id: 'site_handle' })
    const rock = RockNode.parse({
      id: 'rock_handle',
      parentId: site.id,
      polygon: [
        [0, 0],
        [2, 0],
        [2, 2],
      ],
    })
    useScene.getState().setScene({ [site.id]: site, [rock.id]: rock }, [site.id])
    clearSceneHistory()
    let late = false
    let planned: ShownPlan | null = null
    let ended = 0
    let written = 0
    try {
      const gesture = runHandleGesture(
        {
          overrideId: rock.id,
          move: () => {
            planned = late ? plan() : { key: 'shown', refused: false }
            return { name: 'Dragged' }
          },
          related: () => [[site.id, { name: 'Linked' }]],
          plan: () => planned,
          commit: () => void written++,
        },
        { nodeId: rock.id, onEnd: () => void ended++ },
      )
      gesture.preview(null)
      expect(useLiveNodeOverrides.getState().overrides.size).toBe(2)
      useScene.getState().updateNode(site.id, { name: 'Theirs' })
      late = true
      gesture.commit()
      expect(gesture.active).toBe(false)
      expect(ended).toBe(1)
      expect(written).toBe(0)
      expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
    } finally {
      useScene.setState(previous)
    }
  })

for (const own of [false, true])
  test.each(['another key', 'the same key'])(
    `a handle${own ? ' with its own commit' : ''}: %s of one record set by someone else meanwhile`,
    (which) => {
      const box = (width: number, depth: number) =>
        ({ metadata: { box: { width, depth } } }) as Partial<AnyNode>
      const previous = useScene.getState()
      const column = ColumnNode.parse({ id: 'column_box', ...box(1, 1) })
      useScene.getState().setScene({ [column.id]: column }, [column.id])
      clearSceneHistory()
      const modifiers = { altKey: false, shiftKey: false, ctrlKey: false, metaKey: false }
      const sceneApi = createSceneApi(useScene)
      const descriptor = {
        kind: 'linear-resize',
        axis: 'x',
        anchor: 'min',
        currentValue: () => 1,
        apply: (_: AnyNode, width: number) => box(width, 1),
        placement: { position: () => [0, 0, 0] },
        ...(own && {
          commit: (node: AnyNode, patch: Partial<AnyNode>, scene: SceneApi) =>
            scene.update(node.id, patch),
        }),
      } as unknown as ExtentHandle<AnyNode>
      const drag = createExtentDrag({
        descriptor,
        initialNode: column,
        nodeId: column.id,
        sceneApi,
        modifiers,
      })
      const gesture = runHandleGesture(
        {
          overrideId: drag.overrideId,
          move: () => drag.patch(2, modifiers),
          commit: drag.commit,
        },
        { nodeId: column.id, onEnd: () => {} },
      )
      gesture.preview(null)
      useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
        tx.updateNode(column.id, which === 'another key' ? box(1, 4) : box(3, 1)),
      )
      gesture.commit()
      expect(useScene.document.get(column.id)).toMatchObject(
        which === 'another key' ? box(2, 4) : box(3, 1),
      )
      expect(useScene.temporal.getState().pastStates).toHaveLength(which === 'another key' ? 1 : 0)
      useScene.setState(previous)
      useFloorplanMode.getState().dismissNotice()
    },
  )
