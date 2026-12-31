import { expect, test } from 'bun:test'
import {
  type AnyNode,
  CabinetModuleNode,
  CabinetNode,
  nodeRegistry,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useEditor, usePlacementPreview } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Vector3 } from 'three'
import {
  building,
  installEditorScene,
  level,
  pointerDispatcher,
  Scene,
  seed,
} from '../../__tests__/editor-scene'
import { mountCompiled, settle } from '../../__tests__/harness'
import { sortRunModules } from '../run-layout'
import CabinetTool from '../tool'

installEditorScene()

const base = (type: 'cabinet' | 'cabinet-module', patch: object) => ({
  ...nodeRegistry.get(type)!.defaults(),
  ...patch,
})

/** A run of three with a gap before its last, its backs on a wall, and another run behind that wall. */
function kitchen() {
  const run = CabinetNode.parse(
    base('cabinet', { parentId: level.id, position: [0, 0, -1.16], depth: 0.58 }),
  )
  const across = CabinetNode.parse(
    base('cabinet', {
      parentId: level.id,
      position: [0, 0, -1.84],
      rotation: Math.PI,
      depth: 0.58,
    }),
  )
  const module = (parentId: string, x: number) =>
    CabinetModuleNode.parse(
      base('cabinet-module', { parentId, position: [x, 0.1, 0], width: 0.9, depth: 0.58 }),
    )
  const modules = [module(run.id, -1), module(run.id, -0.1), module(run.id, 1.5)]
  const facing = [module(across.id, -0.45), module(across.id, 0.45)]
  const wall = WallNode.parse({
    parentId: level.id,
    start: [-4, -1.5],
    end: [4, -1.5],
    thickness: 0.1,
  })
  return { run, modules, nodes: [wall, run, ...modules, across, ...facing] as AnyNode[] }
}

/** The tool while it is armed, as the editor mounts it. */
const Armed = () =>
  useEditor((s) => s.mode === 'build' && s.tool === 'cabinet') ? <CabinetTool /> : null

const front = -1.16 + 0.29
// What a person points at, and where in the run the cabinet goes.
const places = [
  { name: 'the middle of a door, nearer its right', at: [0.05, 0.4, front], index: 2 },
  { name: 'the worktop, nearer the joint to its left', at: [-0.4, 0.86, -1.1], index: 1 },
  { name: 'the gap between two', at: [0.7, 0.3, front], index: 2 },
  { name: 'the outer half of the last', at: [1.8, 0.4, front], index: 3 },
] as const

for (const { name, at, index } of places)
  for (const snapping of ['grid', 'lines'] as const)
    test(`in 3D the cabinet tool puts one into the run where it is pointed at: ${name} (${snapping})`, async () => {
      const { run, modules, nodes } = kitchen()
      seed(nodes)
      useViewer.getState().setSelection({
        buildingId: building.id,
        levelId: level.id,
        zoneId: null,
        selectedIds: [],
      })
      useEditor.setState({ mode: 'build', tool: 'cabinet', toolDefaults: {} })
      useEditor.getState().setContinuation('cabinet', 'single')
      useEditor.getState().setSnappingMode('item', snapping)
      const renderer = await mountCompiled(
        <>
          <Scene />
          <Armed />
        </>,
      )
      try {
        useScene.temporal.getState().resume()
        const pointer = pointerDispatcher(true)
        const point = new Vector3(...at)
        const before = useScene.getState().nodes
        // The cabinets make room under a pointer that stays where it is, and stay so.
        let shown: number[] | undefined
        for (let i = 0; i < 3; i++) {
          await pointer.send(point, i % 2 ? 'node first' : 'grid first')
          await settle(renderer)
          const { node, contextNodes, valid, reason } = usePlacementPreview.getState()
          const row = contextNodes.filter((n) => n.parentId === run.id)
          expect(contextNodes).toHaveLength(5) // Four cabinets and the neighboring worktop it re-cuts.
          expect({ valid, reason, run: node?.id, cabinets: row.length }).toEqual({
            valid: true,
            reason: null,
            run: run.id,
            cabinets: 4,
          })
          const at = row.map((entry) => (entry as CabinetModuleNode).position[0])
          shown ??= at
          expect(at).toEqual(shown)
        }
        expect(useScene.getState().nodes).toBe(before)

        await pointer.send(point, 'node first', true)
        await settle(renderer)
        const ordered = () =>
          sortRunModules(
            (useScene.getState().nodes[run.id] as CabinetNode).children.map(
              (id) => useScene.getState().nodes[id] as CabinetModuleNode,
            ),
          ).map(({ id }) => id)
        expect(ordered()).toHaveLength(4)
        expect(modules.some(({ id }) => id === ordered()[index])).toBe(false)
        expect(useScene.temporal.getState().pastStates).toHaveLength(1)
        await act(async () => useScene.temporal.getState().undo())
        expect(ordered()).toEqual(modules.map(({ id }) => id))
      } finally {
        await renderer.unmount()
      }
    })
