import {
  type AnyNode,
  type AnyNodeId,
  initializeWallLayout,
  LevelNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { act } from '@react-three/test-renderer'
import { storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { level } from './editor-scene'

export const JOINS = /^(Office will join Nursery|Nursery will join Office)\.$/
export const MID = 'wall_mid' as AnyNodeId
export const UPPER = 'level_upper'

/** The rooms upstairs. */
export const rooms = () =>
  Object.values(useScene.getState().nodes).filter(
    (node) => node.type === 'zone' && node.parentId === UPPER,
  )

/**
 * Walls 4 x 4, 5.5 m high through two storeys, and upstairs a partition from wall to wall between
 * the Office and the Nursery, which can start downstairs as they do. Returns what stops its rooms from being worked out.
 */
export async function twoStoreyHouse(mode: '2d' | '3d' = '2d', through = false) {
  const above = LevelNode.parse({ id: UPPER, parentId: level.parentId, level: 1, height: 3 })
  const wall = (id: string, start: [number, number], end: [number, number]) =>
    WallNode.parse({
      id: `wall_${id}`,
      parentId: level.id,
      start,
      end,
      top: { target: level.id, feature: 'elevation', offset: 5.5 },
    })
  storey([], mode)
  const stop = detectRooms()
  const lower = [
    wall('s', [0, 0], [4, 0]),
    wall('e', [4, 0], [4, 4]),
    wall('n', [4, 4], [0, 4]),
    wall('w', [0, 4], [0, 0]),
    ...(through ? [wall('mid', [0, 2], [4, 2])] : []),
  ]
  initializeWallLayout(lower)
  const upper = through
    ? []
    : [WallNode.parse({ id: MID, parentId: above.id, start: [0, 2], end: [4, 2] })]
  useScene.getState().applyNodeChanges({
    create: [
      { node: above, parentId: level.parentId as AnyNodeId },
      ...lower.map((node) => ({ node, parentId: level.id as AnyNodeId })),
      ...upper.map((node) => ({ node, parentId: above.id as AnyNodeId })),
    ],
    update: [{ id: level.id as AnyNodeId, data: { height: 2.5 } as Partial<AnyNode> }],
  })
  const [office, nursery] = rooms()
  await act(async () => {
    useScene.getState().updateNode(office!.id, { name: 'Office' })
    useScene.getState().updateNode(nursery!.id, { name: 'Nursery' })
  })
  useScene.temporal.getState().clear()
  useEditor.getState().setSnappingMode('wall', 'grid')
  return stop
}
