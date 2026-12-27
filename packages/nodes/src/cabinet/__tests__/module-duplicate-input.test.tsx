import { expect, test } from 'bun:test'
import {
  type AnyNode,
  CabinetModuleNode,
  CabinetNode,
  nodeRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { getMovingNode, useEditor } from '@pascal-app/editor'
import { act } from '@react-three/test-renderer'
import { Vector3 } from 'three'
import {
  duplicate,
  installEditorScene,
  level,
  planPointer,
  pointerDispatcher,
  Scene,
  seed,
  select,
} from '../../__tests__/editor-scene'
import { mountCompiled, settle } from '../../__tests__/harness'
import { runLocalToPlan } from '../run-layout'

installEditorScene()

const base = (type: 'cabinet' | 'cabinet-module', patch: object) => ({
  ...nodeRegistry.get(type)!.defaults(),
  ...patch,
})

/** A run along the north side of a wall at z = -1.5, its backs on the wall's face. */
function kitchen(yaw: 0 | 1) {
  const run = CabinetNode.parse(
    base('cabinet', {
      parentId: level.id,
      position: yaw ? [0, 0, -1.84] : [0, 0, -1.16],
      rotation: yaw ? Math.PI : 0,
      depth: 0.58,
    }),
  )
  const module = CabinetModuleNode.parse(
    base('cabinet-module', { parentId: run.id, position: [0, 0.1, 0], width: 0.6, depth: 0.58 }),
  )
  const wall = WallNode.parse({
    parentId: level.id,
    start: [-4, -1.5],
    end: [4, -1.5],
    thickness: 0.1,
  })
  return { run, module, wall }
}

for (const [view, snapping] of [
  ['3d', 'grid'],
  ['3d', 'lines'],
  ['2d', 'grid'],
] as const)
  for (const yaw of [0, 1] as const)
    test(`a duplicated module stays on its side of the wall, pointed at or past it (${view}, ${snapping}, side ${yaw})`, async () => {
      const { run, module, wall } = kitchen(yaw)
      seed([wall, run, module] as AnyNode[])
      select(module, view)
      useEditor.getState().setSnappingMode('item', snapping)
      const renderer = await mountCompiled(<Scene menu />)
      try {
        await duplicate(renderer)
        // Where a person points: on the wall, a little past it, as a camera over the room sees it.
        const past = yaw ? -1.35 : -1.65
        const point = new Vector3(1.4, 0, past)
        const pointer = view === '3d' ? pointerDispatcher() : null
        for (const x of [0.9, 1.4])
          pointer
            ? await pointer.send(new Vector3(x, 0, past), 'grid first')
            : await planPointer(x, past)
        await settle(renderer)
        if (pointer) await pointer.send(point, 'grid first', true)
        else await planPointer(point.x, point.z, true)
        await settle(renderer)
        expect(getMovingNode()).toBeNull()
        const copy = Object.values(useScene.getState().nodes).find(
          (n): n is CabinetModuleNode => n.type === 'cabinet-module' && n.id !== module.id,
        )!
        const placed = runLocalToPlan(run, copy.position)
        // The same line as the module it copies: its back on the face it looks away from.
        expect(placed[2]).toBeCloseTo(yaw ? -1.84 : -1.16, 2)
        expect(placed[0]).toBeGreaterThan(0.6)
        await act(async () => useScene.temporal.getState().undo())
        expect(useScene.getState().nodes[copy.id]).toBeUndefined()
      } finally {
        await renderer.unmount()
      }
    })
