import { expect, mock, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  type AnyNodeId,
  discoverPlugins,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Group } from 'three'

const frames: (() => void)[] = []
mock.module('@react-three/fiber', () => ({
  ...require('@react-three/fiber'),
  useFrame: (run: () => void) => frames.push(run),
}))

/** A mark nobody clears keeps the scene "still building", and no thumbnail is ever taken. */
test('a pool on screen counts as built, one not mounted yet still waits', async () => {
  await import('./bootstrap')
  await discoverPlugins()
  while (!nodeRegistry.has('pool:pool')) await Bun.sleep(10)
  const root = dirname(fileURLToPath(import.meta.resolve('@pascal-app/plugin-pool')))
  const load = (file: string) => import(pathToFileURL(join(root, file)).href)
  const { PoolNode } = await load('core/schema.ts')
  const { default: System } = await load('editor/opening-system.tsx')
  const pools = ['pool_shown', 'pool_waiting'].map((id) =>
    PoolNode.parse({ id, parentId: 'level_a' }),
  )
  const level = LevelNode.parse({ id: 'level_a', children: pools.map(({ id }) => id) })
  useScene
    .getState()
    .setScene(Object.fromEntries([level, ...pools].map((node) => [node.id, node])) as never, [
      level.id,
    ])
  useScene.setState({ installedPlugins: ['pascal:pool'] })
  sceneRegistry.nodes.set('pool_shown', new Group())
  try {
    for (const { id } of pools) useScene.getState().markDirty(id as AnyNodeId)
    renderToStaticMarkup(createElement(System))
    for (const run of frames) run()
    const { dirtyNodes } = useScene.getState()
    expect(pools.map(({ id }) => dirtyNodes.has(id as AnyNodeId))).toEqual([false, true])
  } finally {
    sceneRegistry.nodes.delete('pool_shown')
    useScene.getState().unloadScene()
  }
})
