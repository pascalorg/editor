import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  loadPlugin,
  nodeRegistry,
  type Plugin,
  SiteNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { Box3, BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, Scene, Vector3 } from 'three'
import { RenderCompiler } from '../../../engine/compiler/render-compiler'
import type { ViewerEngine } from '../../../engine/viewer-engine'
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
  // Deleting the disabled child node before unmount must not drop its traversal boundary.
  const { bench_a: _removed, ...remaining } = useScene.getState().nodes
  useScene.setState({ nodes: remaining })
  expect(tops()).toEqual([0, 2])
})

test.each(worlds)('nor does what is left of it once nobody knows of its root: %s', (_, world) => {
  const { nodes } = useScene.getState()
  const crate = node('crate_a', 'host:crate')
  setNodes(...Object.values(nodes), crate)
  const bench = sceneRegistry.nodes.get('bench_a')!
  mount(crate, new Mesh(block(2).translate(9, 0, 0))).add(bench)
  const tops = () => {
    const floors = [5, 9].map((x) => Math.abs(Math.round(floorUnder(world(), x, 0) ?? Number.NaN)))
    releaseWorlds()
    return floors
  }
  install(PLUGIN)
  expect(tops()).toEqual([1, 2])
  install()
  const { bench_a: _removed, ...remaining } = useScene.getState().nodes
  useScene.setState({ nodes: remaining })
  expect(tops()).toEqual([0, 2])
  sceneRegistry.nodes.delete('bench_a')
  sceneRegistry.byType['acme:bench']!.delete('bench_a')
  expect(tops()).toEqual([0, 2])
  bench.removeFromParent()
  expect(tops()).toEqual([0, 2])
})

test.each(worlds)('a root that got a wrapper is a part of its node as before: %s', (_, world) => {
  const crate = node('crate_a', 'host:crate')
  setNodes(...Object.values(useScene.getState().nodes), crate)
  const inner = mount(crate, new Mesh(block(2).translate(9, 0, 0)))
  const wrapper = mount(crate)
  wrapper.add(inner)
  expect(floorUnder(world(), 9, 0)).toBeCloseTo(2, 5)
})

