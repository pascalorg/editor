import { type AnyNode, type AnyNodeDefinition, nodeRegistry, useScene } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { syncCompiledFrames } from '../../../lib/compiled-frame-sync'
import { CompilerBridge } from '../compiler-bridge'
import { createTestEngine } from './test-engine'

export async function mountStructure(
  nodes: AnyNode[],
  definitions: readonly AnyNodeDefinition[],
  kinds = ['wall', 'window', 'door'],
) {
  const previous = useScene.getState()
  const restore = nodeRegistry._snapshot()
  const cancel = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame ??= () => {}
  for (const definition of definitions)
    if (kinds.includes(definition.kind)) nodeRegistry._register(definition)
  if (nodes.length)
    useScene.setState({
      nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
      rootNodeIds: nodes.filter((n) => !n.parentId).map((n) => n.id),
    })
  const { engine } = await createTestEngine({ paused: true, externalLoop: true })
  const renderer = await create(createElement(CompilerBridge, { engine }))
  const settle = async () => {
    await engine.documentCompiler!.settle(() => Promise.resolve())
    syncCompiledFrames()
  }
  const slots = (id: string) =>
    Array.from(
      engine.compiler.identity.nodes.get(id) ?? [],
      (key) => engine.compiler.identity.slots.get(key)!,
    )
  const materials = (id: string) => {
    const result = []
    for (const slot of slots(id)) {
      const index = slot.primitive.part.metadata?.paletteIndex
      if (typeof index !== 'number') continue
      const page = engine.compiler.pages.get(slot.pageId)!
      const preview = engine.compiler.previewMeshes.get(slot.primitive.key)
      result[index] =
        preview?.mesh.material ??
        (page.alternate?.getVisibleAt(slot.instanceId)
          ? page.alternate.material
          : page.mesh.material)
    }
    return result
  }
  return {
    engine,
    compiler: engine.compiler,
    slots,
    materials,
    settle,
    async close() {
      await renderer.unmount()
      await engine.dispose()
      restore()
      if (!cancel) Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
      if (nodes.length) useScene.setState(previous, true)
    },
  }
}
