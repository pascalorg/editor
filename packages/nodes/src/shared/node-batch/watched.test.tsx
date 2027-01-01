/**
 * Plugin kinds that opt in with `batchable.watched`, on the two light kinds of a measured scene: 14
 * roadway lights of 36 meshes and 10 post lights of 14, every mesh with a material and a geometry
 * of its own, one translucent lens each, lamps on (13 emissive parts on a roadway light, the lens
 * of a post light). The sources are plain meshes registered by hand, as their renderers mount them.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  emitter,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import {
  acquireLod0Lock,
  flushAfterViewerFrame,
  lod0Locked,
  POOLED_LIGHT_LAYER,
  SCENE_LAYER,
  useViewer,
} from '@pascal-app/viewer'
import { RenderCompiler } from '@pascal-app/viewer/engine'
import { act, create } from '@react-three/test-renderer'
import {
  BoxGeometry,
  type BufferAttribute,
  Color,
  CylinderGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  SpotLight,
  Vector3,
} from 'three'
import { projectedBatchDraws } from './__tests__/projected-draws'
import { collectBatchCandidate } from './candidates'
import { getNodeBatchStats, NodeBatchSystem, resetNodeBatchState } from './system'
import { mergedMaterial } from './watched'

const ROADWAY = 'streetscape:street-light'
const POST = 'streetscape:pedestrian-post-light'

let now = 0
let undo: (() => void)[] = []
const mounted: Awaited<ReturnType<typeof create>>[] = []

beforeEach(() => {
  const window = Object.getOwnPropertyDescriptor(globalThis, 'window')
  globalThis.window = Object.assign(new EventTarget(), {
    location: { search: '' },
  }) as unknown as Window & typeof globalThis
  now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const viewer = useViewer.getState()
  const scene = useScene.getState()
  undo = [
    () => clock.mockRestore(),
    nodeRegistry._snapshot(),
    () => useViewer.setState(viewer, true),
    () => useScene.setState(scene, true),
    () => {
      if (window) Object.defineProperty(globalThis, 'window', window)
      else Reflect.deleteProperty(globalThis, 'window')
    },
  ]
  for (const kind of [ROADWAY, POST])
    nodeRegistry._register({
      kind,
      schemaVersion: 1,
      renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
      capabilities: { batchable: { scope: 'level', watched: true } },
    } as never)
  sceneRegistry.clear()
  useViewer.setState({
    externalSelectedIds: [],
    previewSelectedIds: [],
    hoveredId: null,
    selection: { ...viewer.selection, selectedIds: [], levelId: null },
  })
})

afterEach(async () => {
  for (const renderer of mounted.splice(0)) await renderer.unmount()
  resetNodeBatchState()
  sceneRegistry.clear()
  for (const step of undo) step()
})

type Look = { color: string; emissive?: string; transparent?: boolean; shadow?: boolean }
/** A light as its renderer mounts it: a group, and one mesh, geometry and material per part. */
function light(id: string, kind: string, x: number, looks: readonly [Look, number][], lamp = true) {
  const group = new Group()
  group.position.set(x, 0.05, 0)
  let part = 0
  for (const [look, count] of looks)
    for (let i = 0; i < count; i++) {
      const mesh = new Mesh(
        part % 2 ? new BoxGeometry(0.1, 0.1, 0.1) : new CylinderGeometry(0.05, 0.05, 0.4, 6),
        new MeshStandardMaterial({
          color: look.color,
          emissive: look.emissive ?? '#000000',
          emissiveIntensity: look.emissive ? 2.5 : 1,
          transparent: look.transparent === true,
          opacity: look.transparent ? 0.6 : 1,
          metalness: 0.6,
        }),
      )
      mesh.position.y = 0.2 * part++
      mesh.castShadow = mesh.receiveShadow = look.shadow !== false
      group.add(mesh)
    }
  if (lamp) group.add(new SpotLight('#ffe5b8', 1.8))
  sceneRegistry.nodes.set(id, group)
  sceneRegistry.byType[kind] ??= new Set()
  sceneRegistry.byType[kind].add(id)
  const node = { id, type: kind, parentId: 'level_test', visible: true, lightOn: lamp }
  return { group, node: node as unknown as AnyNode }
}

