import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  type AnyNode,
  type AnyNodeId,
  acquireSceneReadOnlyLease,
  BuildingNode,
  CeilingNode,
  DoorNode,
  ItemNode,
  LevelNode,
  SlabNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { type LoadBatch, loadPackets, loadSceneProgressively } from '@pascal-app/core/document'
import { ViewerEngine } from '@pascal-app/viewer/engine'
import { act } from '@react-three/test-renderer'
import { mountCompiler } from './compiled-scene'
import { installMountedScene, RegisteredSystems, SceneSystems } from './harness'

// A project may reach the canvas in any number of packets, while builds of the packets before
// are still running or held. What is drawn at the end is what one packet draws.

const corpus = '../../../core/src/lib/__fixtures__/plate-corpus/'
const SCENES = [
  `${corpus}frozen-gate/scene-10.json`,
  `${corpus}frozen-gate/scene-19.json`,
  `${corpus}frozen-gate/scene-21.json`,
  `${corpus}legacy-load/scene-04.json`,
  `${corpus}legacy-load/scene-22.json`,
  `${corpus}review/legacy-terrace-pad.json`,
  `${corpus}review/scene-06.json`,
  `${corpus}review/scene-07.json`,
  `${corpus}review/scene-24.json`,
  `${corpus}review/scene-26.json`,
  '../slab/__fixtures__/ghost-scene.json',
]

