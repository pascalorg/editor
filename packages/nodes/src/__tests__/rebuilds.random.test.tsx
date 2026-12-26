import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  type AnyNode,
  type AnyNodeId,
  applySceneOperationPatch,
  BaseNode,
  BuildingNode,
  CeilingNode,
  ColumnNode,
  DoorNode,
  ItemNode,
  initSpatialGridSync,
  LevelNode,
  type NodeDefinition,
  nodeType,
  objectId,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { loadSceneProgressively } from '@pascal-app/core/document'
import { yieldTask } from '@pascal-app/core/yield-task'
import { useViewer } from '@pascal-app/viewer'
import { groupedGeometryToPlain } from '@pascal-app/viewer/geometry'
import { act } from '@react-three/test-renderer'
import { BoxGeometry, MeshStandardMaterial } from 'three'
import { ItemGLTFLoader } from '../item/model-loader'
import { mountCompiler } from './compiled-scene'
import { detectRooms } from './edit-checker'
import { boxAsset, installMountedScene, RegisteredSystems, SceneSystems } from './harness'

// After an edit only what it changed is built again. Whatever was edited, by whomever, what is
// drawn then is what building the whole scene again draws. A failure names its seed and its edits:
// SEED=17 replays one. EDIT_SCENES names a file with one saved scene a line, to edit those instead.

type Row = Record<string, any>
type At = [number, number]
type Scene = { nodes: Record<string, Row>; [key: string]: unknown }

const PAINT = 'mat_shared'
const FINISHES = ['library:finish-0', 'library:finish-1', `scene:${PAINT}`]

const slotsOf = ({ type }: Row): string[] =>
  ({ wall: ['a', 'b'], door: ['frame', 'panel'], window: ['frame'], column: ['shaft'] })[
    type as string
  ] ?? ['surface']

/**
 * Two kinds of a plugin that stand as high as their storey. One says so: all it reads is what it
 * returns, though it writes that into the same record each time. The other says nothing, and reads
 * the storey while it builds and again for its material.
 */
const tall = new MeshStandardMaterial()
const low = new MeshStandardMaterial()
const heightOf = (node: Row) =>
  (useScene.document.get(node.parentId) as Row | undefined)?.height ?? 3
const plugin = (kind: string, pure?: true) => {
  const schema = BaseNode.extend({
    id: objectId(kind),
    type: nodeType(`example:${kind}`),
  })
  const told = { height: 0, dependencyIds: [] as string[] }
  return {
    kind: `example:${kind}`,
    schemaVersion: 1,
    schema,
    category: 'structure',
    defaults: () => ({ object: 'node', parentId: null, visible: true, metadata: {} }),
    capabilities: {},
    compiledGeometry: {
      pure,
      // Told by nothing a build is made from.
      eligible: (node: Row) =>
        !(useScene.document.get(node.parentId) as Row | undefined)?.metadata?.closed,
      dependencies: (node: Row) => {
        told.dependencyIds = [node.parentId]
        if (pure) told.height = heightOf(node)
        return told
      },
      material: (node: Row) => (pure || heightOf(node) > 3 ? tall : low),
      build: (input: any) => {
        const body = new BoxGeometry(0.1, pure ? input.deps.height : heightOf(input.node), 0.1)
        body.clearGroups()
        return groupedGeometryToPlain(body, input, [{ slotId: 'body' }])
      },
    },
  } as unknown as NodeDefinition<any>
}
const plugins = [plugin('post'), plugin('rail', true)]

const EDITS = Number(process.env.EDITS ?? 25)
const SEEDS = process.env.SEED
  ? [Number(process.env.SEED)]
  : Array.from({ length: Number(process.env.PLANS ?? 12) }, (_, i) => i + 1)

const generator = (seed: number) => () => {
  seed = (seed * 48271) % 2147483647
  return seed / 2147483647
}

