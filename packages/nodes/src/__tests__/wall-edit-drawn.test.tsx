import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createZoneDivisionContext,
  DoorNode,
  GeometryArtifactManifest,
  ItemNode,
  initializeWallLayout,
  nodeRegistry,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { ProceduralItemNode } from '@pascal-app/core/procedural-items'
import { RenderCompiler, type ViewerEngine } from '@pascal-app/viewer/engine'
import { act } from '@react-three/test-renderer'
import type { ReactNode } from 'react'
import {
  Box3,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  PlaneGeometry,
  Vector3,
} from 'three'
import { HandleDrafts3D } from '../../../editor/src/components/editor/handles/handle-readout'
import {
  commitRoomPush,
  endRoomPushPreview,
  previewRoomPush,
  roomPushHandles,
} from '../../../editor/src/lib/room-handle-drag'
import { CompilerBridge } from '../../../viewer/dist/components/viewer/compiler-bridge'
import { ViewerEngineContext } from '../../../viewer/dist/components/viewer/viewer-island'
import { DocumentCompiler } from '../../../viewer/dist/engine/compiler/document-compiler'
import { prepareScripts, scriptPlaces } from '../../../viewer/dist/systems/wall/script-inputs'
import { type ScriptSurface, scriptGeometry } from '../wall/script-geometry'
import { type DrawnView, openView, storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'
import { boxRecipe, LevelScene, SceneSystems } from './harness'

// One wall runs along three rooms. Pushing the edge of one splits it, bridges it back and hands
// openings over to walls that are not there yet. What is drawn meanwhile is what the release draws.

let view: DrawnView | null = null
let stop = () => {}
/** Builds as the page does, by itself; else only when asked to settle. */
let byItself = false
afterEach(async () => {
  byItself = false
  endRoomPushPreview()
  await view?.close()
  view = null
  stop()
  useLiveNodeOverrides.getState().clearAll()
})
installEditorScene()

const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const wall = (id: string, start: [number, number], end: [number, number]) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end })
const inWest = { parentId: 'wall_west', wallId: 'wall_west' }

/** Three rooms in a row, each with paint of its own and an opening in the wall they share. */
function seedRooms() {
  storey([], '3d')
  stop = detectRooms()
  const walls = [
    wall('west', [0, 0], [0, 12]),
    wall('north', [0, 12], [6, 12]),
    wall('east', [6, 12], [6, 0]),
    wall('south', [6, 0], [0, 0]),
    wall('p1', [0, 4], [6, 4]),
    wall('p2', [0, 8], [6, 8]),
  ]
  const openings = [
    WindowNode.parse({ id: 'window_a', ...inWest, position: [2, 1.5, 0] }),
    DoorNode.parse({ id: 'door_b', ...inWest, position: [6, 1.05, 0] }),
    WindowNode.parse({ id: 'window_c', ...inWest, position: [10, 1.5, 0] }),
  ]
  initializeWallLayout([...walls, ...openings])
  useScene.getState().applyNodeChanges({
    create: [
      ...walls.map((node) => ({ node, parentId: level.id as AnyNodeId })),
      ...openings.map((node) => ({ node, parentId: 'wall_west' as AnyNodeId })),
    ],
  })
  const paints = ['library:paint-red', 'library:paint-green', 'library:paint-blue']
  for (const zone of Object.values(nodes()).filter(({ type }) => type === 'zone'))
    useScene.getState().updateNode(zone.id, { wallMaterial: paints.shift() } as Partial<AnyNode>)
}

