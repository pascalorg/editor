import { expect, mock, test } from 'bun:test'
import {
  type AnyNodeDefinition,
  ClassElementNode,
  ElementNode,
  FREE_ELEMENT_CLASSES,
  loadPlugin,
  nodeRegistry,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three'
import type { ViewerEngine } from '../../engine'
import { DocumentCompiler } from '../../engine/compiler/document-compiler'
import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { CompilerBridge } from './compiler-bridge'
import { ViewerEngineContext } from './viewer-island'

// The scheduling/device boundary is inert; document compilation and React ownership are real.
function engineFixture() {
  const compiledRoot = new Group()
  const compiler = new RenderCompiler(compiledRoot)
  const engine = {
    compiler,
    compiledRoot,
    documentCompiler: undefined as DocumentCompiler | undefined,
    requestFrame() {},
    onFrame: () => () => {},
    invalidateShadows() {},
    compileDocument(
      document: Parameters<ViewerEngine['compileDocument']>[0],
      adapter: Parameters<ViewerEngine['compileDocument']>[1],
    ) {
      const documentCompiler = new DocumentCompiler(compiler, document, {
        ...adapter,
        continueOnTasks: () => false,
      })
      engine.documentCompiler = documentCompiler
      return () => documentCompiler.dispose()
    },
  }
  return { engine: engine as unknown as ViewerEngine }
}

test('a compiled asset reloads on an edit to a scene material its model names, and on no other', async () => {
  const restoreRegistry = nodeRegistry._snapshot()
  const previousScene = useScene.getState()
  const { engine } = engineFixture()
  // No slot of the node names a material: the only link to `mat_a` is what the loaded model says.
  const node = ElementNode.parse({
    bimClass: 'building-element-proxy',
    containedIn: null,
    id: 'element_asset',
    shapeSource: { kind: 'none' },
  })
  expect(node.slots).toEqual({})
  const loads: { root: Group; release: ReturnType<typeof mock> }[] = []
  const paint = (id: string, color: string) =>
    ({ id, name: id, material: { properties: { color } } }) as never
  const edit = (id: string, color: string) =>
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateSceneMaterial(id as never, paint(id, color)),
    )
  let renderer: Awaited<ReturnType<typeof create>> | undefined
  const settle = async () => {
    for (let turn = 0; turn < 4; turn++)
      await act(async () => {
        await engine.documentCompiler!.settle()
        await Promise.resolve()
      })
  }
  try {
    await loadPlugin({
      id: 'fixture:asset',
      apiVersion: 1,
      nodes: [
        {
          kind: 'element',
          schemaVersion: 1,
          schema: ElementNode,
          classKinds: { kinds: FREE_ELEMENT_CLASSES, schema: ClassElementNode },
          defaults: () => ({}),
          compiledAsset: {
            eligible: () => true,
            load: async () => {
              const root = new Group()
              root.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial()))
              root.userData.pascalSceneMaterialIds = ['mat_a']
              const loaded = { root, release: mock(() => {}) }
              loads.push(loaded)
              return loaded
            },
          },
        },
      ] as unknown as AnyNodeDefinition[],
    })
    useScene.getState().setScene({ [node.id]: node }, [node.id], {
      installedPlugins: ['fixture:asset'],
    })
    useScene.document.transact({ origin: 'local', history: 'record' }, (tx) => {
      tx.addSceneMaterial(paint('mat_a', '#aa0000'))
      tx.addSceneMaterial(paint('mat_b', '#0000aa'))
    })
    renderer = await create(
      <ViewerEngineContext.Provider value={engine}>
        <CompilerBridge engine={engine} />
      </ViewerEngineContext.Provider>,
    )
    await settle()
    expect(loads).toHaveLength(1)
    expect(engine.compiler.identity.nodes.has(node.id)).toBe(true)

    await act(async () => edit('mat_b', '#00aaaa'))
    await settle()
    expect(loads).toHaveLength(1)
    expect(loads[0]!.release).toHaveBeenCalledTimes(0)

    await act(async () => edit('mat_a', '#00aa00'))
    await settle()
    expect(loads).toHaveLength(2)
    expect(loads[0]!.release).toHaveBeenCalledTimes(1)
    expect(engine.compiler.identity.nodes.has(node.id)).toBe(true)

    // The reloaded asset carries the dependency on: a second edit reloads again.
    await act(async () => edit('mat_a', '#aaaa00'))
    await settle()
    expect(loads).toHaveLength(3)
  } finally {
    await renderer?.unmount()
    engine.compiler.clear()
    restoreRegistry()
    useScene.setState(previousScene)
  }
})