/** Two storeys with a stair, rooms, openings, floors under finishes, a roof and what stands in it. */
function house(): Scene {
  const outline = (x: number, z: number, w: number, d: number): At[] => [
    [x, z],
    [x + w, z],
    [x + w, z + d],
    [x, z + d],
  ]
  const nodes: Row[] = []
  const add = (parent: Row | null, schema: { parse(data: unknown): Row }, data: Row) => {
    const node = schema.parse({ ...data, parentId: parent?.id ?? null })
    if (parent) parent.children = [...(parent.children ?? []), node.id]
    nodes.push(node)
    return node
  }
  const building = add(null, BuildingNode, { id: 'building_a', children: [] })
  for (const at of [0, 1]) {
    const level = add(building, LevelNode, {
      id: `level_${at}`,
      level: at,
      height: 3,
      children: [],
    })
    const wall = (name: string, start: At, end: At, extra: object = {}) =>
      add(level, WallNode, { id: `wall_${name}${at}`, start, end, ...extra })
    const [north] = [
      wall('n', [0, 0], [8, 0], at ? {} : { thickness: 0.3 }),
      wall('e', [8, 0], [8, 6]),
      wall('s', [8, 6], [0, 6]),
      wall('w', [0, 6], [0, 0], { height: 2.6 }),
    ]
    const inner = wall('i', [4, 0], [4, 6], { thickness: 0.12 })
    const on = (host: Row, schema: { parse(data: unknown): Row }, data: Row) =>
      add(host, schema, { ...data, wallId: host.id })
    on(north!, WindowNode, { id: `window_${at}`, position: [2, 1.5, 0], width: 1.2 })
    on(inner, DoorNode, { id: `door_${at}`, position: [2, 1.05, 0] })
    add(level, SlabNode, {
      id: `slab_base${at}`,
      polygon: outline(0, 0, 8, 6),
      plateRole: 'base',
      elevation: 0,
      thickness: 0.2,
      ...(at && { holes: [outline(5, 1, 1.2, 3)] }),
    })
    add(level, SlabNode, {
      id: `slab_finish${at}`,
      polygon: outline(0, 0, 4, 6),
      elevation: 0.02,
      thickness: 0.02,
    })
    for (const [i, x] of [0, 4].entries()) {
      const zone = add(level, ZoneNode, {
        id: `zone_${at}${i}`,
        name: `Room ${i}`,
        polygon: outline(x, 0, 4, 6),
      })
      add(level, CeilingNode, { id: `ceiling_${at}${i}`, zoneId: zone.id, polygon: zone.polygon })
    }
    add(level, ColumnNode, { id: `column_${at}`, position: [6.5, 0, 4.5] })
    for (const { kind, schema } of plugins)
      add(level, schema, { id: `${kind.split(':')[1]}_${at}`, type: kind })
    for (const [i, position] of [
      [1, 0, 3],
      [3.9, 0, 5],
    ].entries())
      add(level, ItemNode, {
        ...boxItem,
        id: `item_${at}${i}`,
        position,
      })
  }
  const [ground, upper] = nodes.filter(({ type }) => type === 'level')
  const stair = add(ground!, StairNode, { id: 'stair_a', position: [5.5, 0, 1] })
  add(stair, StairSegmentNode, { id: 'sseg_a', width: 1, length: 2.8, height: 3 })
  const roof = add(upper!, RoofNode, { id: 'roof_a', position: [4, 3, 3] })
  add(roof, RoofSegmentNode, { id: 'rseg_a', width: 8.6, depth: 6.6 })
  for (const node of nodes)
    if (['wall_i0', 'door_0', 'column_0'].includes(node.id))
      node.slots = Object.fromEntries(slotsOf(node).map((slot) => [slot, `scene:${PAINT}`]))
  return {
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    materials: {
      [PAINT]: { id: PAINT, name: 'Paint', material: { properties: { color: '#aa2222' } } },
    },
  }
}

const boxItem = { asset: { ...boxAsset, src: '/box.glb' } }

installMountedScene()

