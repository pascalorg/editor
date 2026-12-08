import { expect, spyOn, test } from 'bun:test'
import { loadSceneProgressively } from '../document/progressive-load'
import { SceneDocument } from '../document/scene-document'
import { ElementNode, LevelNode } from '../schema'
import { cloneSceneGraph, forkSceneGraph } from '../utils/clone-scene-graph'
import * as legacy from './legacy-scene'
import { normalizeScene } from './normalize-scene'

const quarantine = {
  nodes: { old: { type: 'old', opaque: [1, 2] } },
  versions: { old: 9 },
  links: { old: { parentId: 'missing', index: 0 } },
  rootNodeIds: [],
}
function scene(count = 1) {
  const level = LevelNode.parse({ id: 'level_load' })
  const elements = Array.from({ length: count }, (_, i) =>
    ElementNode.parse({
      id: `element_load_${i}`,
      parentId: level.id,
      containedIn: level.id,
      bimClass: 'column',
    }),
  )
  level.children = elements.map((node) => node.id)
  return {
    nodes: Object.fromEntries([level, ...elements].map((node) => [node.id, node])),
    rootNodeIds: [level.id],
    quarantine,
  }
}

test('cloning and forking retain opaque quarantine', () => {
  const source = scene()
  expect(cloneSceneGraph(source).quarantine).toEqual(quarantine)
  expect(forkSceneGraph(source).quarantine).toEqual(quarantine)
})

test('fallback normalisation reports its work before loading the document and retains quarantine', async () => {
  const document = new SceneDocument()
  let loading = false
  let firstTask: boolean | undefined
  const load = document.loadChunked.bind(document)
  const spy = spyOn(document, 'loadChunked').mockImplementation((snapshot, options) => {
    loading = true
    return load(snapshot, options)
  })
  try {
    await loadSceneProgressively(document, JSON.stringify(scene()), {
      smallLoadChars: Infinity,
      onTask: () => {
        firstTask ??= loading
      },
    })
    expect(firstTask).toBe(false)
    expect(document.snapshot().quarantine).toEqual(quarantine)
    expect(document.snapshot().familyVersions).toEqual({
      element: 5,
      'element-type': 3,
      wall: 12,
      column: 2,
      'structural-grid': 2,
    })
  } finally {
    spy.mockRestore()
  }
})

test('the real load worker yields during normalisation and keeps held data in its header', async () => {
  const worker = new Worker(new URL('../document/load.worker.ts', import.meta.url))
  const messages: any[] = []
  try {
    const next = () =>
      new Promise<any>((resolve, reject) => {
        const listener = (event: MessageEvent) => {
          worker.removeEventListener('message', listener)
          resolve(event.data)
        }
        worker.addEventListener('message', listener)
        worker.addEventListener('error', reject, { once: true })
      })
    let received = next()
    worker.postMessage({ kind: 'hello' })
    expect((await received).kind).toBe('hello')
    const done = new Promise<void>((resolve, reject) => {
      worker.addEventListener('message', (event) => {
        messages.push(event.data)
        if (event.data.kind === 'publish') resolve()
        if (event.data.kind === 'error') reject(new Error(event.data.error))
      })
      worker.addEventListener('error', reject, { once: true })
    })
    worker.postMessage({ kind: 'prepare', json: JSON.stringify(scene(6000)) })
    worker.postMessage({ kind: 'hello' })
    await done
    expect(messages[0].kind).toBe('hello')
    expect(messages.find((message) => message.kind === 'begin').header.quarantine).toEqual(
      quarantine,
    )
  } finally {
    worker.terminate()
  }
}, 20_000)

test('every load runs the legacy migration chain', () => {
  const source = normalizeScene(scene()).scene
  const legacyChain = spyOn(legacy, 'migrateLegacyNodes')
  try {
    expect(normalizeScene(source).scene).toEqual(source)
    expect(legacyChain).toHaveBeenCalledTimes(1)
  } finally {
    legacyChain.mockRestore()
  }
})