const roadway = (id: string, x: number, pole = '#eff0ed') =>
  light(id, ROADWAY, x, [
    [{ color: pole }, 9],
    [{ color: '#d9dcdc' }, 8],
    [{ color: '#737b84' }, 4],
    [{ color: '#20242a', shadow: false }, 2],
    [{ color: '#f4f0e6', emissive: '#ffe5b8', shadow: false }, 12],
    [{ color: '#ffe5b8', emissive: '#ffe5b8', transparent: true, shadow: false }, 1],
  ])
const post = (id: string, x: number) =>
  light(id, POST, x, [
    [{ color: '#e4d7ad' }, 7],
    [{ color: '#c9bd95' }, 4],
    [{ color: '#737b84' }, 2],
    [{ color: '#ffe2ad', emissive: '#ffe2ad', transparent: true, shadow: false }, 1],
  ])

async function scene(lights: { group: Group; node: AnyNode }[], extraNodes: AnyNode[] = []) {
  const level = LevelNode.parse({
    id: 'level_test',
    children: lights.map((entry) => entry.node.id),
    height: 3,
  })
  const root = new Group()
  for (const entry of lights) root.add(entry.group)
  sceneRegistry.nodes.set(level.id, root)
  sceneRegistry.byType.level!.add(level.id)
  const nodes: Record<string, AnyNode> = { [level.id]: level }
  for (const entry of [...lights.map((l) => l.node), ...extraNodes]) nodes[entry.id] = entry
  useScene.setState({ nodes: nodes as never, dirtyNodes: new Set() })
  const renderer = await create(<NodeBatchSystem />)
  mounted.push(renderer)
  const frame = () =>
    act(async () => {
      await renderer.advanceFrames(1, 1 / 60)
      flushAfterViewerFrame()
    })
  const settle = async () => {
    await frame()
    now += 181
    await frame()
  }
  const camera = new PerspectiveCamera(50, 1, 0.1, 5000)
  camera.position.set(60, 40, 200)
  camera.lookAt(60, 0, 0)
  const sources = () => {
    const out: Mesh[] = []
    for (const entry of lights)
      entry.group.traverse((child) => {
        if ((child as Mesh).isMesh) out.push(child as Mesh)
      })
    return out
  }
  return {
    root,
    frame,
    settle,
    sources,
    batches: () => root.children.filter((child) => child.name === 'item-batch'),
    /** What the frame submits: every source still on the scene layer, and every batch draw. */
    draws: () =>
      sources().filter((mesh) => mesh.layers.isEnabled(SCENE_LAYER)).length +
      projectedBatchDraws(root.children, camera).length,
  }
}
const drawsItself = (group: Group) =>
  group.children.filter((child) => (child as Mesh).isMesh && child.layers.isEnabled(SCENE_LAYER))
    .length

function burjLights() {
  return [
    ...Array.from({ length: 14 }, (_, i) => roadway(`street-light_${i}`, i * 8)),
    ...Array.from({ length: 10 }, (_, i) => post(`post-light_${i}`, i * 5 + 2)),
  ]
}

