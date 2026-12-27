import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ColumnNode,
  initializeWallLayout,
  LevelNode,
  SlabNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useEditor, useInteractionScope } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { duplicateNodeAndPickUp } from '../../../editor/src/components/editor/duplicate-node'
import {
  pasteSelectionAndPickUp,
  startGroupPickUp,
} from '../../../editor/src/components/editor/group-actions'
import { startZoneRoomTransform } from '../../../editor/src/components/editor/room-controls'
import { runHistoryShortcut } from '../../../editor/src/hooks/use-keyboard'
import { startFloorEdit, useFloorEditSession } from '../../../editor/src/lib/floor-edit-session'
import { startOpeningDraft } from '../../../editor/src/lib/floor-opening-draft'
import { liveGestureKinds } from '../../../editor/src/lib/gesture-lifecycle'
import { putAway, takeSelectTool } from '../../../editor/src/lib/in-hand'
import {
  curveReshapeScope,
  endpointReshapeScope,
  holeEditScope,
} from '../../../editor/src/lib/interaction/scope'
import { startRoomDivide } from '../../../editor/src/lib/room-divide-session'
import { selectRoom } from '../../../editor/src/lib/room-selection-commands'
import { copySelectedNodesToEditorClipboard } from '../../../editor/src/lib/scene-clipboard'
import { closeWallSplit, openWallSplit } from '../wall/split-session'
import { type DrawnView, openView, storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'

// Whatever is in hand or open for editing ends when anything else is turned to, and leaves nothing.

const upstairs = LevelNode.parse({ id: 'level_up', parentId: level.parentId, level: 1 })
const node = (id: string) => useScene.getState().nodes[id as AnyNodeId]!
const select = (...ids: string[]) =>
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: ids as AnyNodeId[] })
const reshape = (id: string, scope: Parameters<typeof begin>[0]) => {
  select(id)
  begin(scope)
}
const begin = (scope: ReturnType<typeof holeEditScope>) =>
  useInteractionScope.getState().begin(scope)
const zone = () => Object.values(useScene.getState().nodes).find(({ type }) => type === 'zone')!
const room = () => selectRoom({ levelId: level.id, zoneId: zone().id })

/** What can be in hand or open. */
const OPEN: Record<string, () => unknown> = {
  'a column in hand': () => {
    select('column_a')
    useEditor.getState().setMovingNode(node('column_a') as never)
  },
  'a copy in hand': () => duplicateNodeAndPickUp(node('column_a')),
  'a room carried': () => startZoneRoomTransform(zone(), 'move'),
  'a group carried': () => {
    select('column_a', 'column_b')
    startGroupPickUp()
  },
  'the floor of a room': () => {
    room()
    startFloorEdit(zone().id)
  },
  'an opening to cut': () => {
    room()
    startOpeningDraft(zone().id, 'floor')
  },
  'a room to divide': () => {
    room()
    startRoomDivide(zone().id, level.id)
  },
  'a hole to draw': () => reshape('slab_a', holeEditScope({ nodeId: 'slab_a', holeIndex: -1 })),
  // From its outline, which is there before its slab is selected.
  'a hole there is': () => {
    begin(holeEditScope({ nodeId: 'slab_a', holeIndex: 0 }))
    select('slab_a')
  },
  'the bend of a wall': () => reshape('wall_s', curveReshapeScope('wall_s')),
  'the end of a wall': () => reshape('wall_s', endpointReshapeScope('wall_s', 'end')),
  'a wall to split': () => {
    select('wall_s')
    openWallSplit(node('wall_s') as WallNode)
  },
}

/** Every way to turn to something else. */
const OUT: Record<string, () => unknown> = {
  'a tool': () => useEditor.getState().armToolMode({ mode: 'build', tool: 'fence' }),
  paint: () => useEditor.getState().setMode('material-paint'),
  'the select tool': () => takeSelectTool(),
  'the site': () => useEditor.getState().setPhase('site'),
  'the preview': () => useEditor.getState().setPreviewMode(true),
  'the studio': () => useEditor.getState().setWorkspaceMode('studio'),
  'first person': () => useEditor.getState().setFirstPersonMode(true),
  'a capture': () => useEditor.getState().setCaptureMode(true),
  'another storey': () =>
    useViewer.getState().setSelection({ levelId: upstairs.id, selectedIds: [] }),
  // As a click on nothing does it.
  'nothing selected': () => {
    useEditor.getState().clearRoom()
    useViewer.getState().setSelection({ selectedIds: [], zoneId: null })
  },
  'another thing selected': () => {
    useEditor.getState().clearRoom()
    select('column_c')
  },
}

