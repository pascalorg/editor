import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  loadPlugin,
  nodeRegistry,
  type Plugin,
  SiteNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Box3, BoxGeometry, Mesh, MeshBasicMaterial, Scene, Vector3 } from 'three'
import type { ViewerContribution } from '../../../lib/viewer-contribution'
import {
  floorUnder,
  mount,
  register,
  releaseWorlds,
  setNodes,
  worlds,
} from './__tests__/walk-world.fixture'
import { subscribeFirstPersonColliderInvalidation } from './collider-invalidation'
import { createProbe } from './drive-probe'
import { siteObstacles } from './site-obstacles'
import { acquireWalkColliderCells } from './walk-collider-cells'

const PLUGIN = 'acme:garden'
const restoreRegistry = nodeRegistry._snapshot()
afterEach(() => {
  releaseWorlds()
  sceneRegistry.clear()
  restoreRegistry()
  useScene.setState({ nodes: {}, rootNodeIds: [], installedPlugins: [] })
})

const block = (top: number) => {
  const geometry = new BoxGeometry(1, top, 1).toNonIndexed().translate(0, top / 2, 0)
  geometry.deleteAttribute('uv')
  return geometry
}
const definition = (kind: string, category: string, viewer?: ViewerContribution) => ({
  kind,
  schema: { parse: (node: unknown) => node },
  schemaVersion: 1,
  category,
  capabilities: {},
  extensions: { 'pascal:viewer': viewer },
})
const node = (id: string, type: string) =>
  ({
    id,
    type,
    object: 'node',
    parentId: 'site_a',
    visible: true,
    children: [],
  }) as never as AnyNode

const install = (...installedPlugins: string[]) => useScene.setState({ installedPlugins })

beforeEach(async () => {
  register('host:crate', 'furnish', undefined)
  await loadPlugin({
    id: PLUGIN,
    apiVersion: 1,
    nodes: [
      definition('acme:urn', 'site', {
        walkObstacles: () => [
          {
            surface: false,
            bounds: new Box3(new Vector3(-0.5, 0, -0.5), new Vector3(0.5, 2, 0.5)),
            *extract() {
              yield true
              return block(2)
            },
          },
        ],
      }),
      definition('acme:bench', 'furnish'),
      definition('acme:lawn', 'site', { drivenThrough: true }),
    ],
  } as never as Plugin)
  const site = SiteNode.parse({ id: 'site_a' })
  const bench = node('bench_a', 'acme:bench')
  setNodes(site, node('urn_a', 'acme:urn'), bench)
  mount(site)
  // What a plugin left behind: its root is still there for the frame that uninstalls it.
  mount(bench, new Mesh(block(1).translate(5, 0, 0)))
})

test.each(worlds)('a plugin that is not installed leaves nothing in the way: %s', (_, world) => {
  const tops = () => {
    const floors = [0, 5].map((x) => Math.abs(Math.round(floorUnder(world(), x, 0) ?? Number.NaN)))
    releaseWorlds()
    return floors
  }
  const obstacles = () => [...siteObstacles('site_a', useScene.getState().nodes)].length
  expect([tops(), obstacles()]).toEqual([[0, 0], 0])
  install(PLUGIN)
  expect([tops(), obstacles()]).toEqual([[2, 1], 1])
  install('acme:other')
  expect([tops(), obstacles()]).toEqual([[0, 0], 0])
})

test.each(worlds)('nor does it through the solid that it hangs on: %s', (_, world) => {
  const { nodes } = useScene.getState()
  const crate = node('crate_a', 'host:crate')
  setNodes(...Object.values(nodes), crate)
  mount(crate, new Mesh(block(2).translate(9, 0, 0))).add(sceneRegistry.nodes.get('bench_a')!)
  const tops = () => {
    const floors = [5, 9].map((x) => Math.abs(Math.round(floorUnder(world(), x, 0) ?? Number.NaN)))
    releaseWorlds()
    return floors
  }
  expect(tops()).toEqual([0, 2])
  install(PLUGIN)
  expect(tops()).toEqual([1, 2])
  install('acme:other')
  expect(tops()).toEqual([0, 2])
})

test('the cells of a walk are taken again when a plugin comes or goes, and only then', () => {
  const told: unknown[] = []
  const stop = subscribeFirstPersonColliderInvalidation((...news) => told.push(news))
  const behind = () => {
    const lease = acquireWalkColliderCells(undefined)
    lease.release()
    return lease.behind
  }
  // Held by a walk that is still being built around: who asks anew is told that it is old.
  const held = acquireWalkColliderCells(undefined)
  expect(behind()).toBe(false)
  install(PLUGIN)
  expect([behind(), told.length]).toEqual([true, 1])
  install(PLUGIN)
  expect(told).toHaveLength(1)
  install()
  expect(told).toHaveLength(2)
  held.release()
  stop()
})

test('a car drives through what is left of a plugin, and through what an installed one calls soft', () => {
  const ahead = (kind: string) => {
    const thing = node(kind.replace(':', '_'), kind)
    setNodes(thing)
    const mesh = new Mesh(new BoxGeometry(1, 4, 1).translate(0, 0, -5), new MeshBasicMaterial())
    const scene = new Scene().add(mount(thing, mesh))
    scene.updateMatrixWorld(true)
    const [from, forward] = [new Vector3(0, 1, 0), new Vector3(0, 0, -1)]
    return createProbe(scene, null, [], () => undefined).cast(from, forward, 20, false)
  }
  const kinds = ['host:crate', 'acme:bench', 'acme:lawn']
  expect(kinds.map((kind) => Number.isFinite(ahead(kind)))).toEqual([true, false, false])
  install(PLUGIN)
  expect(kinds.map((kind) => Number.isFinite(ahead(kind)))).toEqual([true, true, false])
})
