import { afterEach, describe, expect, test } from 'bun:test'
import { type AnyNode, ColumnNode, useScene, WallNode } from '@pascal-app/core'
import { useEditor, useInteractionScope } from '@pascal-app/editor'
import { act } from '@react-three/test-renderer'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'

// A node dragged with the button held, whose release is never heard, is put back: no later press
// or release puts it down.

let view: DrawnView | null = null
afterEach(async () => {
  await view?.close()
  view = null
})
installEditorScene()

const carried: Record<string, () => AnyNode> = {
  wall: () => WallNode.parse({ id: 'wall_a', parentId: level.id, start: [0, 0], end: [4, 0] }),
  column: () => ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [2, 0, 0] }),
}
const inHand = () => useInteractionScope.getState().scope.kind !== 'idle'

for (const mode of ['2d', '3d'] as const)
  describe(`${mode} held move`, () => {
    for (const [kind, make] of Object.entries(carried)) {
      // The canvas holds the column's tool in either view; only drawn kinds have one in the plan.
      if (mode === '2d' && kind === 'column') continue
      const hold = async () => {
        const node = make()
        storey([node], mode)
        view = await openView(mode)
        await act(async () => {
          useEditor.getState().setMovingNode(useScene.getState().nodes[node.id]!)
          useEditor.getState().setPlacementDragMode(true)
        })
        await view.move([2, 0])
        await view.move([2, 2])
        return view
      }

      for (const sign of ['blur', 'pointercancel', 'pointerdown'])
        test(`${kind}: ${sign} before the release puts it back for good`, async () => {
          const v = await hold()
          const before = useScene.getState().nodes
          await act(async () => {
            const { Event: Kind = Event } = window as unknown as { Event?: typeof Event }
            window.dispatchEvent(
              Object.assign(new Kind(sign, { bubbles: true, cancelable: true }), { button: 0 }),
            )
          })
          expect(inHand()).toBe(false)
          await v.event('pointerup', [3, 3])
          await v.event('click', [3, 3])
          expect(useScene.getState().nodes).toBe(before)
          expect(useScene.temporal.getState().pastStates).toHaveLength(0)
        })

      test(`${kind}: its own release puts it down once`, async () => {
        const v = await hold()
        await v.event('pointerup', [2, 2])
        await v.event('click', [2, 2])
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        expect(inHand()).toBe(false)
      })
    }
  })