async function openCompiled(mounted?: ReactNode) {
  const compiledRoot = new Group()
  const compiler = new RenderCompiler(compiledRoot)
  let compile: DocumentCompiler | undefined
  const engine = {
    compiler,
    compiledRoot,
    camera: new PerspectiveCamera(),
    requestFrame() {},
    onFrame: () => () => {},
    invalidateShadows() {},
    compileDocument(...[document, adapter]: Parameters<ViewerEngine['compileDocument']>) {
      compile = new DocumentCompiler(compiler, document, {
        ...adapter,
        continueOnTasks: () => byItself,
      })
      Object.assign(engine, { documentCompiler: compile })
      return () => compile!.dispose()
    },
  } as unknown as ViewerEngine
  view = await openView('3d', {
    also: (
      <>
        <CompilerBridge engine={engine} />
        <HandleDrafts3D />
        <ViewerEngineContext.Provider value={engine}>{mounted}</ViewerEngineContext.Provider>
      </>
    ),
  })
  return {
    settle: () => act(() => compile!.settle(async () => {})),
    /** Everything seen, by what it is, how it is finished and where: not by whose id it has. */
    drawn: () => {
      const seen: string[] = []
      for (const [id, keys] of compiler.identity.nodes)
        for (const key of keys) {
          const { part, matrix: built } = compiler.identity.slots.get(key)!.primitive
          const matrix = compiler.previews.get(key) ?? built
          if (part.visible === false || part.metadata?.shadowOnly) continue
          const box = new Box3()
          const at = new Vector3()
          for (let i = 0; i < part.positions.length; i += 3)
            box.expandByPoint(
              at.fromArray(part.positions as never, i).applyMatrix4(matrix ?? new Matrix4()),
            )
          const round = (v: Vector3) => v.toArray().map((n) => Math.round(n * 100) / 100 + 0)
          seen.push(
            [
              id.split('_')[0],
              part.materialSlot,
              part.positions.length,
              round(box.min),
              round(box.max),
            ].join(' '),
          )
        }
      let ghosts = 0
      sceneRegistry.nodes.get(level.id)!.traverseVisible((one) => {
        if ((one as Mesh).isMesh) ghosts++
      })
      return { seen: seen.sort(), ghosts }
    },
  }
}

const arrow = (wallId: string, here: (at: number) => boolean) =>
  Object.values(nodes())
    .filter(({ type }) => type === 'zone')
    .flatMap(({ id }) =>
      roomPushHandles(nodes(), createZoneDivisionContext(nodes() as never, id).face!.spans),
    )
    .find((one) => one.wallId === wallId && here(one.position[1]))!

const edges: Record<string, [string, (at: number) => boolean]> = {
  'a whole wall': ['wall_south', () => true],
  'a wall cut at one end': ['wall_west', (z) => z < 4],
  'a wall cut at both ends': ['wall_west', (z) => z > 4 && z < 8],
}

for (const [name, [wallId, here]] of Object.entries(edges))
  for (const [way, distance] of [
    ['out', 2.5],
    ['in', -1.5],
  ] as const)
    test(`${name} pushed ${way} is drawn as it is released`, async () => {
      seedRooms()
      const { settle, drawn } = await openCompiled()
      await settle()
      const before = drawn()
      const handle = arrow(wallId, here)

      // Nothing of a drag that is given up stays.
      await act(async () => void previewRoomPush(handle, handle.outward, distance / 2))
      await settle()
      const given = drawn()
      await act(async () => endRoomPushPreview())
      // It goes back in one piece, once that is built.
      expect(drawn()).toEqual(given)
      await settle()
      expect(drawn()).toEqual(before)

      for (const step of [distance / 2, distance]) {
        await act(async () => void previewRoomPush(handle, handle.outward, step))
        await settle()
      }
      const held = drawn()
      const stored = nodes()
      await act(async () => void commitRoomPush(handle, handle.outward, distance))
      expect(nodes()).not.toBe(stored)
      // Until it is built, what was held stays.
      expect(drawn()).toEqual(held)
      await settle()
      expect(held).toEqual(drawn())
      await act(async () => useScene.temporal.getState().undo())
      await settle()
      expect(drawn()).toEqual(before)
    })