test('24 lights of 644 single-material parts draw as their looks, lenses apart: 644 draws become 31', async () => {
  const lights = burjLights()
  const view = await scene(lights)
  await view.frame()
  expect(view.sources()).toHaveLength(14 * 36 + 10 * 14)
  expect(new Set(view.sources().map((mesh) => mesh.material)).size).toBe(644)
  expect(view.draws()).toBe(644)

  await view.settle()
  // Five opaque looks of a roadway light and three of a post light, one shared: seven batches.
  // The 24 translucent lenses keep their own draw and their place in the blend order.
  expect(view.batches()).toHaveLength(7)
  expect(view.draws()).toBe(31)
  expect(view.draws()).toBeLessThan(800)
  const lenses = view.sources().filter((mesh) => mesh.layers.isEnabled(SCENE_LAYER))
  expect(lenses).toHaveLength(24)
  expect(lenses.every((mesh) => (mesh.material as MeshStandardMaterial).transparent)).toBe(true)

  // A batch owns its material: no source's instance, so a source can unmount or repaint alone.
  const owned = view.batches().map((batch) => (batch as Mesh).material)
  expect(view.sources().some((mesh) => owned.includes(mesh.material as never))).toBe(false)
  // The lamps stay with their lights.
  expect(lights[0]!.group.children.some((child) => (child as SpotLight).isSpotLight)).toBe(true)

  // Picking reads the mounted source, never the batch.
  view.root.updateMatrixWorld(true)
  const part = lights[3]!.group.children[0] as Mesh
  const ray = new Raycaster(
    part.getWorldPosition(new Vector3()).add(new Vector3(0, 0, 5)),
    new Vector3(0, 0, -1),
  )
  ray.layers.enableAll()
  const hits = ray.intersectObject(view.root, true)
  expect(hits[0]?.object).toBe(part)
  expect(hits.some((hit) => hit.object.name === 'item-batch')).toBe(false)
})

test('an export lock gives every part back before it resolves, and the lights rejoin after it', async () => {
  const view = await scene(burjLights())
  await view.settle()
  expect(view.draws()).toBe(31)
  const lock = acquireLod0Lock()
  // Synchronous: the export clones the scene as soon as the lock is granted.
  expect(lod0Locked()).toBe(true)
  expect(view.sources().every((mesh) => mesh.layers.isEnabled(SCENE_LAYER))).toBe(true)
  expect(view.batches()).toHaveLength(0)
  const release = await lock
  await view.settle()
  expect(view.batches()).toHaveLength(0)
  release()
  await view.settle()
  expect(view.draws()).toBe(31)
})

test('a routine look keeps the light batches, a full capture stands them down', async () => {
  const view = await scene(burjLights())
  await view.settle()
  emitter.emit('thumbnail:before-capture', { preserveLod: true })
  expect(view.draws()).toBe(31)
  emitter.emit('thumbnail:before-capture', undefined)
  expect(view.draws()).toBe(644)
})

test('a selected or hovered light draws itself and rejoins when let go', async () => {
  const lights = burjLights()
  const view = await scene(lights)
  await view.settle()
  const selection = useViewer.getState().selection
  useViewer.setState({ selection: { ...selection, selectedIds: ['street-light_2'] as never } })
  await view.frame()
  expect(drawsItself(lights[2]!.group)).toBe(36)
  expect(drawsItself(lights[3]!.group)).toBe(1)
  useViewer.setState({ selection: { ...selection, selectedIds: [] }, hoveredId: 'post-light_1' })
  await view.settle()
  expect(drawsItself(lights[2]!.group)).toBe(1)
  expect(drawsItself(lights[15]!.group)).toBe(14)
  useViewer.setState({ hoveredId: null })
  await view.settle()
  expect(view.draws()).toBe(31)
})

test('a light moved with no edit of its own (its road moved) leaves the batch at once and rejoins where it stands', async () => {
  const lights = burjLights()
  const view = await scene(lights)
  await view.settle()
  const moved = lights[5]!.group
  moved.position.x += 3
  await view.frame()
  expect(drawsItself(moved)).toBe(36)
  expect(drawsItself(lights[6]!.group)).toBe(1)
  await view.settle()
  expect(drawsItself(moved)).toBe(1)
  expect(view.draws()).toBe(31)
  const candidate = collectBatchCandidate('street-light_5', { ignoreBatchedHold: true })!
  expect(candidate.entries[0]!.matrixInLevel.elements[12]).toBe(5 * 8 + 3)
})

