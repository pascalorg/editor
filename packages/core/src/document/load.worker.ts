import './worker-scope'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { prepareSceneSnapshot } from '../store/use-scene'
import { sceneLoadStages } from './load-stages'

let input: Partial<SceneSnapshot> = {}
let stages: SceneSnapshot[] = []
function next() {
  const stage = stages.shift()
  if (!stage) {
    self.postMessage({ kind: 'done' })
    return
  }
  const { nodes, ...header } = stage
  self.postMessage({ kind: 'begin', header })
  let chunk: AnyNode[] = []
  for (const node of Object.values(nodes)) {
    chunk.push(node)
    if (chunk.length === 64) {
      self.postMessage({ kind: 'nodes', nodes: chunk })
      chunk = []
    }
  }
  if (chunk.length) self.postMessage({ kind: 'nodes', nodes: chunk })
  self.postMessage({ kind: 'publish', final: stages.length === 0 })
}
self.onmessage = (event) => {
  try {
    const message = event.data
    if (message.kind === 'hello') self.postMessage({ kind: 'hello' })
    else if (message.kind === 'begin') input = { ...message.header, nodes: {} }
    else if (message.kind === 'nodes')
      for (const node of message.nodes as AnyNode[]) input.nodes![node.id] = node
    else if (message.kind === 'next') next()
    else if (message.kind === 'prepare') {
      if (message.json !== undefined) input = JSON.parse(message.json)
      if (!input.nodes || !Array.isArray(input.rootNodeIds)) throw new Error('Invalid scene graph')
      input.hasExplicitPluginInstallState = input.installedPlugins !== undefined
      input.installedPlugins ??= message.defaultInstalledPlugins ?? []
      const prepared = prepareSceneSnapshot(
        input.rootNodeIds.length ? input.nodes : {},
        input.rootNodeIds as AnyNodeId[],
        input,
      )
      stages = sceneLoadStages(prepared, message.activeLevel)
      input = {}
      next()
    }
  } catch (error) {
    self.postMessage({
      kind: 'error',
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