/** Runs with one sheet for a finish, `from`-`to` along the wall in the build's own frame. */
async function withSheet(
  [from, to]: [number, number],
  extent: { u0?: number; u1?: number; toHeight?: number },
  run: (view: Awaited<ReturnType<typeof openCompiled>> & { sheets(): number[][] }) => Promise<void>,
) {
  const sheet = new Mesh(
    new PlaneGeometry(to - from, 2.4).translate((from + to) / 2, 1.2, 0.005),
    new MeshStandardMaterial(),
  )
  const hooks = (nodeRegistry.get('wall')!.compiledGeometry as { wall: Record<string, unknown> })
    .wall
  const { readScriptAsset } = hooks
  hooks.readScriptAsset = () => ({ scene: new Group().add(sheet.clone()), animations: [] })
  try {
    const manifest = GeometryArtifactManifest.parse({
      bounds: { min: [from, 0, 0], max: [to, 2.4, 0.005] },
      triangles: 2,
    })
    const hash = 'a'.repeat(64)
    const finish = { kind: 'script', script: hash, artifact: hash, manifest, inputs: 'whole' }
    useScene
      .getState()
      .updateNode(
        'wall_west' as AnyNodeId,
        { finishScripts: { a: { ...finish, ...extent } } } as Partial<AnyNode>,
      )
    useScene.temporal.getState().clear()
    const view = await openCompiled()
    await view.settle()
    await run({
      ...view,
      /** Of each piece of it that is seen: x, and from where to where along the wall. */
      sheets: () =>
        view.drawn().seen.flatMap((line) => {
          if (!line.includes('script:')) return []
          const [at, , low, , , high] = line.split(' ').slice(3).join(' ').split(/[ ,]/).map(Number)
          return [[at!, low!, high!]]
        }),
    })
  } finally {
    hooks.readScriptAsset = readScriptAsset
  }
}

/** Pushes the first room's edge out, and gives what is drawn held, written, reloaded and undone. */
async function pushed<T>(settle: () => Promise<unknown>, read: () => T) {
  const handle = arrow('wall_west', (z) => z < 4)
  await act(async () => expect(previewRoomPush(handle, handle.outward, 2.5).refused).toBe(false))
  await settle()
  const held = read()
  await act(async () => void commitRoomPush(handle, handle.outward, 2.5))
  await settle()
  const written = read()
  const { nodes: saved, rootNodeIds } = useScene.getState()
  expect(JSON.stringify(saved)).not.toContain('finishFrom')
  await act(async () => useScene.temporal.getState().undo())
  await settle()
  const undone = read()
  await act(async () =>
    useScene.getState().setScene(JSON.parse(JSON.stringify(saved)), rootNodeIds),
  )
  await settle()
  return { held, written, undone, reloaded: read() }
}

test('a scripted finish stays where it was built, on the stretch each piece has of it', async () => {
  seedRooms()
  // One sheet from end to end of the face, built when the wall was whole.
  await withSheet([0.05, 11.95], {}, async ({ settle, sheets, drawn }) => {
    const whole = sheets()
    expect(whole).toHaveLength(1)
    const x = whole[0]![0]!
    const handle = arrow('wall_west', (z) => z < 4)
    await act(async () => void previewRoomPush(handle, handle.outward, 2.5))
    await settle()
    expect(sheets()).toContainEqual([x, 4.05, 11.95])
    expect(sheets()).toContainEqual([x - 2.5, 0.05, 4.05])
    // The wall between them wears it too, from end to end of its face.
    const across = drawn().seen.filter((line) => /script:.* -2\.45,\S*,3\.9\d /.test(line))
    expect(across.map((line) => line.split(' ').at(-1))).toEqual(['0.05,2.45,3.94'])
    await act(async () => endRoomPushPreview())
    await settle()
    expect(sheets()).toEqual(whole)
    const { held, written, undone, reloaded } = await pushed(settle, sheets)
    // Written, it starts where its wall does until it runs again, and goes to the end of the face.
    const end = (to: number) => held.map((one) => (one[2] === 11.95 ? [one[0], one[1], to] : one))
    expect(written).toEqual(end(12.05))
    expect(reloaded).toEqual(written)
    expect(undone).toEqual(whole)
  })
})

test('each step of a push is drawn whole as soon as it is told, finish and openings too', async () => {
  seedRooms()
  const { Worker } = globalThis
  const { now } = performance
  const at = now.call(performance)
  try {
    // The load says what a build takes: next to nothing, on any machine.
    performance.now = () => at + (now.call(performance) - at) / 100
    Object.assign(globalThis, { Worker: undefined })
    await withSheet([0.05, 11.95], {}, async ({ settle, drawn }) => {
      Object.assign(globalThis, { Worker })
      byItself = true
      const handle = arrow('wall_west', (z) => z < 4)
      // It goes over the place it came from, where nothing of it is moved any more.
      for (const distance of [1, 2.5, 0, 1.5]) {
        await act(async () => {
          previewRoomPush(handle, handle.outward, distance)
          for (let i = 0; i < 50; i++) await Promise.resolve()
        })
        const { seen } = drawn()
        await settle()
        expect(seen).toEqual(drawn().seen)
      }
    })
  } finally {
    performance.now = now
    Object.assign(globalThis, { Worker })
  }
})