/** One edit a person or a peer could make, on whatever the scene holds. */
type Edit = [name: string, run: () => void, peer?: () => void]
function edit(next: () => number): Edit {
  const { getState } = useScene
  const nodes = getState().nodes as Record<string, Row>
  const pick = <T,>(all: readonly T[]) => all[Math.floor(next() * all.length)]!
  const by = () => (Math.floor(next() * 31) - 15) / 10
  const update = (row: Row, fields: Row): Edit => {
    const change = { id: row.id as AnyNodeId, data: fields as Partial<AnyNode> }
    return [
      `${row.id} ${JSON.stringify(fields)}`,
      () => getState().updateNodes([change]),
      () =>
        void applySceneOperationPatch({
          nodeUpdates: [{ ...change, removeFields: [] }],
          materialChanges: [],
          nodeCreates: [],
          nodeDeletes: [],
        }),
    ]
  }
  const remove = (row: Row): Edit => [
    `delete ${row.id}`,
    () => getState().deleteNodes([row.id as AnyNodeId]),
  ]
  const chance = next()
  if (chance < 0.14) return ['undo', () => useScene.temporal.getState().undo()]
  if (chance < 0.18) return ['redo', () => useScene.temporal.getState().redo()]
  const kinds = [...new Set(Object.values(nodes).map(({ type }) => type as string))]
  // Structure first: it is what other parts are made from.
  const structure = kinds.filter((kind) => ['wall', 'slab', 'door', 'window'].includes(kind))
  const kind = pick(next() < 0.65 && structure.length ? structure : kinds)
  const row = pick(Object.values(nodes).filter(({ type }) => type === kind))
  if (chance < 0.22 && !['site', 'building', 'level'].includes(kind)) return remove(row)
  if (chance < 0.26) return update(row, { visible: row.visible === false })
  if (chance < 0.29) return update(row, { name: `Part ${Math.floor(next() * 100)}` })
  if (chance < 0.32) return update(row, { slots: { [pick(slotsOf(row))]: pick(FINISHES) } })
  if (chance < 0.36)
    return repaint(
      `#${Math.floor(next() * 0xffffff)
        .toString(16)
        .padStart(6, '0')}`,
    )
  if (chance < 0.4) return look(pick(LOOKS))
  if (kind === 'item' && next() < 0.3)
    return update(row, { asset: { ...row.asset, src: `/late-${Math.floor(next() * 1000)}.glb` } })
  const move = [by(), by()]
  if (kind === 'wall') {
    const shifted = (at: At) => [at[0] + move[0]!, at[1] + move[1]!]
    return update(
      row,
      pick([
        { start: shifted(row.start), end: shifted(row.end) },
        { start: shifted(row.start), end: shifted(row.end) },
        { end: shifted(row.end) },
        { thickness: pick([0.1, 0.2, 0.35]) },
        { height: pick([2.2, 2.8, 3.4]) },
        { curveOffset: pick([0, 0.4]) },
      ]),
    )
  }
  if (kind === 'slab') {
    const corner = Math.floor(next() * row.polygon.length)
    const [x, z] = row.polygon[corner]
    return update(
      row,
      pick([
        { polygon: row.polygon.with(corner, [x + move[0]!, z + move[1]!]) },
        { polygon: row.polygon.map(([px, pz]: At) => [px + move[0]!, pz + move[1]!]) },
        { elevation: pick([-0.3, 0, 0.02, 0.15, 0.4]) },
        { thickness: pick([0.02, 0.2, 0.3]) },
        { floorHeight: pick([undefined, 0, 0.3, 0.6]) },
        { holes: next() < 0.5 ? [] : [hole(row.polygon)] },
      ]),
    )
  }
  if (kind === 'door' || kind === 'window')
    return update(
      row,
      pick([
        { position: [row.position[0] + move[0]! / 2, row.position[1], row.position[2]] },
        { width: pick([0.7, 0.9, 1.6]) },
        { height: pick([1, 1.4, 2.1]) },
      ]),
    )
  if (kind === 'level') return update(row, { height: pick([2.6, 3, 3.5]) })
  if (kind === 'roof-segment') return update(row, { width: pick([7, 8.6, 10]) })
  if (kind === 'stair-segment') return update(row, { length: pick([2, 2.8, 3.5]) })
  if (Array.isArray(row.position) && row.position.length === 3)
    return update(
      row,
      next() < 0.8 || typeof row.rotation === 'object'
        ? {
            position: [row.position[0] + move[0]!, row.position[1], row.position[2] + move[1]!],
          }
        : { rotation: next() * 6 },
    )
  return update(row, { name: `Part ${Math.floor(next() * 100)}` })
}

/** Everything that wears the material they share changes, and nothing else is written. */
const repaint = (color: string): Edit => [
  `repaint ${color}`,
  () =>
    useScene
      .getState()
      .updateSceneMaterial(PAINT, { material: { properties: { color } } } as never),
]