test('an edited light leaves the batch before its renderer has redrawn it, and rejoins under its new look', async () => {
  const lights = burjLights()
  const view = await scene(lights)
  await view.settle()
  const { group, node } = lights[1]!
  // The store holds the edit; the mounted parts are still the old ones.
  useScene.setState({
    nodes: { ...useScene.getState().nodes, [node.id]: { ...node, lightOn: false } } as never,
  })
  await view.frame()
  expect(drawsItself(group)).toBe(36)
  // The renderer repaints its own materials in place: lamp off.
  for (const child of group.children) {
    const material = (child as Mesh).material as MeshStandardMaterial | undefined
    if (material?.emissive?.getHex()) material.emissive.set('#000000')
  }
  await view.settle()
  // Its twelve dark optic cells are a look of their own: one more batch, no part lost.
  expect(view.batches()).toHaveLength(8)
  expect(drawsItself(group)).toBe(1)
  expect(view.draws()).toBe(32)
})

test('a part repainted or moved with no edit at all is found, and a light that keeps moving is left alone', async () => {
  const lights = burjLights()
  const view = await scene(lights)
  await view.settle()
  await view.frame()
  await view.frame()

  // Found when its turn comes: every light is read once in as many frames as there are lights.
  const repainted = lights[20]!.group
  ;((repainted.children[0] as Mesh).material as MeshStandardMaterial).color.set('#ff0000')
  for (let i = 0; i < lights.length && drawsItself(repainted) === 1; i++) await view.frame()
  expect(drawsItself(repainted)).toBe(14)
  await view.settle()

  // A light that turns every frame: released each time it rejoins, then no longer offered.
  const spinning = lights[0]!.group
  for (let i = 0; i < 40; i++) {
    spinning.rotation.y += 0.1
    now += 60
    await view.frame()
  }
  expect(drawsItself(spinning)).toBe(36)
  now += 5000
  await view.settle()
  await view.settle()
  expect(drawsItself(spinning)).toBe(36)
  expect(drawsItself(lights[1]!.group)).toBe(1)

  // A road nudged again and again, as fast as a hand taps a key, moves its lights each time:
  // edits are not motion, and the lights still rejoin.
  const nudged = lights[7]!.group
  for (let i = 0; i < 8; i++) {
    now += 120
    nudged.position.x += 0.1
    await view.frame()
    expect(drawsItself(nudged)).toBe(36)
    now += 200
    await view.frame()
    now += 200
    await view.frame()
    expect(drawsItself(nudged)).toBe(1)
  }

  // A part that turns slowly, a step every second: found six times, then left alone too.
  const slow = lights[9]!.group
  for (let i = 0; i < 12; i++) {
    ;(slow.children[3] as Mesh).rotation.y += 0.1
    slow.updateMatrixWorld(true)
    for (let f = 0; f < lights.length + 4; f++) {
      now += 40
      await view.frame()
    }
  }
  now += 5000
  await view.settle()
  await view.settle()
  expect(drawsItself(slow)).toBe(36)
  expect(drawsItself(lights[10]!.group)).toBe(1)
})