test('a finish is drawn from the start of its wall once no edit is in hand', async () => {
  seedRooms()
  await withSheet([0.05, 11.95], {}, async ({ settle, sheets }) => {
    const [[x]] = sheets() as [number[]]
    const push = arrow('wall_south', () => true)
    // The same build on a longer wall of another scene, still to run again there.
    const { nodes: saved, rootNodeIds } = useScene.getState()
    const other = JSON.parse(JSON.stringify(saved))
    for (const [id, end] of [
      ['wall_west', 'start'],
      ['wall_east', 'end'],
      ['wall_south', 'start'],
      ['wall_south', 'end'],
    ] as const)
      other[id][end][1] = -2.5
    // An edit that makes this wall as long, given up.
    await act(async () => expect(previewRoomPush(push, push.outward, 2.5).refused).toBe(false))
    await settle()
    expect(sheets()).toEqual([[x, 0.05, 11.95]])
    await act(async () => endRoomPushPreview())
    await settle()
    await act(async () => useScene.getState().setScene(other, rootNodeIds))
    await settle()
    expect(sheets()).toEqual([[x, -2.45, 9.45]])
  })
})

test('a finish does not keep what an earlier edit of its wall took off', async () => {
  seedRooms()
  useScene.getState().deleteNode('window_a' as AnyNodeId)
  await withSheet([0.05, 11.95], {}, async ({ settle, sheets }) => {
    const [[x]] = sheets() as [number[]]
    // The start of its wall goes 2.5 m in, and 1.5 m of that out again.
    for (const [by, from] of [
      [-2.5, 2.55],
      [1.5, 1.05],
    ] as const) {
      const push = arrow('wall_south', () => true)
      await act(async () => expect(previewRoomPush(push, push.outward, by).refused).toBe(false))
      await settle()
      await act(async () => void commitRoomPush(push, push.outward, by))
      await settle()
      expect(sheets()).toEqual([[x, from, 12.05]])
    }
  })
})

test('a finish that an opening takes up whole leaves its wall as it is', async () => {
  seedRooms()
  // All of it is where the door is.
  const extent = { u0: 5.8, u1: 6.2, toHeight: 2 }
  await withSheet([5.8, 6.2], extent, async ({ settle, sheets, drawn }) => {
    expect(sheets()).toEqual([])
    const finished = drawn().seen
    await act(async () =>
      useScene.getState().updateNode('wall_west' as AnyNodeId, { finishScripts: undefined }),
    )
    await settle()
    expect(finished).toEqual(drawn().seen)
  })
})

