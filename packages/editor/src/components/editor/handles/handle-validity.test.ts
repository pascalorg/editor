import { expect, test } from 'bun:test'
import {
  clearSceneHistory,
  nodeRegistry,
  planRock,
  RockNode,
  registerNode,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import usePlacementPreview from '../../../store/use-placement-preview'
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
    placement: {
      family: 'place-on-surface',
      options: { surfaces: ['floor'], pose: 'vertical', parent: 'site' },
      validate: (node: typeof rock) => (planRock(node).problem ? 'Invalid outline' : null),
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