/** Which storeys are shown, and how: what stands on two of them is drawn in slices. */
const LOOKS = [
  ['stacked', 'level_0'],
  ['stacked', 'level_1'],
  ['solo', 'level_0'],
  ['solo', 'level_1'],
  ['exploded', 'level_0'],
] as const
const look = ([levelMode, levelId]: (typeof LOOKS)[number]): Edit => [
  `look ${levelMode} ${levelId}`,
  () => {
    useViewer.getState().setLevelMode(levelMode)
    if (useScene.document.get(levelId)) useViewer.getState().setSelection({ levelId })
  },
]

/** One part held somewhere else, or in another shape. Returns what lets go of it. */
function hold(next: () => number): [name: string, release: () => void] | undefined {
  const rows = Object.values(useScene.getState().nodes as Record<string, Row>)
  const row = rows.filter((node) => Array.isArray(node.position) || node.type === 'wall')[
    Math.floor(next() * rows.length)
  ]
  if (!row) return
  if (row.type === 'wall') {
    useLiveNodeOverrides.getState().set(row.id, { thickness: 0.4 })
    return [`hold ${row.id}`, () => useLiveNodeOverrides.getState().clear(row.id)]
  }
  const [x, y, z] = row.position
  useLiveTransforms.getState().set(row.id, { position: [x + 1, y, z + 0.5], rotation: 0.4 })
  return [`hold ${row.id}`, () => useLiveTransforms.getState().clear(row.id)]
}

/** A small square round the middle of an outline. */
function hole(polygon: At[]): At[] {
  const [x, z] = [0, 1].map((i) => polygon.reduce((sum, at) => sum + at[i]!, 0) / polygon.length)
  return [
    [x! - 0.4, z! - 0.4],
    [x! + 0.4, z! - 0.4],
    [x! + 0.4, z! + 0.4],
    [x! - 0.4, z! + 0.4],
  ]
}

/** A wall's cutaway film is made anew once nothing wore it: another object, with the same look. */
const looksAs = (left: Row = {}, whole: Row = {}) =>
  left === whole ||
  [...new Set([...Object.keys(left), ...Object.keys(whole)])].every(
    (key) => /^(uuid|version|_listeners)$|Node$/.test(key) || Bun.deepEquals(left[key], whole[key]),
  )

