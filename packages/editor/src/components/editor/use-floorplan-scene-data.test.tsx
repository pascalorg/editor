import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, useScene, WallNode } from '@pascal-app/core'
import { act } from '@react-three/fiber'
import useEditor from '../../store/use-editor'
import { sceneLayout } from '../../store/view-layout'
import { withSelectionHarness } from '../../test-utils/selection-harness'
import { useFloorplanSceneData } from './use-floorplan-scene-data'

test('a hidden floor plan does no work on edits and shows the current scene when shown again', async () => {
  await withSelectionHarness(async ({ render }) => {
    const building = BuildingNode.parse({ id: 'building_a', children: ['level_a'] })
    const wallA = WallNode.parse({ id: 'wall_a', parentId: 'level_a', start: [0, 0], end: [2, 0] })
    const level = LevelNode.parse({ id: 'level_a', parentId: building.id, children: [wallA.id] })
    useScene.setState({
      nodes: { [building.id]: building, [level.id]: level, [wallA.id]: wallA },
      rootNodeIds: [building.id],
    })
    useEditor.setState({ viewLayouts: { edit: sceneLayout('2d') } })

    let renders = 0
    let walls: WallNode[] = []
    function Probe() {
      renders++
      walls = useFloorplanSceneData({ buildingId: building.id, levelId: level.id }).walls
      return null
    }
    await render(<Probe />)
    expect(walls.map((wall) => wall.id)).toEqual(['wall_a'])

    await act(async () => useEditor.setState({ viewLayouts: { edit: sceneLayout('3d') } }))
    const rendersWhenHidden = renders

    // Edits in a 3D-only layout: add walls one by one and move the first.
    for (let index = 0; index < 20; index++) {
      await act(async () => {
        const nodes = useScene.getState().nodes as Record<string, AnyNode>
        const wall = WallNode.parse({
          id: `wall_${index}`,
          parentId: level.id,
          start: [index, 2],
          end: [index + 1, 2],
        })
        const currentLevel = nodes[level.id] as LevelNode
        useScene.setState({
          nodes: {
            ...nodes,
            [wall.id]: wall,
            [level.id]: { ...currentLevel, children: [...currentLevel.children, wall.id] },
            [wallA.id]: { ...(nodes[wallA.id] as WallNode), end: [3 + index, 0] },
          },
        })
      })
    }
    // Not one re-render: the plan's selectors are unsubscribed, so its walls stay as they were.
    expect(renders).toBe(rendersWhenHidden)
    expect(walls).toHaveLength(1)

    await act(async () => useEditor.setState({ viewLayouts: { edit: sceneLayout('split') } }))
    expect(walls).toHaveLength(21)
    expect(walls[0]?.end).toEqual([22, 0])

    // Shown, it follows edits again.
    await act(async () => {
      const nodes = useScene.getState().nodes as Record<string, AnyNode>
      useScene.setState({
        nodes: { ...nodes, [wallA.id]: { ...(nodes[wallA.id] as WallNode), end: [9, 0] } },
      })
    })
    expect(walls[0]?.end).toEqual([9, 0])
  })
})