test('what hangs on a stretch that goes to an added wall is seen there all along', async () => {
  seedRooms()
  const hung = ItemNode.parse({
    id: 'item_picture',
    ...inWest,
    position: [8.5, 1.5, 0.1],
    asset: {
      id: 'picture',
      name: 'Picture',
      category: 'decor',
      src: '/picture.glb',
      dimensions: [0.6, 0.6, 0.05],
      attachTo: 'wall-side',
    },
  })
  const box = ProceduralItemNode.parse({
    id: 'procedural-item_box',
    ...inWest,
    position: [8.5, 1.8, 0.1],
    surfaceBinding: { target: 'wall_west', feature: 'a', u: 8.5, v: 1.8, pose: 'normal' },
    recipe: {
      ...boxRecipe,
      version: 2,
      mounting: { attachTo: 'wall-side', reference: 'plane' },
      surfaces: [
        {
          id: 'plane',
          label: 'Plane',
          position: [0, 0.1, -0.05],
          rotation: [-Math.PI / 2, 0, 0],
          size: [0.1, 0.1],
        },
      ],
    },
  })
  const onBox = ProceduralItemNode.parse({
    id: 'procedural-item_on_box',
    parentId: box.id,
    position: [0, 0.5, 0],
    recipe: boxRecipe,
  })
  useScene.getState().applyNodeChanges({
    create: [hung, box, onBox].map((node) => ({ node, parentId: node.parentId as AnyNodeId })),
  })
  useScene.temporal.getState().clear()
  const { settle } = await openCompiled(
    <>
      <LevelScene level={level} />
      <SceneSystems />
    </>,
  )
  // Where an item hangs is said in a frame.
  const shown = async () => {
    await settle()
    await view!.move([3, 2])
  }
  await shown()
  const where = () =>
    [hung.id, box.id, onBox.id].map((id) => {
      const one = sceneRegistry.nodes.get(id)
      if (!one) return `${id} is not there`
      for (let at: Object3D | null = one; at; at = at.parent)
        if (!at.visible) return `${id} is hidden`
      one.updateWorldMatrix(true, false)
      return new Vector3()
        .setFromMatrixPosition(one.matrixWorld)
        .toArray()
        .map((n) => Math.round(n * 100) / 100 + 0)
    })
  const before = where()
  expect(before.flat().filter((n) => typeof n !== 'number')).toEqual([])
  const seen = await pushed(shown, where)
  expect(seen).toEqual({ held: before, written: before, reloaded: before, undone: before })
})

test('a step of a push is told once, whole, and goes whole when someone else edits the wall', async () => {
  seedRooms()
  const { transient } = useScene.document
  const told: [number, boolean][] = []
  const unsubscribe = transient.subscribe(() => {
    const { added = {}, overrides = {} } = transient.proposed()
    told.push([Object.keys(added).length, 'wall_west' in overrides])
  })
  const handle = arrow('wall_west', (z) => z < 4)
  previewRoomPush(handle, handle.outward, 1)
  previewRoomPush(handle, handle.outward, 2)
  expect(told).toEqual([
    [2, true],
    [2, true],
  ])
  useScene.getState().updateNode('wall_west' as AnyNodeId, { name: 'Theirs' })
  expect(told.slice(2)).toEqual([[0, false]])
  previewRoomPush(handle, handle.outward, 1)
  endRoomPushPreview()
  expect(told.slice(3)).toEqual([
    [2, true],
    [0, false],
  ])
  unsubscribe()
})

test('a finish is read once for every step, and again when its geometry changes', async () => {
  const mesh = new Mesh(new PlaneGeometry(1, 2.4), new MeshStandardMaterial())
  const position = mesh.geometry.getAttribute('position')
  const { wall: hooks } = nodeRegistry.get('wall')!.compiledGeometry as {
    wall: Record<string, unknown>
  }
  const { readScriptAsset } = hooks
  hooks.readScriptAsset = async () => ({ scene: new Group().add(mesh), animations: [] })
  const hash = 'a'.repeat(64)
  const manifest = { bounds: { min: [0, 0, 0], max: [1, 2.4, 0.01] }, triangles: 2 }
  seedRooms()
  const step = async (length: number) => {
    const west = nodes().wall_west as WallNode
    const wall = WallNode.parse({
      ...west,
      end: [west.end[0], west.start[1] + length],
      finishScripts: {
        a: { kind: 'script', script: hash, artifact: hash, inputs: 'whole', manifest },
      },
    })
    const input: { scripts?: unknown[] } = {}
    await prepareScripts(
      wall,
      scriptPlaces(wall, { ...nodes(), [wall.id]: wall }),
      input,
      null,
      new Map(),
      new Matrix4(),
    )
    return input.scripts![0] as ScriptSurface
  }
  try {
    const first = await step(4)
    const whole = [...(first.positions as Float32Array)]
    expect(whole).toEqual([...position.array])
    // Worked on in its own copy: the next step sends the same.
    scriptGeometry({ node: { type: 'wall' }, detail: 'full' } as never, [first])
    const next = await step(5)
    for (const key of ['positions', 'normals', 'uv', 'indices'] as const)
      expect(next[key]).toBe(first[key]!)
    expect([...(next.positions as Float32Array)]).toEqual(whole)
    position.setX(0, 9)
    position.needsUpdate = true
    const changed = await step(5)
    expect(changed.positions[0]).toBe(9)
    expect(changed.uv).toBe(first.uv!)
  } finally {
    hooks.readScriptAsset = readScriptAsset
  }
})