test('a part switched to a material array, or left with none, with no edit hands its light back instead of throwing', async () => {
  const lights = burjLights()
  const view = await scene(lights)
  await view.settle()
  await view.frame()
  await view.frame()
  const joined = getNodeBatchStats().instances
  expect(joined).toBe(644 - 24)
  /** Frames until the watch reads this light: every light is read once in as many frames. */
  const untilRead = async (group: Group) => {
    for (let i = 0; i < lights.length && drawsItself(group) === 1; i++) await view.frame()
  }

  // The plugin's renderer repaints one part across two materials: no document edit, no mark.
  const split = lights[4]!.group
  const part = split.children[0] as Mesh
  part.material = [part.material as MeshStandardMaterial, new MeshStandardMaterial()]
  await untilRead(split)
  expect(drawsItself(split)).toBe(36)
  expect(getNodeBatchStats().instances).toBe(joined - 35)

  const emptied = lights[16]!.group
  ;(emptied.children[1] as Mesh).material = []
  await untilRead(emptied)
  expect(drawsItself(emptied)).toBe(14)

  const bare = lights[18]!.group
  ;(bare.children[2] as Mesh).material = undefined as never
  await untilRead(bare)
  expect(drawsItself(bare)).toBe(14)
  expect(getNodeBatchStats().instances).toBe(joined - 35 - 13 - 13)

  // Each light rejoins without the part a batch cannot hold; that part keeps its own draw.
  await view.settle()
  expect(drawsItself(split)).toBe(2)
  expect(part.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(drawsItself(emptied)).toBe(2)
  expect(drawsItself(bare)).toBe(2)
  expect(getNodeBatchStats().instances).toBe(joined - 3)
  for (let i = 0; i < lights.length + 2; i++) await view.frame()
  expect(getNodeBatchStats().instances).toBe(joined - 3)
})

test('a part whose geometry is replaced or rewritten in place with no edit draws itself again, and rejoins as it now is', async () => {
  const lights = burjLights()
  const view = await scene(lights)
  await view.settle()
  await view.frame()
  await view.frame()
  const joined = getNodeBatchStats().instances
  const untilRead = async (group: Group) => {
    for (let i = 0; i < lights.length && drawsItself(group) === 1; i++) await view.frame()
  }

  // A new geometry object on the mounted mesh: the batch still holds a copy of the old one.
  const replaced = lights[2]!.group
  const part = replaced.children[0] as Mesh
  const before = part.geometry
  part.geometry = new BoxGeometry(0.3, 0.3, 0.3)
  await untilRead(replaced)
  expect(part.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(drawsItself(replaced)).toBe(36)
  expect(getNodeBatchStats().instances).toBe(joined - 35)

  // The same geometry object, its vertices rewritten.
  const rewritten = lights[15]!.group
  const positions = (rewritten.children[0] as Mesh).geometry.getAttribute('position')
  positions.setX(0, positions.getX(0) + 0.2)
  positions.needsUpdate = true
  await untilRead(rewritten)
  expect(drawsItself(rewritten)).toBe(14)

  // The same vertices, its triangles rewritten.
  const reindexed = lights[17]!.group
  ;(reindexed.children[1] as Mesh).geometry.index!.needsUpdate = true
  await untilRead(reindexed)
  expect(drawsItself(reindexed)).toBe(14)

  // The same geometry object given a fresh buffer, as a remounted `<bufferAttribute>` does: a
  // new buffer starts at the version the old one joined with.
  const rebuffered = lights[19]!.group
  const held = (rebuffered.children[0] as Mesh).geometry
  const joinedWith = held.getAttribute('position') as BufferAttribute
  const fresh = joinedWith.clone()
  fresh.setX(0, fresh.getX(0) + 0.2)
  expect(fresh.version).toBe(joinedWith.version)
  held.setAttribute('position', fresh)
  await untilRead(rebuffered)
  expect(drawsItself(rebuffered)).toBe(14)
  expect(getNodeBatchStats().instances).toBe(joined - 35 - 13 - 13 - 13)

  await view.settle()
  expect(view.draws()).toBe(31)
  expect(getNodeBatchStats().instances).toBe(joined)
  const candidate = collectBatchCandidate('street-light_2', { ignoreBatchedHold: true })!
  expect(candidate.entries[0]!.geometry).toBe(part.geometry)
  expect(candidate.entries[0]!.geometry).not.toBe(before)
  // Stays in: the watch compares against the geometry it joined with, not the one before.
  for (let i = 0; i < lights.length + 2; i++) await view.frame()
  expect(view.draws()).toBe(31)
})

/** A plugin part drawn as copies of one geometry: bollards along a kerb, each at its own place. */
function bollards(id: string, x: number, copies: number) {
  const group = new Group()
  group.position.set(x, 0, 0)
  const mesh = new InstancedMesh(
    new BoxGeometry(0.1, 0.8, 0.1),
    new MeshStandardMaterial({ color: '#5a5f66' }),
    copies,
  )
  for (let i = 0; i < copies; i++)
    mesh.setMatrixAt(i, new Matrix4().makeTranslation(0.5 * (i + 1), 0, 0.25))
  group.add(mesh)
  sceneRegistry.nodes.set(id, group)
  sceneRegistry.byType[ROADWAY] ??= new Set()
  sceneRegistry.byType[ROADWAY].add(id)
  const node = { id, type: ROADWAY, parentId: 'level_test', visible: true }
  return { group, node: node as unknown as AnyNode, mesh }
}

test('an instanced part with copies at their own places joins and stays in; a copy moved, or one copy fewer, hands it back', async () => {
  const rows = [bollards('bollards_a', 0, 3), bollards('bollards_b', 10, 3)]
  const view = await scene(rows)
  const hidden = () => rows.map((row) => !row.mesh.layers.isEnabled(SCENE_LAYER))
  await view.settle()
  expect(hidden()).toEqual([true, true])
  expect(view.batches()).toHaveLength(1)
  expect(getNodeBatchStats().instances).toBe(6)

  // Nothing changes: no frame hands a row back, however many pass.
  const { releases, joins } = getNodeBatchStats()
  for (let i = 0; i < 12; i++) {
    now += 20
    await view.frame()
    expect(hidden()).toEqual([true, true])
  }
  expect(getNodeBatchStats()).toMatchObject({ releases, joins, instances: 6 })

  // One copy moved by its renderer, no edit.
  const [moved, grown] = rows
  moved!.mesh.setMatrixAt(1, new Matrix4().makeTranslation(1, 0, 2))
  moved!.mesh.instanceMatrix.needsUpdate = true
  for (let i = 0; i < rows.length && hidden()[0]; i++) await view.frame()
  expect(hidden()).toEqual([false, true])
  expect(getNodeBatchStats().instances).toBe(3)
  await view.settle()
  expect(hidden()).toEqual([true, true])
  expect(getNodeBatchStats().instances).toBe(6)
  const candidate = collectBatchCandidate('bollards_a', { ignoreBatchedHold: true })!
  expect(candidate.entries.map((entry) => entry.instanceIndex)).toEqual([0, 1, 2])
  expect(candidate.entries[1]!.matrixInLevel.elements.slice(12, 15)).toEqual([1, 0, 2])

  // A row drawing one copy fewer: the batch would still draw the third.
  grown!.mesh.count = 2
  for (let i = 0; i < rows.length + 2 && hidden()[1]; i++) await view.frame()
  expect(hidden()).toEqual([true, false])
  await view.settle()
  expect(hidden()).toEqual([true, true])
  expect(getNodeBatchStats().instances).toBe(5)
  for (let i = 0; i < 6; i++) await view.frame()
  expect(hidden()).toEqual([true, true])

  // Copies given colours of their own: a batch has no place for them, the row draws itself.
  grown!.mesh.setColorAt(0, new Color('#ff0000'))
  for (let i = 0; i < rows.length + 2 && hidden()[1]; i++) await view.frame()
  expect(hidden()).toEqual([true, false])
  await view.settle()
  expect(hidden()).toEqual([true, false])
})

test('a kind that declares no batching keeps its own draws, and so do the parts a watched one cannot share', async () => {
  const kinds = (definition: object) => {
    nodeRegistry._register({ schemaVersion: 1, ...definition } as never)
  }
  const parametric = { kind: 'parametric', module: async () => ({ default: () => null }) }
  // React parts of its own and nothing else: what the batch once took without being asked.
  kinds({ kind: 'lot:undeclared', renderer: parametric, capabilities: {} })
  kinds({ kind: 'lot:bare', renderer: parametric })
  kinds({
    kind: 'lot:closed',
    renderer: parametric,
    capabilities: { batchable: { scope: 'level', watched: true, excluded: () => true } },
  })
  const lights = [
    roadway('street-light_a', 0),
    roadway('street-light_b', 8),
    light('undeclared_a', 'lot:undeclared', 16, [[{ color: '#eff0ed' }, 4]], false),
    light('undeclared_b', 'lot:undeclared', 24, [[{ color: '#eff0ed' }, 4]], false),
    light('bare_a', 'lot:bare', 32, [[{ color: '#eff0ed' }, 4]], false),
    light('closed_a', 'lot:closed', 40, [[{ color: '#eff0ed' }, 4]], false),
  ]
  // A part the capture leaves out, a part that draws through its own hook, a part on two
  // materials: each keeps its own draw.
  const [first] = lights
  first!.group.children[0]!.userData.excludeFromCapture = true
  ;(first!.group.children[1] as Mesh).onBeforeRender = () => {}
  const twoSided = first!.group.children[2] as Mesh
  twoSided.material = [twoSided.material as MeshStandardMaterial]
  const view = await scene(lights)
  await view.settle()
  expect(lights.map((entry) => drawsItself(entry.group))).toEqual([4, 1, 4, 4, 4, 4])

  // On a storey other storeys repeat, a light draws itself: its copies are drawn from its parts.
  const linked = LevelNode.parse({
    id: 'level_linked',
    height: 3,
    instanceOf: { prototypeLevelId: 'level_test' },
  })
  const offered = { ignoreBatchedHold: true }
  expect(collectBatchCandidate('street-light_b', offered)?.entries).toHaveLength(35)
  useScene.setState({ nodes: { ...useScene.getState().nodes, [linked.id]: linked } as never })
  expect(collectBatchCandidate('street-light_b', offered)).toBeNull()
})

test('a batch draws a copy only of a material it can read whole: a hook, a function or a slot of its own keeps the material itself', () => {
  const plain = () => new MeshStandardMaterial({ color: '#8a8f93', emissive: '#ffd9a0' })
  const [a, b] = [plain(), plain()]
  expect(mergedMaterial(a)).toBe(mergedMaterial(b))
  expect(mergedMaterial(a)).not.toBe(a)
  expect(mergedMaterial(new MeshStandardMaterial({ color: '#8a8f94' }))).not.toBe(mergedMaterial(a))

  const hooked = plain()
  hooked.onBeforeCompile = () => {}
  const keyed = plain()
  keyed.customProgramCacheKey = () => 'own'
  const withFunction = Object.assign(plain(), { tick: () => {} })
  const withSlot = Object.assign(plain(), { colorNode: { isNode: true } })
  class Own extends MeshStandardMaterial {}
  for (const material of [hooked, keyed, withFunction, withSlot, new Own()])
    expect(mergedMaterial(material)).toBe(material)
})

test('harvested street-light switches update only their own opaque cells while lenses remain live', async () => {
  const lights = burjLights()
  const view = await scene(lights)
  for (const { group } of lights) {
    group.getObjectByProperty('isSpotLight', true)!.layers.set(POOLED_LIGHT_LAYER)
  }
  const bulb = lights[0]!.group.children[23] as Mesh
  const original = bulb.material
  await view.settle()
  // The first daylight scan can land after the draw owner changes.
  const { emitterAttribute, managedEmitter } = RenderCompiler
  for (const mesh of view.sources()) {
    const handle = managedEmitter(mesh)
    if (handle) handle.radiance.w = 1
  }
  await view.frame()
  expect(view.draws()).toBe(31)
  expect(drawsItself(lights[0]!.group)).toBe(1)
  expect(bulb.material).toBe(original)
  const batch = (view.batches() as Mesh[]).find((mesh) =>
    mesh.geometry.hasAttribute(emitterAttribute),
  )!
  const state = batch.geometry.getAttribute(emitterAttribute) as BufferAttribute
  const cell = (id: string) => {
    const first = batch.userData.templateRanges.find((r: { nodeId: string }) => r.nodeId === id)
    return batch.geometry.index!.getX(first.start)
  }
  const a = cell(lights[0]!.node.id),
    b = cell(lights[1]!.node.id)
  expect(state.getW(a)).toBe(1)
  state.clearUpdateRanges()
  const version = state.version
  for (const child of lights[0]!.group.children) {
    const handle = managedEmitter(child)
    if (handle) handle.radiance.w = 0
  }
  await view.frame()
  expect(managedEmitter(bulb)?.radiance.w).toBe(0)
  expect(state.getW(a)).toBe(0)
  expect(state.getW(b)).toBe(1)
  expect(state.version).toBe(version + 12)
  await view.frame()
  expect(state.version).toBe(version + 12)
  expect(bulb.material).toBe(original)
  useViewer.setState({ hoveredId: lights[0]!.node.id })
  await view.frame()
  expect(drawsItself(lights[0]!.group)).toBe(36)
  expect(managedEmitter(bulb)).toBeUndefined()
})
