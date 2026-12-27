import { expect, test } from 'bun:test'
import {
  clearSceneHistory,
  nodeRegistry,
  planRock,
  RockNode,
  registerNode,
  SiteNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import usePlacementPreview from '../../../store/use-placement-preview'
import type { ShownPlan } from './descriptor-drag'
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
