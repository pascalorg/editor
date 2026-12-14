import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, useScene, WallNode } from '@pascal-app/core'
import { act } from '@react-three/fiber'
import useEditor from '../../store/use-editor'
import { sceneLayout } from '../../store/view-layout'
import { withSelectionHarness } from '../../test-utils/selection-harness'
import { useFloorplanSceneData } from './use-floorplan-scene-data'

const layout = (view: '2d' | '3d' | 'split') =>
  act(async () => useEditor.setState({ viewLayouts: { edit: sceneLayout(view) } }))
/** Stretches wall_a to `end` and, given an index, adds another wall on the level. */
const edit = (end: number, index?: number) =>
  act(async () => {
    const nodes = useScene.getState().nodes as Record<string, AnyNode>
    const level = nodes.level_a as LevelNode
    const next: Record<string, AnyNode> = {
      ...nodes,
      wall_a: { ...(nodes.wall_a as WallNode), end: [end, 0] },
    }
    if (index !== undefined) {
      const id = `wall_${index}` as WallNode['id']
      next[id] = WallNode.parse({ id, parentId: level.id, start: [index, 2], end: [index + 1, 2] })
      next[level.id] = { ...level, children: [...level.children, id] }
    }
    useScene.setState({ nodes: next as typeof nodes })
  })

test('a hidden floor plan does no work on edits and shows the current scene when shown again', async () => {
  await withSelectionHarness(async ({ render }) => {
    const building = BuildingNode.parse({ id: 'building_a', children: ['level_a'] })
    const wallA = WallNode.parse({ id: 'wall_a', parentId: 'level_a', start: [0, 0], end: [2, 0] })
    const level = LevelNode.parse({ id: 'level_a', parentId: building.id, children: [wallA.id] })
    const nodes = { [building.id]: building, [level.id]: level, [wallA.id]: wallA }
    useScene.setState({ nodes, rootNodeIds: [building.id] })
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
    await layout('3d')
    const rendersWhenHidden = renders
    for (let index = 0; index < 20; index++) await edit(3 + index, index)
    expect([renders, walls.length]).toEqual([rendersWhenHidden, 1])
    await layout('split')
    expect([walls.length, walls[0]?.end]).toEqual([21, [22, 0]])
    await edit(9)
    expect(walls[0]?.end).toEqual([9, 0])
  })
})