/** What stands open while other things are done, and the node it is of. */
const STANDING: Record<string, () => string> = {
  'the floor of a room': () => zone().id,
  'a hole to draw': () => 'slab_a',
  'a hole there is': () => 'slab_a',
  'the bend of a wall': () => 'wall_s',
  'the end of a wall': () => 'wall_s',
}
/** What is taken in hand beside it. */
const TAKEN: Record<string, () => unknown> = {
  'a copy': OPEN['a copy in hand']!,
  'a node': OPEN['a column in hand']!,
  'a room': OPEN['a room carried']!,
  'a group': OPEN['a group carried']!,
  'what is pasted': () => pasteSelectionAndPickUp(),
}

/** What is in hand is not what is selected; a node goes along to another storey. */
const GOES_ON: Record<string, string[]> = {
  'a column in hand': ['another storey', 'nothing selected', 'another thing selected'],
  'a copy in hand': ['another storey', 'nothing selected', 'another thing selected'],
  'a room carried': ['nothing selected'],
  'a group carried': ['nothing selected', 'another thing selected'],
  'an opening to cut': ['nothing selected'],
}

const open = () => {
  const { scope } = useInteractionScope.getState()
  return [
    ...(['idle', 'painting'].includes(scope.kind) ? [] : [scope.kind]),
    ...liveGestureKinds(),
    ...(useFloorEditSession.getState().session ? ['floor-edit'] : []),
  ]
}

let view: DrawnView | null = null
let stop = () => {}
afterEach(async () => {
  await view?.close()
  view = null
  stop()
  stop = () => {}
})
installEditorScene()

const back = () => {
  const editor = useEditor.getState()
  editor.setCaptureMode(false)
  editor.setFirstPersonMode(false)
  editor.setPreviewMode(false)
  editor.setWorkspaceMode('edit')
  editor.setPhase('building')
  editor.armToolMode({ mode: 'select' })
  closeWallSplit()
}

const house = async (mode: '2d' | '3d') => {
  const wall = (name: string, start: [number, number], end: [number, number]) =>
    WallNode.parse({ id: `wall_${name}`, parentId: level.id, start, end })
  const walls = [
    wall('s', [0, 0], [4, 0]),
    wall('e', [4, 0], [4, 4]),
    wall('n', [4, 4], [0, 4]),
    wall('w', [0, 4], [0, 0]),
  ]
  initializeWallLayout(walls)
  const others = ['a', 'b', 'c'].map((name, i) =>
    ColumnNode.parse({ id: `column_${name}`, parentId: level.id, position: [8 + 2 * i, 0, 8] }),
  )
  const square = (from: number, to: number) => [
    [from, from],
    [to, from],
    [to, to],
    [from, to],
  ]
  const slab = SlabNode.parse({
    id: 'slab_a',
    parentId: level.id,
    polygon: square(-9, -5),
    holes: [square(-8, -7)],
  })
  storey([], mode)
  stop = detectRooms()
  await act(async () => {
    useScene.getState().applyNodeChanges({
      create: [upstairs, ...walls, ...others, slab].map((node) => ({
        node: node as AnyNode,
        parentId: node.parentId as AnyNodeId,
      })),
    })
  })
  view = await openView(mode)
}

for (const mode of ['2d', '3d'] as const)
  describe(mode, () => {
    test.each(Object.entries(OPEN))('%s ends, whatever is turned to', async (what, begins) => {
      const left: string[] = []
      for (const [way, turn] of Object.entries(OUT)) {
        await house(mode)
        const before = useScene.getState().nodes
        await act(async () => void begins())
        expect([way, open().length > 0]).toEqual([way, true])
        await act(async () => void turn())
        if (open().length) left.push(way)
        else expect([way, useScene.getState().nodes]).toEqual([way, before])
        await act(async () => void (putAway(), back()))
        await view.close()
        view = null
        stop()
      }
      expect(left).toEqual(GOES_ON[what] ?? [])
    })

    test.each(Object.entries(STANDING))(
      '%s ends with its node, or something in hand',
      async (what, idOf) => {
        const left: string[] = []
        for (const [taken, take] of Object.entries(TAKEN)) {
          await house(mode)
          select('column_b')
          copySelectedNodesToEditorClipboard()
          await act(async () => void OPEN[what]!())
          const was = open()
          await act(async () => void (await take()))
          // What is taken is in hand, and that alone.
          expect([taken, open().length > 0]).toEqual([taken, true])
          if (open().some((kind) => was.includes(kind))) left.push(taken)
          await act(async () => void (putAway(), back()))
          await view?.close()
          stop()
        }
        expect(left).toEqual([])

        await house(mode)
        await act(async () => void OPEN[what]!())
        const id = idOf() as AnyNodeId
        useScene.temporal.getState().clear()
        // Without its walls, as a room comes back between them.
        const gone = [id, 'wall_s', 'wall_e', 'wall_n', 'wall_w'] as AnyNodeId[]
        await act(async () => useScene.getState().deleteNodes([...new Set(gone)]))
        expect(open()).toEqual([])
        await act(async () => void runHistoryShortcut('undo'))
        expect(node(id)).toBeDefined()
      },
    )
  })