test('two scripts that share their points are not taken for one another', () => {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0])
  const corners = (...indices: number[]) => {
    const surface = {
      ...{ key: 'script:a', name: 'a', slotId: 'a', positions, groups: [] },
      ...{ indices: new Uint32Array(indices), matrix: new Matrix4().toArray() },
    } as unknown as ScriptSurface
    const parts = scriptGeometry({ node: { type: 'wall' }, detail: 'full' } as never, [surface])
    return parts.parts.flatMap(({ positions, indices }) =>
      [...(indices ?? positions.keys())].map((at) => positions[at * 3 + 1]),
    )
  }
  const lower = corners(0, 1, 2)
  expect(corners(0, 2, 3)).not.toEqual(lower)
  expect(corners(0, 1, 2)).toEqual(lower)
})

test('a step builds the light walls itself and leaves a heavy one to a worker', async () => {
  seedRooms()
  const { Worker } = globalThis
  const { now } = performance
  const at = now.call(performance)
  const geometry = nodeRegistry.get('wall')!.compiledGeometry!
  const { build } = geometry
  let spent = 0
  const here: string[] = []
  try {
    performance.now = () => at + spent + (now.call(performance) - at) / 100
    geometry.build = (input) => {
      here.push(input.node.id)
      if (input.node.id === 'wall_west') spent += 250
      return build(input)
    }
    Object.assign(globalThis, { Worker: undefined })
    await withSheet([0.05, 11.95], {}, async () => {
      Object.assign(globalThis, { Worker })
      byItself = true
      here.length = 0
      const handle = arrow('wall_west', (z) => z < 4)
      await act(async () => {
        previewRoomPush(handle, handle.outward, 1)
        for (let i = 0; i < 50; i++) await Promise.resolve()
      })
      expect(here).toContain('wall_south')
      expect(here).not.toContain('wall_west')
    })
  } finally {
    geometry.build = build
    performance.now = now
    Object.assign(globalThis, { Worker })
  }
})

test('a finish put on a wall that was light is weighed anew before the next drag builds it', async () => {
  seedRooms()
  const { Worker } = globalThis
  const { now } = performance
  const at = now.call(performance)
  const geometry = nodeRegistry.get('wall')!.compiledGeometry!
  const { build } = geometry
  let spent = 0
  const here: string[] = []
  try {
    performance.now = () => at + spent + (now.call(performance) - at) / 100
    geometry.build = (input) => {
      const { scripts } = (input.deps as { workerInputs: { scripts?: unknown[] } }).workerInputs
      if (input.node.id === 'wall_west') here.push(scripts?.length ? 'finished' : 'bare')
      if (scripts?.length) spent += 250
      return build(input)
    }
    Object.assign(globalThis, { Worker: undefined })
    await withSheet([0.05, 11.95], {}, async ({ settle }) => {
      const finish = (nodes().wall_west as WallNode).finishScripts
      const wear = (finishScripts: WallNode['finishScripts']) =>
        act(async () =>
          useScene
            .getState()
            .updateNode('wall_west' as AnyNodeId, { finishScripts } as Partial<AnyNode>),
        )
      const step = (distance: number) =>
        act(async () => {
          const handle = arrow('wall_west', (z) => z < 4)
          previewRoomPush(handle, handle.outward, distance)
          for (let i = 0; i < 50; i++) await Promise.resolve()
        })
      await wear(undefined)
      await settle()
      byItself = true
      // Light by now, whatever it took before.
      for (let i = 1; i <= 8; i++) {
        await step(i / 4)
        await settle()
      }
      await act(async () => endRoomPushPreview())
      await settle()
      await wear(finish)
      await settle()
      expect(here.at(-1)).toBe('finished')
      Object.assign(globalThis, { Worker })
      here.length = 0
      await step(1)
      expect(here).toEqual([])
    })
  } finally {
    geometry.build = build
    performance.now = now
    Object.assign(globalThis, { Worker })
  }
})
