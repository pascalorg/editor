import { expect, test } from 'bun:test'
import { type AnyNode, sceneRegistry, useScene } from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import type { RootStore } from '@react-three/fiber'
import { type Object3D, Vector3 } from 'three'
import { ToolManager } from '../../../editor/src/components/tools/tool-manager'
import { building, installEditorScene, level, pointerDispatcher, Scene, seed } from './editor-scene'
import { mountCompiled, settle } from './harness'

installEditorScene()

const views = { 'from above': [2, 14, 6], 'from a corner': [9, 6, 9] } as const

for (const kind of ['pipe-segment', 'duct-segment'] as const)
  for (const [view, eye] of Object.entries(views))
    test(`the second leg of a ${kind} stays level when the floor is pointed at ${view}`, async () => {
      seed([])
      useViewer.getState().setSelection({
        buildingId: building.id,
        levelId: level.id,
        zoneId: null,
        selectedIds: [],
      })
      useEditor.setState({ mode: 'build', tool: kind, toolDefaults: {} })
      // The run's finish asks for its texture.
      Object.assign(globalThis, { ProgressEvent: class extends Event {} })
      const renderer = await mountCompiled(
        <>
          <Scene />
          <ToolManager />
        </>,
      )
      try {
        useScene.temporal.getState().resume()
        const pointer = pointerDispatcher()
        const { camera } = (
          sceneRegistry.nodes.get(level.id)! as Object3D & { __r3f: { root: RootStore } }
        ).__r3f.root.getState()
        camera.position.set(...eye)
        camera.up.set(0, 1, 0)
        camera.lookAt(0, 0, 0)
        camera.updateMatrixWorld()
        const legs = () =>
          Object.values(useScene.getState().nodes).filter((n) => n.type === kind) as (AnyNode & {
            path: [number, number, number][]
          })[]
        const again = async () => {
          seed([])
          useEditor.setState({ mode: 'select', tool: null })
          await settle(renderer)
          useEditor.setState({ mode: 'build', tool: kind })
          await settle(renderer)
        }
        // A guide that climbs is still followed when it is what the pointer is on, however far along.
        await pointer.send(new Vector3(-2, 0, 0), 'grid first', true)
        await pointer.send(new Vector3(0, 0, 0), 'grid first', true)
        const first = new Set(legs().map(({ id }) => id))
        for (const y of [0.3, 0.6, 1, 1.5]) await pointer.send(new Vector3(0, y, 0), 'grid first')
        await pointer.send(new Vector3(0, 1.5, 0), 'grid first', true)
        await settle(renderer)
        const riser = legs().find(({ id }) => !first.has(id))!
        expect(riser.path.at(-1)![0]).toBeCloseTo(0, 3)
        expect(riser.path.at(-1)![1]).toBeGreaterThan(1)
        await again()

        const rises: string[] = []
        // Ahead of the first leg and to its sides: a run does not turn back on itself.
        for (let z = -2; z <= 2; z++)
          for (let x = 0; x <= 3; x++) {
            if (!x && !z) continue
            await pointer.send(new Vector3(-2, 0, 0), 'grid first', true)
            await pointer.send(new Vector3(0, 0, 0), 'grid first', true)
            const before = new Set(legs().map(({ id }) => id))
            await pointer.send(new Vector3(x, 0, z), 'grid first')
            await pointer.send(new Vector3(x, 0, z), 'grid first', true)
            await settle(renderer)
            const leg = legs().find(({ id }) => !before.has(id))
            if (leg && leg.path.some(([, y]) => Math.abs(y - leg.path[0]![1]) > 0.01))
              rises.push(`${x},${z}: ${JSON.stringify(leg.path)}`)
            else if (!leg) rises.push(`${x},${z}: none ${before.size}`)
            await again()
          }
        expect(rises).toEqual([])
      } finally {
        await renderer.unmount()
      }
    })