/** The scene drawn by the compiler, worked on as the frames of a running viewer work on it. */
async function open(scene: Scene) {
  const { document } = useScene
  for (const definition of plugins) registerNode(definition)
  const late: (() => void)[] = []
  const load = ItemGLTFLoader.prototype.load
  ItemGLTFLoader.prototype.load = function (url, ...rest) {
    const run = () => load.call(this, url, ...rest)
    if (url.includes('late')) late.push(run)
    else run()
  }
  Object.assign(window, { location: { search: '' } })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const view = await mountCompiler(
    <>
      <SceneSystems />
      <RegisteredSystems />
    </>,
  )
  const frame = () =>
    act(async () => {
      const flushed = view.engine.documentCompiler!.flush()
      await yieldTask()
      // A model arrives after what asked for it was put off.
      for (const run of late.splice(0)) run()
      await flushed
    })
  const settle = async () => {
    for (let round = 0; round < 2; round++) {
      const started = Bun.nanoseconds()
      while (view.engine.documentCompiler!.pendingCount) {
        if (Bun.nanoseconds() - started > 20e9)
          throw Error(
            `The compiler is never done: ${JSON.stringify(view.engine.documentCompiler!.census())}`,
          )
        await frame()
      }
      // The systems and the levels take their frame too; what they ask for is built next.
      await view.settle()
    }
  }
  const { compiler } = view.engine
  const drawn = () => {
    const result = new Map<string, unknown[]>()
    for (const [id, keys] of compiler.identity.nodes)
      result.set(
        id,
        [...keys].sort().map((key) => {
          const { primitive: p } = compiler.identity.slots.get(key)!
          const numbers = (matrix = p.matrix) =>
            matrix.elements.map((value) => Math.round(value * 1e6) / 1e6 + 0).join()
          return {
            key: key.replaceAll('\0', '|'),
            shape: p.geometryHash,
            at: numbers(),
            frame: p.frame && numbers(p.frame),
            cell: p.cellAnchor && numbers(p.cellAnchor),
            storey: `${p.storeyId} ${p.baseStoreyId}`,
            parent: p.parentId,
            shown: `${p.nodeVisible} ${p.part.visible} ${p.pickOnly} ${p.swingOpen}`,
            hit: p.pickVolume && [p.pickVolume.box.min.toArray(), p.pickVolume.box.max.toArray()],
            materials: [p.material, p.alternateMaterial],
          }
        }),
      )
    return {
      result,
      islands: [...compiler.islandNodes].sort(),
      empty: [...compiler.emptyNodes].sort(),
    }
  }
  const roots = Object.values(scene.nodes)
    .filter((node) => !node.parentId || !scene.nodes[node.parentId])
    .map((node) => node.id)
  await act(() =>
    loadSceneProgressively(document, {
      ...scene,
      nodes: scene.nodes as Record<string, AnyNode>,
      rootNodeIds: (scene.rootNodeIds as AnyNodeId[]) ?? roots,
    } as Parameters<typeof loadSceneProgressively>[1]),
  )
  const stops = [initSpatialGridSync(), detectRooms()]
  await settle()
  useScene.temporal.getState().clear()
  /** What is drawn is what building all of it again draws, and nothing waits to be built. */
  const same = async () => {
    const waiting = [...useScene.getState().dirtyNodes].filter((id) =>
      compiler.identity.nodes.has(id),
    )
    const after = drawn()
    view.engine.documentCompiler!.invalidateAll()
    await settle()
    const whole = drawn()
    expect(after.islands).toEqual(whole.islands)
    expect(after.empty).toEqual(whole.empty)
    expect([...after.result.keys()].sort()).toEqual([...whole.result.keys()].sort())
    for (const [id, parts] of whole.result) {
      const left = after.result.get(id) as Row[]
      const other = (parts as Row[]).flatMap((part, i) =>
        Object.keys(part)
          .filter((key) => key !== 'materials' && !Bun.deepEquals(left[i]?.[key], part[key]))
          .map((key) => `${key} is ${left[i]?.[key]}, not ${part[key]}`),
      )
      if (left.length !== parts.length || other.length)
        throw Error(
          `${id} drawn in ${left.length} of ${parts.length} parts: ${[...new Set(other)].join('; ')}`,
        )
      for (const [i, part] of (parts as Row[]).entries())
        for (const [j, material] of part.materials.entries())
          if (!looksAs(left[i]!.materials[j], material))
            throw Error(`${id} is drawn in a material it no longer has`)
    }
    expect(waiting).toEqual([])
  }
  const close = async () => {
    for (const end of stops) end()
    ItemGLTFLoader.prototype.load = load
    await view.renderer.unmount()
  }
  return { view, compiler, frame, settle, same, close }
}

async function check(scene: Scene, seed: number, count: Record<string, number>) {
  const next = generator(seed)
  const { document } = useScene
  const { frame, settle, same, close } = await open(scene)
  const done: string[] = []
  try {
    for (let turn = 0; turn < EDITS; turn++) {
      const steps = next() < 0.2 ? 2 : 1
      const peer = next() < 0.2
      let held: ReturnType<typeof hold>
      if (next() < 0.15)
        await act(async () => {
          held = hold(next)
        })
      if (held) {
        done.push(held[0])
        count.hold = (count.hold ?? 0) + 1
        await settle()
      }
      for (let step = 0; step < steps; step++) {
        const [name, run, asPeer] = edit(next)
        const own = !peer || !asPeer
        const before = document.revision()
        try {
          await act(async () => (own ? run() : asPeer()))
        } catch {
          // The scene refuses it, as it does a person.
        }
        const wrote = document.revision() !== before || name.startsWith('look')
        done.push(`${own ? '' : 'peer '}${name}${wrote ? '' : ' (refused)'}`)
        const kind = `${own ? '' : 'peer '}${/^(undo|redo|delete|repaint|look)/.exec(name)?.[0] ?? name.split('_')[0]}`
        count[wrote ? kind : 'refused'] = (count[wrote ? kind : 'refused'] ?? 0) + 1
        // Sometimes the next edit comes while the last one is being built.
        if (steps > 1 && next() < 0.5) await frame()
      }
      if (held) {
        if (next() < 0.5) await settle()
        await act(async () => held![1]())
        done.push('let go')
      }
      await settle()
      await same()
    }
  } catch (error) {
    throw Error(`seed ${seed}\n${done.join('\n')}`, { cause: error })
  } finally {
    await close()
  }
}

