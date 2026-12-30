import { expect, test } from 'bun:test'
import { type AnyNode, LevelNode, nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { Group } from 'three'
import type { ViewerEngine } from '../../engine'
import { DocumentCompiler } from '../../engine/compiler/document-compiler'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import type { StaticSceneGuard } from '../../engine/types'
import { CompilerBridge } from './compiler-bridge'
import { ViewerEngineContext } from './viewer-island'

/** The device and the scheduling are inert; the bridge and what it connects are the real ones. */
function engineFixture() {
  const compiledRoot = new Group()
  const compiler = new RenderCompiler(compiledRoot)
  let readGuard: (() => StaticSceneGuard) | undefined
  const engine = {
    compiler,
    compiledRoot,
    documentCompiler: undefined as DocumentCompiler | undefined,
    requestFrame() {},
    onFrame: () => () => {},
    invalidateShadows() {},
    connectRenderResources(resources: { readSceneGuard: () => StaticSceneGuard }) {
      readGuard = resources.readSceneGuard
      return () => {
        readGuard = undefined
      }
    },
    compileDocument(...[document, adapter]: Parameters<ViewerEngine['compileDocument']>) {
      const documentCompiler = new DocumentCompiler(compiler, document, adapter)
      engine.documentCompiler = documentCompiler
      return () => documentCompiler.dispose()
    },
  }
  return { engine: engine as unknown as ViewerEngine, guard: () => readGuard!() }
}

test('an unmounted viewer holds neither the objects of its levels nor its document', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const previousScene = useScene.getState()
  const first = engineFixture()
  const second = engineFixture()
  const mount = ({ engine }: typeof first) =>
    create(
      <ViewerEngineContext.Provider value={engine}>
        <CompilerBridge engine={engine} />
      </ViewerEngineContext.Provider>,
    )
  const ground = LevelNode.parse({ id: 'level_guard', level: 0 })
  const copy = LevelNode.parse({
    id: 'level_guard_copy',
    level: 1,
    instanceOf: { prototypeLevelId: ground.id },
  })
  const levels = [ground, copy] as AnyNode[]
  const mounted: Awaited<ReturnType<typeof mount>>[] = []
  try {
    useScene
      .getState()
      .setScene(Object.fromEntries(levels.map((node) => [node.id, node])), [ground.id, copy.id])
    for (const { id } of levels) {
      sceneRegistry.nodes.set(id, new Group())
      sceneRegistry.byType.level!.add(id)
    }
    mounted.push(await mount(first), await mount(second))
    const held = first.guard()
    const other = second.guard()
    for (const guard of [held, other]) {
      expect([...guard.levelIdByObject!.values()].sort()).toEqual([ground.id, copy.id])
      expect(guard.linkedDependentsByProto!.get(ground.id)).toEqual([copy.id])
    }
    // Unchanged levels cost a frame nothing.
    expect(first.guard().levelIdByObject).toBe(held.levelIdByObject!)

    await mounted.shift()!.unmount()
    expect(held.levelIdByObject!.size).toBe(0)
    expect(held.linkedDependentsByProto!.size).toBe(0)
    // The viewer still mounted beside it keeps its own.
    expect(other.levelIdByObject!.size).toBe(2)
  } finally {
    for (const renderer of mounted) await renderer.unmount()
    for (const { engine } of [first, second]) engine.compiler.clear()
    sceneRegistry.clear()
    restoreRegistry()
    useScene.setState(previousScene)
  }
})
