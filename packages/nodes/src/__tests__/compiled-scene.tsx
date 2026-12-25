import { nodeRegistry, registerNode } from '@pascal-app/core'
import {
  DoorAnimationSystem,
  ItemSystem,
  NodeChildren,
  syncCompiledFrames,
  ViewerIsland,
  WindowAnimationSystem,
} from '@pascal-app/viewer'
import { ViewerEngine } from '@pascal-app/viewer/engine'
import { act, create } from '@react-three/test-renderer'
import type { ReactElement, ReactNode } from 'react'
import { createTestRenderer, testEngineOptions } from '../../../../fixtures/test-renderer'
import { renderPlugin } from '../render'
import { shareWorkers } from './shared-workers'

/** Share the package engine and island with the mounted tools, including through UI updates. */
export async function mountCompiler(
  element: ReactElement,
  options?: Parameters<typeof create>[1],
  mount: typeof create = create,
) {
  const ownWorkers = shareWorkers()
  const engine = new ViewerEngine({
    ...testEngineOptions(createTestRenderer()),
    paused: true,
    externalLoop: true,
  })
  const wrap = (children: ReactNode) => (
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      {children}
    </ViewerIsland>
  )
  try {
    await engine.ready
    const renderer = await mount(wrap(element), options)
    const update = renderer.update.bind(renderer)
    renderer.update = (tree) => update(wrap(tree))
    const unmount = renderer.unmount.bind(renderer)
    let disposed = false
    renderer.unmount = async () => {
      if (disposed) return
      disposed = true
      ownWorkers.close()
      try {
        await unmount()
      } finally {
        await engine.dispose()
        ownWorkers.release()
      }
      ownWorkers.check()
    }
    const settle = async () =>
      act(async () => {
        await engine.documentCompiler!.settle(() => Promise.resolve())
        syncCompiledFrames()
        await renderer.advanceFrames(1, 1 / 60)
        ownWorkers.check()
      })
    return { renderer, engine, settle, workerAnswers: ownWorkers.answers }
  } catch (error) {
    ownWorkers.close()
    await engine.dispose()
    ownWorkers.release()
    throw error
  }
}

/** The editor's isolated history and export fixtures need only the structural kinds. */
export async function mountWalls(ids: string[], items = false) {
  const snapshot = nodeRegistry._snapshot()
  const cancel = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame ??= () => {}
  const restore = () => {
    snapshot()
    if (!cancel) Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
  }
  try {
    for (const def of renderPlugin.nodes!)
      if (['wall', 'door', 'window'].includes(def.kind)) registerNode(def)
    const view = await mountCompiler(
      <>
        <NodeChildren ids={ids} />
        <DoorAnimationSystem />
        <WindowAnimationSystem />
        {items && <ItemSystem />}
      </>,
    )
    const parts = (id: string) =>
      Array.from(
        view.engine.compiler.identity.nodes.get(id) ?? [],
        (key) => view.engine.compiler.identity.slots.get(key)!.primitive.part,
      )
    const dispose = async () => {
      try {
        await view.renderer.unmount()
      } finally {
        restore()
      }
    }
    return { ...view, parts, dispose }
  } catch (error) {
    restore()
    throw error
  }
}