test('a root that leaves the registry makes the cells of a walk old, wherever its group is', () => {
  install(PLUGIN)
  const told: unknown[] = []
  const stop = subscribeFirstPersonColliderInvalidation((...news) => told.push(news))
  const held = acquireWalkColliderCells(undefined)
  sceneRegistry.nodes.delete('bench_a')
  const next = acquireWalkColliderCells(undefined)
  expect(next.behind).toBe(true)
  expect(told).toEqual([['bench_a', 'registry', false]])
  next.release()
  held.release()
  stop()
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

describe('a drive that goes on while a thing in its way goes', () => {
  /** A probe that has just met a bench of a plugin, 4.5 m ahead: a group whose meshes name no node. */
  function meeting() {
    install(PLUGIN)
    const bench = node('bench_b', 'acme:bench')
    setNodes(bench)
    const mesh = new Mesh(new BoxGeometry(1, 4, 1).translate(0, 0, -5), new MeshBasicMaterial())
    const root = mount(bench, new Mesh(), mesh)
    const scene = new Scene().add(root)
    scene.updateMatrixWorld(true)
    const probe = createProbe(scene, null, [], () => undefined)
    const ahead = () => probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 20, false)
    expect(ahead()).toBeCloseTo(4.5, 6)
    return { ahead, root, bench, scene }
  }
  const unregister = () => {
    sceneRegistry.nodes.delete('bench_b')
    sceneRegistry.byType['acme:bench']!.delete('bench_b')
  }

  test('it is through with an uninstalled plugin at once, and meets it again at once', () => {
    const { ahead } = meeting()
    install()
    expect(ahead()).toBe(Number.POSITIVE_INFINITY)
    install(PLUGIN)
    expect(ahead()).toBeCloseTo(4.5, 6)
  })

  test.each([true, false])(
    'and with a removed one, its group taken from the scene: %p',
    (taken) => {
      const { ahead, root } = meeting()
      install()
      unregister()
      useScene.setState({ nodes: {} })
      if (taken) root.removeFromParent()
      expect(ahead()).toBe(Number.POSITIVE_INFINITY)
      // Nor is what stays in the scene taken for ground by a later look.
      install(PLUGIN)
      expect(ahead()).toBe(Number.POSITIVE_INFINITY)
    },
  )

  test('also where only the document or only the registry has let go of it', () => {
    const first = meeting()
    useScene.setState({ nodes: {} })
    expect(first.ahead()).toBe(Number.POSITIVE_INFINITY)
    const second = meeting()
    unregister()
    expect(second.ahead()).toBe(Number.POSITIVE_INFINITY)
  })

  test('and meets what comes into the scene at once', () => {
    const { ahead, scene } = meeting()
    const crate = node('crate_b', 'host:crate')
    setNodes(...Object.values(useScene.getState().nodes), crate)
    const mesh = new Mesh(new BoxGeometry(1, 4, 1).translate(0, 0, -3), new MeshBasicMaterial())
    scene.add(mount(crate, mesh))
    scene.updateMatrixWorld(true)
    expect(ahead()).toBeCloseTo(2.5, 6)
  })

  test('a solid that stays is not taken for the group that it hung in', () => {
    const { ahead, root } = meeting()
    const crate = node('crate_b', 'host:crate')
    setNodes(...Object.values(useScene.getState().nodes), crate)
    const mesh = new Mesh(new BoxGeometry(1, 4, 1).translate(0, 0, -7), new MeshBasicMaterial())
    root.add(mount(crate, mesh))
    root.updateMatrixWorld(true)
    expect(ahead()).toBeCloseTo(4.5, 6)
    unregister()
    expect(ahead()).toBeCloseTo(6.5, 6)
  })

  test('B2: first vertical ground cast after registry refresh never reuses removed geometry', () => {
    install(PLUGIN)
    const floor = node('bench_floor', 'acme:bench')
    setNodes(...Object.values(useScene.getState().nodes), floor)
    const scene = new Scene()
    const root = mount(
      floor,
      new Mesh(new BoxGeometry(10, 0.2, 10).translate(0, -0.1, 0), new MeshBasicMaterial()),
    )
    scene.add(root)
    scene.updateMatrixWorld(true)
    const probe = createProbe(scene, null, [], () => undefined)
    // Fresh probe at origin must immediately detect ground on its first vertical cast.
    expect(probe.ground({ position: [0, 0, 0], yaw: 0 }).groundY).toBeCloseTo(0, 4)
    // Remove & unregister: the very first vertical cast at origin must return empty, not stale 0.
    root.removeFromParent()
    sceneRegistry.nodes.delete('bench_floor')
    sceneRegistry.byType['acme:bench']!.delete('bench_floor')
    useScene.setState({ nodes: {} })
    expect(probe.ground({ position: [0, 0, 0], yaw: 0 })).toEqual({})
  })

  test('B2: the first look down after only the mesh of a floor has gone meets nothing', () => {
    const floor = node('crate_floor', 'host:crate')
    setNodes(floor)
    const mesh = new Mesh(
      new BoxGeometry(10, 0.2, 10).translate(0, -0.1, 0),
      new MeshBasicMaterial(),
    )
    const root = mount(floor, mesh)
    const scene = new Scene().add(root)
    scene.updateMatrixWorld(true)
    const probe = createProbe(scene, null, [], () => undefined)
    const down = () => probe.cast(new Vector3(0, 1, 0), new Vector3(0, -1, 0), 5, true)
    expect(down()).toBeCloseTo(1, 6)
    root.removeFromParent()
    sceneRegistry.nodes.delete('crate_floor')
    sceneRegistry.byType['host:crate']!.delete('crate_floor')
    expect(useScene.getState().nodes).toHaveProperty('crate_floor')
    expect(down()).toBe(Number.POSITIVE_INFINITY)
  })

  test('B3: deleted compiled plugin obstacles do not turn solid again', () => {
    install(PLUGIN)
    const bollard = node('bench_compiled', 'acme:bench')
    setNodes(...Object.values(useScene.getState().nodes), bollard)
    const rev = { epoch: 'test', sequence: 1 }
    const compiler = new RenderCompiler(new Group())
    compiler.expectRevision(rev)
    const geo = new BoxGeometry(0.2, 2, 0.2)
    const part: PlainMeshPart = {
      partId: 'bollard',
      materialSlot: 'body',
      positions: geo.attributes.position!.array as Float32Array,
      normals: geo.attributes.normal!.array as Float32Array,
      indices: geo.index!.array as Uint16Array,
      bounds: [-0.1, -1, -0.1, 0.1, 1, 0.1],
      castShadow: true,
    }
    geo.dispose()
    compiler.apply({
      revision: rev,
      upsert: [
        {
          key: 'bench_compiled#0',
          address: 'bench_compiled#0',
          nodeId: 'bench_compiled',
          storeyId: 'level_a',
          part,
          geometryHash: 'bollard',
          material: new MeshBasicMaterial(),
          matrix: new Matrix4().makeTranslation(0, 1, -6),
        },
      ],
    })
    const probe = createProbe(
      new Scene(),
      { compiler } as unknown as ViewerEngine,
      [],
      () => undefined,
    )
    const look = () => probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)
    expect(look()).toBeCloseTo(5.9, 3)
    install()
    expect(look()).toBe(Number.POSITIVE_INFINITY)
    // Deleting the document node while the compiled part still sits in the compiler must stay soft.
    useScene.setState({ nodes: {} })
    expect(look()).toBe(Number.POSITIVE_INFINITY)
    compiler.clear()
  })
})