/** Three storeys: a room through a void in the second floor, up to the third. */
function voidHouse() {
  const outline = (from: number, to: number): [number, number][] => [
    [from, from],
    [to, from],
    [to, to],
    [from, to],
  ]
  const levels = [0, 1, 2].map((level) =>
    LevelNode.parse({ id: `level_${level}`, parentId: 'building_a', level, height: 3 }),
  )
  const parts: AnyNode[] = [
    SlabNode.parse({ id: 'slab_0', parentId: 'level_0', polygon: outline(0, 8) }),
    SlabNode.parse({
      id: 'slab_1',
      parentId: 'level_1',
      polygon: outline(0, 8),
      holes: [outline(1, 7)],
    }),
    SlabNode.parse({ id: 'slab_2', parentId: 'level_2', polygon: outline(0, 8), thickness: 0.3 }),
    CeilingNode.parse({
      id: 'ceiling_void',
      parentId: 'level_0',
      polygon: outline(1.2, 6.8),
      height: 6,
      children: ['item_lamp'],
    }),
    ItemNode.parse({
      id: 'item_lamp',
      parentId: 'ceiling_void',
      position: [4, 0, 4],
      asset: {
        id: 'lamp',
        category: 'lighting',
        name: 'Lamp',
        thumbnail: '',
        src: '/missing.glb',
        dimensions: [0.2, 0.2, 0.2],
        attachTo: 'ceiling',
      },
    }),
    ...[0, 1].flatMap((level) => [
      WallNode.parse({
        id: `wall_${level}`,
        parentId: `level_${level}`,
        start: [0, 0],
        end: [8, 0],
        children: [`door_${level}`],
        ...(level === 0 && {
          top: { target: 'level_2', feature: 'elevation', offset: 0, value: 6 },
        }),
      }),
      DoorNode.parse({
        id: `door_${level}`,
        parentId: `wall_${level}`,
        wallId: `wall_${level}`,
        position: [4, 1.05, 0],
      }),
    ]),
  ]
  const own = (id: string) => parts.filter((node) => node.parentId === id).map((node) => node.id)
  return Object.fromEntries(
    [
      BuildingNode.parse({ id: 'building_a', children: levels.map(({ id }) => id) }),
      ...levels.map((level) => ({ ...level, children: own(level.id) })),
      ...parts,
    ].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>
}

installMountedScene()

function randomFrom(seed: number) {
  let state = seed
  return (limit: number) => {
    state = (state * 48271) % 2147483647
    return state % limit
  }
}

type Drawn = Record<string, string[]>

const CASES: [name: string, saved: () => Record<string, any>, orders?: string[][]][] = [
  ...SCENES.map((path): (typeof CASES)[number] => [
    path.split('/').at(-1)!,
    () => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')),
  ]),
  [
    'a room through two storeys',
    voidHouse,
    [
      // First what hangs in a ceiling or stands in a wall, last the floor that ends both.
      ['item_lamp', 'door_0', 'slab_0', 'slab_1', 'slab_2'],
      ['ceiling_void', 'wall_0', 'slab_1', 'door_1', 'slab_2'],
    ],
  ],
]

for (const [index, [name, source, orders = []]] of CASES.entries())
  test(`${name} loads in any packets as it does at once`, async () => {
    const saved = source()
    const nodes = saved.nodes ?? saved
    const roots = Object.values(nodes as Record<string, { id: string; parentId?: string }>)
      .filter((node) => !node.parentId || !nodes[node.parentId])
      .map((node) => node.id)
    const running: (() => void)[] = []
    const publishing: (() => void)[] = []
    let delays = false
    const compileDocument = ViewerEngine.prototype.compileDocument
    const spy = spyOn(ViewerEngine.prototype, 'compileDocument').mockImplementation(function (
      this: ViewerEngine,
      document,
      adapter,
    ) {
      const build = adapter.build
      return compileDocument.call(this, document, {
        ...adapter,
        build: (...args) => {
          const built = build(...args)
          if (!delays) return built
          return new Promise((resolve, reject) =>
            running.push(() => void Promise.resolve(built).then(resolve, reject)),
          )
        },
      })
    })
    const release = async (count = running.length) => {
      for (const finish of running.splice(0, count)) finish()
      if (!delays || count % 2) for (const publish of publishing.splice(0)) publish()
      for (let turn = 0; turn < 8; turn++) await Promise.resolve()
    }
    const { document } = useScene
    Object.assign(window, { location: { search: '' } })
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    // As the editor does: what derives openings from stairs and lifts writes nothing meanwhile.
    const releaseLease = acquireSceneReadOnlyLease()
    const view = await mountCompiler(
      <>
        <SceneSystems />
        <RegisteredSystems />
      </>,
    )
    const compiler = () => view.engine.documentCompiler!
    // As with workers: a publication takes several tasks, and packets land in between.
    view.engine.compiler.workers = { ready: false, run: async () => ({}) }
    const apply = view.engine.compiler.applyAsync.bind(view.engine.compiler)
    view.engine.compiler.applyAsync = async (...args) => {
      if (delays) await new Promise<void>((resolve) => publishing.push(resolve))
      return apply(...args)
    }
    const finish = async () => {
      delays = false
      await release()
      await view.settle()
      await view.settle()
    }
    const drawn = () => {
      const result: Drawn = {}
      for (const [id, keys] of view.engine.compiler.identity.nodes)
        result[id] = [...keys]
          .map((key) => {
            const { primitive } = view.engine.compiler.identity.slots.get(key)!
            const at = primitive.matrix.elements.map((value) => Math.round(value * 1e6) / 1e6 + 0)
            return `${key.replaceAll('\0', '|')} ${primitive.geometryHash} ${at} ${primitive.nodeVisible}`
          })
          .sort()
      return result
    }
    try {
      await act(() =>
        loadSceneProgressively(document, {
          ...(saved.nodes ? saved : {}),
          nodes,
          rootNodeIds: saved.rootNodeIds ?? roots,
        }),
      )
      const snapshot = document.snapshot()
      const order = new Map(Object.keys(snapshot.nodes).map((id, at) => [id, at]))
      const load = async (batches: LoadBatch[], random?: ReturnType<typeof randomFrom>) => {
        const epoch = `load-${batches.length}-${random?.(1e6)}`
        delays = !!random
        for (const [at, { snapshot: packet, rank, final }] of batches.entries()) {
          await act(async () => {
            const commit = await document.loadChunked(packet, {
              batch: { append: at > 0, final, rank },
              epoch,
              yieldTask: async () => {},
            })
            for (const id of commit.changedIds)
              if (document.get(id)) useScene.getState().markDirty(id)
          })
          if (!random) continue
          for (let turn = random(4); turn > 0; turn--)
            await act(async () => {
              void compiler().flush(Number.POSITIVE_INFINITY)
              await release(random(running.length + 1))
              if (random(2)) await view.renderer.advanceFrames(1, 1 / 60)
            })
        }
        await finish()
        return drawn()
      }
      const levels = Object.values(snapshot.nodes).filter((node) => node.type === 'level')
      const packets = (seeds: AnyNodeId[], size: number) =>
        [
          ...loadPackets(snapshot, order, levels, seeds.splice(0, size), [seeds], () => size),
        ].filter((step) => !!step)
      const all = Object.keys(snapshot.nodes) as AnyNodeId[]
      const once = await load(packets([...all], all.length))
      expect(Object.keys(once).length).toBeGreaterThan(0)
      for (let run = 0; run < 3; run++) {
        const random = randomFrom(1 + index * 100 + run)
        const seeds = [...all]
        for (let at = seeds.length - 1; at > 0; at--) {
          const other = random(at + 1)
          ;[seeds[at], seeds[other]] = [seeds[other]!, seeds[at]!]
        }
        expect(await load(packets(seeds, 1 + random(30)), random)).toEqual(once)
      }
      for (const [run, first] of orders.entries())
        for (let time = 0; time < 4; time++) {
          const seeds = [...first, ...all.filter((id) => !first.includes(id))] as AnyNodeId[]
          expect(await load(packets(seeds, 1), randomFrom(7000 + run * 10 + time))).toEqual(once)
        }
    } finally {
      spy.mockRestore()
      releaseLease()
      await view.renderer.unmount()
    }
  }, 60_000)