const saved = process.env.EDIT_SCENES
if (saved)
  test('saved scenes', async () => {
    const count: Record<string, number> = {}
    const [part, parts] = (process.env.EDIT_PART ?? '1/1').split('/').map(Number)
    let failed = 0
    for (const [at, line] of readFileSync(saved, 'utf8').split('\n').entries()) {
      if (!line || at % parts! !== part! - 1) continue
      const row = JSON.parse(line)
      // Counts only: a saved scene is somebody's.
      try {
        await check(row.data ?? row, at + 1, count)
        count.scenes = (count.scenes ?? 0) + 1
      } catch (error) {
        failed++
        const cause = (error as Error).cause as Error | undefined
        console.log(`scene ${at}:`, String(cause?.message).slice(0, 300))
      }
    }
    console.log(JSON.stringify({ ...count, failed }))
    expect(failed).toBe(0)
  }, 3_600_000)
else
  for (const seed of SEEDS)
    test(`a house edited at random, seed ${seed}`, async () => {
      await check(house(), seed, {})
    }, 60_000)

const cases: [string, (scene: Awaited<ReturnType<typeof open>>) => Promise<void> | void][] = [
  ['a material that a wall and its door share is repainted', () => repaint('#22aa22')[1]()],
  [
    'a storey a plugin reads without telling, or tells in one record, is made higher',
    () => useScene.getState().updateNodes([{ id: 'level_0', data: { height: 4 } }]),
  ],
  [
    'a storey is edited so that the plugin may no longer be drawn',
    async ({ settle, compiler }) => {
      const drawn = () =>
        [...compiler.identity.nodes.keys()].filter((id) => /^(post|rail)_/.test(id)).length
      const before = drawn()
      expect(before).toBeGreaterThan(0)
      useScene.getState().updateNodes([{ id: 'level_0', data: { metadata: { closed: true } } }])
      await settle()
      expect(drawn()).toBeLessThan(before)
    },
  ],
  [
    'a floor is raised by the height of its top alone',
    () => useScene.getState().updateNodes([{ id: 'slab_base1', data: { floorHeight: 0.3 } }]),
  ],
  [
    'a floor two storeys up grows down through a void, onto a ceiling as tall',
    async ({ settle }) => {
      const { createNodes, deleteNodes, updateNodes } = useScene.getState()
      const level = LevelNode.parse({ id: 'level_2', level: 2, height: 3, parentId: 'building_a' })
      const slab = SlabNode.parse({
        id: 'slab_top',
        polygon: [
          [0, 0],
          [8, 0],
          [8, 6],
          [0, 6],
        ],
        elevation: 0,
        thickness: 0.1,
        parentId: level.id,
      })
      createNodes([
        { node: level, parentId: 'building_a' },
        { node: slab, parentId: level.id },
      ])
      // The storey between them has no floor.
      deleteNodes(
        useScene.document.query({ type: 'slab', parentId: 'level_1' }).map(({ id }) => id),
      )
      updateNodes([{ id: 'ceiling_01', data: { height: 5.85 } }])
      await settle()
      updateNodes([{ id: slab.id, data: { thickness: 0.6 } }])
    },
  ],
  [
    'a part is held while its storey is made higher, and let go',
    async ({ settle }) => {
      useLiveTransforms.getState().set('column_1', { position: [5, 0, 3], rotation: 0 })
      await settle()
      useScene.getState().updateNodes([{ id: 'level_0', data: { height: 4 } }])
      await settle()
      useLiveTransforms.getState().clear('column_1')
    },
  ],
]
if (!saved)
  test.each(cases)(
    '%s',
    async (_, run) => {
      const scene = await open(house())
      try {
        // Every kind is drawn by the compiler, or its edits would prove nothing.
        expect([...scene.compiler.islandNodes]).toEqual([])
        await run(scene)
        await scene.settle()
        await scene.same()
      } finally {
        await scene.close()
      }
    },
    60_000,
  )
