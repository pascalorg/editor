import { expect, test } from 'bun:test'
import { ItemNode, LevelNode, sceneRegistry, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { act, useThree } from '@react-three/fiber'
import { Window } from 'happy-dom'
import { useLayoutEffect } from 'react'
import { BoxGeometry, type Camera, Group, Mesh, OrthographicCamera, PerspectiveCamera } from 'three'
import useEditor from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import { drawnBy } from '../../../test-utils/drawn-by'
import { withSelectionHarness } from '../../../test-utils/selection-harness'
import { clearBoxSelectHandled } from './box-select-state'
import { BoxSelectTool } from './box-select-tool'

const asset = {
  id: 'crate',
  name: 'Crate',
  category: 'furniture',
  src: '/crate.glb',
  thumbnail: '',
}

/** Drags a box over the middle of the view and says what it takes of items at these depths. */
async function boxed(camera: Camera, depths: Record<string, number>): Promise<string[]> {
  camera.position.set(0, 1, 10)
  camera.updateMatrixWorld(true)
  let taken: string[] = []
  const { document: previousDocument, cancelAnimationFrame: previousCancel } = globalThis
  globalThis.document = new Window().document as unknown as Document
  globalThis.cancelAnimationFrame = () => {}
  try {
    await withSelectionHarness(async ({ render, canvas }) => {
      const items = Object.keys(depths).map((id) =>
        ItemNode.parse({ id: `item_${id}`, parentId: 'level_box', asset }),
      )
      const level = LevelNode.parse({ id: 'level_box', children: items.map(({ id }) => id) })
      useScene.setState({
        nodes: Object.fromEntries([level, ...items].map((node) => [node.id, node])) as never,
        rootNodeIds: [level.id],
      })
      sceneRegistry.nodes.set(level.id, new Group())
      for (const [id, depth] of Object.entries(depths)) {
        const crate = new Mesh(new BoxGeometry(0.2, 0.2, 0.2))
        crate.position.set(0, 1, 10 - depth)
        sceneRegistry.nodes.set(`item_${id}`, crate)
      }
      useEditor.setState({ phase: 'building', mode: 'select', floorplanSelectionTool: 'click' })
      useViewer.setState({ inputDragging: false, cameraDragging: false })
      useViewer.getState().setSelection({ levelId: level.id, selectedIds: [] })
      useInteractionScope.getState().end()
      // A handle drag another test file never released would keep this pointer from starting a box.
      clearBoxSelectHandled()
      function View() {
        const set = useThree((state) => state.set)
        useLayoutEffect(() => set({ camera: camera as never }), [set])
        return <BoxSelectTool />
      }
      await render(<View />)
      const pointer = (type: string, at: number) =>
        Object.assign(new Event(type), { button: 0, pointerId: 1, clientX: at, clientY: at })
      await act(async () => {
        canvas.dispatchEvent(pointer('pointerdown', 400))
        window.dispatchEvent(pointer('pointermove', 600))
        window.dispatchEvent(pointer('pointerup', 600))
      })
      taken = [...useViewer.getState().selection.selectedIds]
      for (const { id } of [level, ...items]) sceneRegistry.nodes.delete(id)
    })
  } finally {
    globalThis.document = previousDocument
    globalThis.cancelAnimationFrame = previousCancel
  }
  return taken.map((id) => id.replace('item_', ''))
}

for (const reversed of [true, false])
  test(`a box takes what is drawn in it, with ${reversed ? 'reversed' : 'plain'} depth`, async () => {
    const eye = drawnBy(new PerspectiveCamera(50, 1, 0.3, 1000), reversed)
    // Behind the camera a point falls on the screen too, turned about its middle.
    expect(await boxed(eye, { front: 5, behind: -5, past: 1200 })).toEqual(['front'])
    // The orthographic view starts far behind its camera.
    const orbit = drawnBy(new OrthographicCamera(-5, 5, 5, -5, -1000, 1000), reversed)
    expect(await boxed(orbit, { front: 5, behind: -5, past: 1200 })).toEqual(['front', 'behind'])
  })
