/**
 * What placing does today, written down: every kind a placement family places, on every host, in
 * both views, driven by pointer and keyboard events alone. The kinds come from the registry and
 * the results are kept as a table, so a change to how placement works inside leaves it as it is.
 *
 * A line is one result and the inputs that give it: the view, then how (`Alt` held, `R` pressed
 * once, `lines` for line snapping in place of the grid). It says what is shown, then what the
 * click wrote. Moving a tool's insides must leave the table alone; a wanted change of behaviour
 * rewrites it with `bun test placement-table -u`, and the diff is what to review.
 *
 * The table is in parts, one test file each, so that `bun test --parallel placement-table` runs
 * them side by side.
 */

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  BlockNode,
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  type CanonicalHandleDescriptor,
  CeilingNode,
  createSceneApi,
  DoorNode,
  DormerNode,
  emitter,
  FenceGateNode,
  FenceNode,
  GutterNode,
  hiddenWallPointerEventsHeld,
  ItemNode,
  isNodeDuplicable,
  isRegistryMovable,
  LevelNode,
  nodeRegistry,
  openingHostFeatures,
  openingHostFrame,
  opensHost,
  type PlacementDefinition,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  relativeSurfaceFrame,
  ShelfNode,
  SiteNode,
  SlabNode,
  spatialGridManager,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
  worldPoses,
} from '@pascal-app/core'
import { transformPoint } from '@pascal-app/core/procedural-items'
import {
  DRAWING_OUTLINE_EXTENSION_KEY,
  DrawingFamilyMoveTool,
  DrawingFamilyTool,
  type DrawingOutlineExtension,
  duplicateNodeAndPickUp,
  getMovingNode,
  PlacementFamilyTool,
  sceneLayout,
  useAlignmentGuides,
  useDrawingOutline,
  useEditor,
  useInteractionScope,
  useKeyboard,
  useOpeningGuides,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { cameraPoseStore, publishCameraPose } from '@pascal-app/viewer/ui'
import { Html } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import { Group, PerspectiveCamera, Plane, Ray, Vector3 } from 'three'
import { spaceRigGrips } from '../../../editor/src/components/editor/node-arrow-handles'
import {
  planHandleDescriptors,
  spacePlanGrips,
} from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import {
  planHandleFrames,
  projectPlanHandle,
} from '../../../editor/src/lib/floorplan/plan-handle-drag'
import { isMoveHandle, withGizmoHandles } from '../../../editor/src/lib/gizmo-handles'
import { GRIP_GAP, gripPart } from '../../../editor/src/lib/grip-spacing'
import { useBeamDraft } from '../beam/draft-settings'
import { builtinPlugin } from '../index'
import { treeSeedOf } from '../tree/placement'
import { boxAsset, boxRecipe } from './harness'
import { pressDown } from './press-click'

type Point = [number, number, number]
type View = '3d' | '2d'
const VIEWS: View[] = ['3d', '2d']

const site = SiteNode.parse({ id: 'site_t' })
// Turned and set aside: a step that mixes up two frames shows in every line.
export const building = BuildingNode.parse({
  id: 'building_t',
  parentId: site.id,
  position: [2, 0, -1],
  rotation: [0, Math.PI / 2, 0],
})
export const level = LevelNode.parse({ id: 'level_t', parentId: building.id, level: 0, height: 3 })
const square = (x: number, z: number, size: number): [number, number][] => [
  [x, z],
  [x + size, z],
  [x + size, z + size],
  [x, z + size],
]
const on = { parentId: level.id }
const segment = RoofSegmentNode.parse({
  id: 'rseg_t',
  parentId: 'roof_t',
  width: 8,
  depth: 6,
  pitch: 30,
  wallHeight: 3,
})
const slope = (z: number) => 3 + (3 - z) * Math.tan(Math.PI / 6)
export const HOSTS: AnyNode[] = [
  ...square(80, 0, 5).map((start, i, corners) =>
    WallNode.parse({ id: `wall_room${i}`, ...on, start, end: corners[(i + 1) % 4], height: 2.7 }),
  ),
  SlabNode.parse({ id: 'slab_t', ...on, elevation: 0.4, polygon: square(20, 0, 6) }),
  WallNode.parse({ id: 'wall_t', ...on, start: [0, 10], end: [6, 10], height: 2.7 }),
  WallNode.parse({ id: 'wall_arc', ...on, start: [0, 20], end: [6, 20], curveOffset: 1 }),
  CeilingNode.parse({ id: 'ceiling_t', ...on, height: 2.5, polygon: square(40, 0, 6) }),
  RoofNode.parse({ id: 'roof_t', ...on, position: [64, 0, 4] }),
  segment,
  GutterNode.parse({
    id: 'gutter_t',
    parentId: segment.id,
    name: 'Gutter',
    position: [0, 3, 3.3],
    length: 4,
  }),
  FenceNode.parse({ id: 'fence_t', ...on, start: [0, 30], end: [8, 30], height: 1.2 }),
  BlockNode.parse({ id: 'block_t', ...on, position: [20, 0, 20] }),
  ItemNode.parse({
    id: 'item_t',
    ...on,
    position: [30, 0, 20],
    asset: { ...boxAsset, dimensions: [1.6, 0.8, 0.8], surface: { height: 0.8 } },
  }),
  WallNode.parse({
    id: 'wall_glass',
    ...on,
    start: [100, 40],
    end: [106, 40],
    height: 2.7,
    wallType: 'curtain',
  }),
  WallNode.parse({
    id: 'wall_guard',
    ...on,
    start: [100, 44],
    end: [106, 44],
    height: 1.1,
    wallType: 'railing',
  }),
  WallNode.parse({
    id: 'wall_sloped',
    ...on,
    start: [100, 48],
    end: [106, 48],
    height: 2.7,
    endHeightOffset: 1,
  }),
  FenceNode.parse({
    id: 'fence_arc',
    ...on,
    start: [100, 52],
    end: [108, 52],
    curveOffset: 1,
    height: 1.2,
  }),
  WallNode.parse({ id: 'wall_busy', ...on, start: [100, 56], end: [106, 56], height: 2.7 }),
  WindowNode.parse({ id: 'window_near', parentId: 'wall_busy', position: [2, 1.5, 0] }),
  DoorNode.parse({ id: 'door_near', parentId: 'wall_busy', position: [4.5, 1.05, 0] }),
  FenceNode.parse({ id: 'fence_busy', ...on, start: [100, 60], end: [108, 60], height: 1.2 }),
  FenceGateNode.parse({ id: 'fence-gate_near', parentId: 'fence_busy', center: 4 }),
  ShelfNode.parse({
    id: 'shelf_t',
    ...on,
    position: [130, 0, 26],
    style: 'bookshelf',
    rows: 3,
  }),
  CabinetNode.parse({ id: 'cabinet_t', ...on, position: [136, 0, 20] }),
  CabinetModuleNode.parse({ id: 'cabinet-module_t', parentId: 'cabinet_t' }),
  DormerNode.parse({
    id: 'dormer_t',
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [-2.5, slope(1.5), 1.5],
    height: 0.9,
  }),
]

/** Where the pointer goes: the place in the level, and in 3D what it hits and which way that faces. */
export const PLACES: { name: string; at: Point; host?: string; face?: Point }[] = [
  { name: 'ground', at: [-6.13, 0, -6.21] },
  { name: 'slab', at: [22.13, 0.4, 2.21], host: 'slab_t', face: [0, 1, 0] },
  { name: 'slab edge', at: [25.95, 0.4, 2.21], host: 'slab_t', face: [0, 1, 0] },
  { name: 'by the wall', at: [3.13, 0, 10.24] },
  { name: 'wall front', at: [3.13, 1.31, 10.05], host: 'wall_t', face: [0, 0, 1] },
  { name: 'wall back', at: [3.13, 1.31, 9.95], host: 'wall_t', face: [0, 0, -1] },
  { name: 'wall end', at: [5.93, 1.31, 10.05], host: 'wall_t', face: [0, 0, 1] },
  { name: 'wall top', at: [3.13, 2.7, 10], host: 'wall_t', face: [0, 1, 0] },
  { name: 'curved wall', at: [3, 1.31, 19.05], host: 'wall_arc', face: [0, 0, 1] },
  { name: 'ceiling', at: [42.13, 2.49, 2.21], host: 'ceiling_t', face: [0, -1, 0] },
  {
    name: 'roof slope',
    at: [65.13, slope(1.21), 5.21],
    host: segment.id,
    face: [0, Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)],
  },
  {
    name: 'roof eave',
    at: [65.13, slope(2.9), 6.9],
    host: segment.id,
    face: [0, Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)],
  },
  { name: 'gutter', at: [64.63, 3, 7.35], host: 'gutter_t', face: [0, 1, 0] },
  { name: 'fence', at: [3.13, 0.6, 30.05], host: 'fence_t', face: [0, 0, 1] },
  { name: 'fence end', at: [7.95, 0.6, 30.05], host: 'fence_t', face: [0, 0, 1] },
  { name: 'block top', at: [20.13, 1, 20.11], host: 'block_t', face: [0, 1, 0] },
  { name: 'item top', at: [30.13, 0.8, 20.11], host: 'item_t', face: [0, 1, 0] },
  { name: 'item side', at: [30.13, 0.4, 20.4], host: 'item_t', face: [0, 0, 1] },
  { name: 'curtain wall', at: [103.13, 1.31, 40.05], host: 'wall_glass', face: [0, 0, 1] },
  { name: 'railing', at: [103.13, 0.61, 44.05], host: 'wall_guard', face: [0, 0, 1] },
  {
    name: 'under a sloped wall top',
    at: [105.13, 3.31, 48.05],
    host: 'wall_sloped',
    face: [0, 0, 1],
  },
  { name: 'curved fence outside', at: [104.13, 0.6, 50.96], host: 'fence_arc', face: [0, 0, -1] },
  { name: 'curved fence inside', at: [104.13, 0.6, 51.04], host: 'fence_arc', face: [0, 0, 1] },
  { name: 'beside a window', at: [103.03, 1.31, 56.05], host: 'wall_busy', face: [0, 0, 1] },
  { name: 'beside a gate', at: [104.93, 0.6, 60.05], host: 'fence_busy', face: [0, 0, 1] },
  { name: 'shelf board', at: [130.13, 0.94, 26.04], host: 'shelf_t', face: [0, 1, 0] },
  { name: 'shelf front', at: [130.13, 0.5, 26.15], host: 'shelf_t', face: [0, 0, 1] },
  { name: 'countertop', at: [136.13, 0.82, 20.11], host: 'cabinet_t', face: [0, 1, 0] },
  { name: 'gable', at: [68, 3.61, 4.13], host: segment.id, face: [1, 0, 0] },
  { name: 'dormer front', at: [61.63, 4.31, 6.275], host: 'dormer_t', face: [0, 0, 1] },
]

/** What the catalog would have put in the pointer's hand, where a kind takes its surface from it. */
const mounted = (attachTo: string) => ({
  asset: { ...boxAsset, id: `${boxAsset.id}-${attachTo}`, attachTo },
})
const CONTENT: Record<string, Record<string, Record<string, unknown>>> = {
  item: {
    '': { asset: boxAsset },
    'wider than a table': { asset: { ...boxAsset, id: 'wide-box', dimensions: [2, 0.4, 2] } },
    'for a wall': mounted('wall'),
    'for a wall side': mounted('wall-side'),
    'for a ceiling': mounted('ceiling'),
  },
  'procedural-item': { '': { recipe: boxRecipe } },
}
export type Placed = {
  name: string
  kind: string
  category: string
  family: PlacementDefinition['family']
  opens: boolean
  content: Record<string, unknown>
}
export const PLACED: Placed[] = builtinPlugin.nodes.flatMap(
  ({ kind, category, placement, defaults }) =>
    placement
      ? Object.entries(CONTENT[kind] ?? { '': {} }).map(([name, content]) => ({
          name: [kind, name].filter(Boolean).join(' '),
          kind,
          category,
          family: placement.family,
          opens:
            placement.family === undefined &&
            typeof placement.goesOn !== 'function' &&
            opensHost(placement.goesOn),
          content,
        }))
      : [],
)

const frames = new Map<number, FrameRequestCallback>()
let serial = 0
let restore: () => void
let mountedTool: Awaited<ReturnType<typeof create>> | null = null
function setUp() {
  useBeamDraft.setState(useBeamDraft.getInitialState(), true)
  held.clear()
  told.clear()
  const stores = [useEditor, useViewer, useScene, cameraPoseStore] as const
  const saved = stores.map((store) => store.getState())
  const names = ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame', 'Element']
  const globals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
  const now = performance.now
  // Each input comes a second after the last: none is the double click or the echo of another.
  let clock = 0
  performance.now = () => (clock += 1000)
  Object.assign(globalThis, {
    Element: class {
      closest() {
        return useEditor.getState().isFloorplanHovered ? this : null
      }
    },
    window: Object.assign(new EventTarget(), {
      requestAnimationFrame: () => 0,
      cancelAnimationFrame() {},
    }),
    document: { body: { style: {} }, querySelector: () => null },
    requestAnimationFrame(callback: FrameRequestCallback) {
      frames.set(++serial, callback)
      return serial
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id)
    },
  })
  const labels = spyOn(Html as unknown as { render: () => null }, 'render').mockReturnValue(null)
  const restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._reset()
  // The table tells where a ghost stands, not its mesh.
  for (const definition of builtinPlugin.nodes)
    registerNode({ ...definition, preview: async () => ({ default: () => null }) } as never)
  publishCameraPose({ position: [10, 8, 0], target: [0, 0, 0], projection: 'perspective' })
  restore = () => {
    frames.clear()
    restoreRegistry()
    performance.now = now
    labels.mockRestore()
    stores.forEach((store, i) => {
      ;(store.setState as (state: unknown) => void)(saved[i])
    })
    useInteractionScope.getState().end()
    useLiveNodeOverrides.getState().clearAll()
    useLiveTransforms.getState().clearAll()
    names.forEach((name, i) => {
      if (globals[i]) Object.defineProperty(globalThis, name, globals[i])
      else Reflect.deleteProperty(globalThis, name)
    })
  }
}
async function tearDown() {
  await unmount()
  useDrawingOutline.setState({ choice: {}, turned: false })
  spatialGridManager.clear()
  restore()
}
async function unmount() {
  await mountedTool?.unmount()
  mountedTool = null
}

export const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const history = () => useScene.temporal.getState()

export function openScene() {
  const base = [{ ...site, children: [building.id] }, { ...building, children: [level.id] }, level]
  useScene
    .getState()
    .setScene(Object.fromEntries(base.map((node) => [node.id, node])) as never, [site.id])
  useScene.getState().invalidateHydration()
  useScene.getState().createNodes(HOSTS.map((node) => ({ node, parentId: node.parentId as never })))
  history().clear()
  spatialGridManager.clear()
  for (const node of HOSTS) spatialGridManager.handleNodeCreated(node, level.id)
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useViewer.setState({ unit: 'metric', metricNotation: 'meters' })
}

function Keyboard() {
  useKeyboard()
  return null
}
async function mount(view: View, armed: Placed | null, snap: 'grid' | 'lines' = 'grid', drag = {}) {
  await unmount()
  const { snappingModeByContext: modes, continuationByContext } = useEditor.getState()
  useEditor.setState({
    ...(armed && {
      mode: 'build',
      tool: armed.kind,
      toolDefaults: { [armed.kind]: armed.content },
      selectedItem: armed.content.asset ?? null,
    }),
    phase: 'structure',
    workspaceMode: 'edit',
    gridSnapStep: 0.5,
    placementDragMode: false,
    isFloorplanHovered: view === '2d',
    viewLayouts: { edit: sceneLayout(view) },
    continuationByContext: { ...continuationByContext, point: 'repeat' },
    snappingModeByContext: Object.fromEntries(Object.keys(modes).map((key) => [key, snap])),
    ...drag,
  } as never)
  const kind = armed?.kind ?? getMovingNode()?.type
  const draws = nodeRegistry.get(kind!)?.placement?.family && view === '2d'
  await act(async () => {
    mountedTool = await create(
      <>
        <Keyboard />
        {!draws ? (
          <PlacementFamilyTool headless={view === '2d'} />
        ) : armed ? (
          <DrawingFamilyTool headless />
        ) : (
          <DrawingFamilyMoveTool headless />
        )}
      </>,
    )
  })
}

/** The parts the canvas query answers for besides their own mesh. */
const ARCHITECTURE: Record<string, string> = {
  wall: 'wall',
  slab: 'slab',
  ceiling: 'ceiling',
  'roof-segment': 'roof',
}
type Pointer = { at: Point; host?: string; face?: Point }
export async function point(
  what: 'move' | 'click',
  { at, host, face }: Pointer,
  view: View,
  altKey = false,
) {
  const poses = worldPoses(nodes(), { explicitParents: true })
  const { position, axes } = poses.pose(level.id)!
  const turned = (v: readonly number[]) =>
    [0, 1, 2].map((i) => axes.reduce((sum, axis, j) => sum + axis[i]! * v[j]!, 0)) as Point
  const local: Point = view === '2d' ? [at[0], 0, at[2]] : at
  const native = { altKey, target: new Element(), preventDefault() {}, stopPropagation() {} }
  const event = {
    position: turned(local).map((v, i) => v + position[i]!) as Point,
    localPosition: local,
    nativeEvent: native,
    stopPropagation() {},
  }
  const surface = host && ARCHITECTURE[nodes()[host]!.type]
  await act(async () => {
    if (what === 'click') pressDown()
    if (view === '3d' && host) {
      const normal = turned(face!)
      // Seen from over the shoulder: two metres off the face, one aside and one up.
      const hitAt = new Vector3(...event.position)
      const eye = hitAt.clone().add(new Vector3(...turned([1, 1, 0])))
      eye.addScaledVector(new Vector3(...normal), 2)
      const ray = new Ray(eye, hitAt.clone().sub(eye).normalize())
      emitter.emit(`node:${what}`, {
        ...event,
        node: nodes()[host],
        nativeEvent: { nativeEvent: native, ray, distance: ray.origin.distanceTo(hitAt) },
        normal: poses
          .pose(host)!
          .axes.map((axis) => axis.reduce((sum, v, i) => sum + v * normal[i]!, 0)),
      } as never)
      // The canvas reports the same pointer: on the same surface of a building part, else on the
      // ground behind what was hit.
      Object.assign(
        event,
        surface
          ? { surfaceHit: { kind: surface, hostId: host, face: 'unknown' }, surfaceNormal: normal }
          : {
              position: [event.position[0], 0, event.position[2]],
              localPosition: [at[0], 0, at[2]],
            },
      )
    }
    if (view === '2d' && recipeOf(useEditor.getState().tool ?? ''))
      Object.assign(event, {
        screenProjection: { pointer: [0, 0], localToScreen: [1, 0, 0, 1, 0, 0] },
      })
    emitter.emit(`grid:${what}`, event as never)
  })
  const kind = getMovingNode()?.type ?? useEditor.getState().tool
  if (what === 'move' && kind && recipeOf(kind))
    await act(async () => {
      for (const [id, paint] of [...frames]) if (frames.delete(id)) paint(0)
    })
}
const key = (what: 'keydown' | 'keyup', key: string) =>
  act(async () => {
    window.dispatchEvent(Object.assign(new Event(what, { cancelable: true }), { key }))
  })
async function press(name: string) {
  await key('keydown', name)
  await key('keyup', name)
}

const IGNORED = new Set(['id', 'object', 'children', 'metadata', 'type', 'visible'])
const OF_ITS_ID = 'of its id'
type Fields = Record<string, unknown>
/** What is in hand while it is moved, by the ids it was given. */
const held = new Map<string, string>()
/** The first node a table writes of a kind is told from its defaults, the next ones from it. */
const told = new Map<string, Fields>()

/** What an id is made of besides its kind: an outlet is named after the downspout it drains. */
const tail = (id: string) => id.slice(id.indexOf('_') + 1)
/** A node as the table tells it: rounded, and made-up ids named after the order they came in. */
function plain(node: AnyNode, made: readonly string[]): Fields {
  const names = [...made.map((id, i) => [id, `new${i || ''}`] as const), ...held]
  // Assemblies also mint ids for outlets and for optional, unbound hosts.
  if (made.some((id) => recipeOf(nodes()[id]!.type))) {
    let outlet = 0
    for (const id of made) {
      const part = nodes()[id]!
      if ('outlets' in part)
        for (const row of part.outlets) names.push([row.id, `outlet${++outlet}`])
      if ('hostSlabId' in part)
        for (const host of [part.hostSlabId, part.hostRoofId])
          if (host && !nodes()[host]) names.push([host, 'unbound'])
    }
  }
  const named = (text: string) =>
    names.reduce((text, [id, name]) => text.replaceAll(id, name).replaceAll(tail(id), name), text)
  const told: Fields = JSON.parse(
    JSON.stringify(node, (_, part) =>
      typeof part === 'number'
        ? Math.round(part * 1000) / 1000 + 0
        : typeof part === 'string'
          ? named(part)
          : part,
    ),
  )
  // A planted tree's seed is read from its id, so it is as random as the id is.
  if (node.type === 'tree' && node.seed === treeSeedOf(node.id)) told.seed = OF_ITS_ID
  // Links are kept in the order of their ids, which are made up.
  if (Array.isArray(told.links))
    told.links = told.links
      .map(({ port, target, targetPort }) => `${port}>${target}.${targetPort}`)
      .sort()
  return told
}
function difference(node: Fields, base: Fields) {
  const same = (key: string) => JSON.stringify(node[key]) === JSON.stringify(base[key])
  const keys = [...new Set([...Object.keys(node), ...Object.keys(base)])]
    .filter((key) => !IGNORED.has(key) && node[key] !== OF_ITS_ID && !same(key))
    .sort()
  if (!keys.length) return ''
  return `{${keys.map((key) => `${key}:${JSON.stringify(node[key]) ?? 'unset'}`).join(',')}}`
    .replaceAll('"', '')
    .replaceAll('_t', '')
}
function defaults(node: AnyNode, content: Fields) {
  const definition = nodeRegistry.forNode(node)!
  // A part that only comes with another kind is told from its schema.
  const given = definition.placement ? { ...definition.defaults(), ...content } : {}
  const base = { ...given, type: node.type, id: node.id }
  return plain((definition.schema.safeParse(base).data ?? base) as never, [])
}
function edited(content: Fields, before: Record<string, AnyNode>) {
  const after = nodes()
  const made = Object.keys(after).filter((id) => !before[id])
  const created = made.map((id) => {
    const node = after[id]!
    const next = plain(node, made)
    const base = told.get(node.type)
    if (!base) told.set(node.type, next)
    return `+${node.type}${difference(next, base ?? defaults(node, content))}`
  })
  const changed = Object.keys(before).flatMap((id) => {
    const [old, next] = [before[id]!, after[id]]
    if (next === old) return []
    const name = held.get(id) ?? id.replace('_t', '')
    if (!next) return `-${name}`
    const fields = difference(plain(next, made), plain(old, made))
    return fields ? name + fields : []
  })
  return [...created, ...changed].join(' ')
}

/** Runs an input, says what it wrote and takes it back. */
async function wrote(run: () => Promise<void>, content = {}) {
  const before = nodes()
  const steps = history().pastStates.length
  let thrown = ''
  await run().catch((error: Error) => {
    thrown = `throws: ${error.message}`
  })
  if (thrown) {
    await letGo()
    expect(nodes()).toEqual(before)
    return thrown
  }
  const result = edited(content, before)
  const taken = history().pastStates.length - steps
  for (let i = 0; i < taken; i++) await act(async () => history().undo())
  expect(nodes()).toEqual(before)
  return taken === (result ? 1 : 0) ? result : `${result || 'nothing'} in ${taken} steps`
}
const shown = () => {
  const { node, valid, reason } = usePlacementPreview.getState()
  return valid ? (node ? 'ok' : 'no ghost') : `no: ${reason}`
}
const GHOST = 'placement-preview'
/** Where the ghost stands and faces, in the building. */
function ghostPose() {
  const ghost = mountedTool!.scene.findAll(({ instance }) => instance.name === GHOST)[0]
  const { position, quaternion } = ghost?.instance ?? {}
  return position && [...position.toArray(), ...new Vector3(0, 0, 1).applyQuaternion(quaternion)]
}
/** The same of a node as it was written. */
function writtenPose(id: string) {
  const poses = worldPoses(nodes(), { explicitParents: true })
  const { position, axes } = relativeSurfaceFrame(poses.pose(id)!, poses.pose(building.id)!)
  return [...position, ...axes[2]]
}
/** Says where the ghost stood if the click put the node elsewhere. */
function strayed(ghost: number[] | undefined, before: Record<string, AnyNode>, kind: string) {
  const made = Object.values(nodes()).find((node) => !before[node.id] && node.type === kind)
  if (!ghost || !made) return ''
  const written = writtenPose(made.id)
  return ghost.every((v, i) => Math.abs(v - written[i]!) < 2e-3)
    ? ''
    : `[ghost ${ghost.map((v) => Math.round(v * 100) / 100 + 0)} written ${written.map((v) => Math.round(v * 100) / 100 + 0)}]`
}
async function letGo() {
  if (getMovingNode()) await act(async () => emitter.emit('tool:cancel'))
  await unmount()
  useInteractionScope.getState().end()
}

/** Results in the order they came, each with every input that gave it. */
class Table {
  private places = new Map<string, Map<string, Map<View, string[]>>>()
  add(place: string, view: View, how: string, result: string) {
    const rows = this.places.get(place) ?? new Map<string, Map<View, string[]>>()
    const views = rows.get(result) ?? new Map<View, string[]>()
    this.places.set(place, rows.set(result, views))
    views.set(view, [...(views.get(view) ?? []), how])
  }
  toString() {
    const lines = [...this.places].flatMap(([place, rows]) =>
      [...rows].map(([result, views]) => {
        const inputs = [...views].map(([view, hows]) =>
          [view, ...hows.map((how) => how || 'plain')].join(' '),
        )
        return `${place} (${inputs.join(', ')}): ${result}`
      }),
    )
    return `\n${lines.join('\n')}\n`
  }
}

const recipeOf = (kind: string) =>
  (
    builtinPlugin.nodes?.find((node) => node.kind === kind)?.extensions?.[
      DRAWING_OUTLINE_EXTENSION_KEY
    ] as DrawingOutlineExtension | undefined
  )?.recipe
export const isDrawn = ({ family, kind }: Placed) => !!family || !!recipeOf(kind)
const moved = ([x, y, z]: Point, dx: number, dz: number): Point => [x + dx, y, z + dz]
const TIMEOUT = 180_000

/** Every kind placed at a point, everywhere. */
const placedTable = (placed: Placed) =>
  test(
    `${placed.name}: placed, moved and duplicated`,
    async () => {
      const table = new Table()
      const accepts = new Set<string>()
      const refuses = new Set<string>()
      for (const view of VIEWS) {
        openScene()
        for (const how of ['', 'Alt', 'lines', 'R']) {
          await mount(view, placed, how === 'lines' ? 'lines' : 'grid')
          for (const place of PLACES) {
            // Where nothing goes, with Alt or without, a turn or another snap does not change it.
            if ((how === 'R' || how === 'lines') && !accepts.has(place.name)) continue
            let state = ''
            const left = await wrote(async () => {
              await point('move', place, view, how === 'Alt')
              if (how === 'R') await press('r')
              state = shown()
              const ghost = ghostPose()
              const before = nodes()
              await point('click', place, view, how === 'Alt')
              state += strayed(ghost, before, placed.kind)
            }, placed.content)
            ;(left ? accepts : refuses).add(place.name)
            table.add(place.name, view, how, [state, left].filter(Boolean).join(' '))
            // A turn is kept for the next one.
            if (how === 'R') await mount(view, placed)
          }
        }
      }
      const first = PLACES.find(({ name }) => accepts.has(name))!
      expect(first).toBeDefined()
      // Every place it goes, and one it does not.
      const targets = PLACES.filter(({ name }) => accepts.has(name))
      targets.push(
        ...PLACES.filter(({ name }) => refuses.has(name) && !accepts.has(name)).slice(0, 1),
      )

      openScene()
      await mount('3d', placed)
      const before = nodes()
      await point('move', first, '3d')
      await point('click', first, '3d')
      await unmount()
      const id = takes(before, placed.kind)
      history().clear()
      for (const view of VIEWS)
        for (const place of targets)
          for (const [verb, how] of handling(nodes()[id]!, ['', 'Alt'])) {
            let state = ''
            const left = await wrote(async () => {
              await pickUp(nodes()[id]!, verb === 'duplicated')
              await mount(view, null)
              await point('move', place, view, how === 'Alt')
              state = shown()
              await point('click', place, view, how === 'Alt')
              await letGo()
            }, placed.content)
            table.add(
              `${verb} to ${place.name}`,
              view,
              how,
              [state, left].filter(Boolean).join(' '),
            )
          }
      expect(table.toString()).toMatchSnapshot()
    },
    TIMEOUT,
  )

/** What its menu offers. */
const handling = (node: AnyNode, hows: string[]) => [
  ...(isRegistryMovable(node) ? hows.map((how) => ['moved', how] as const) : []),
  ...(isNodeDuplicable(node) ? [['duplicated', ''] as const] : []),
]
/** What placing left, to pick up from now on. */
export function takes(before: Record<string, AnyNode>, kind: string) {
  const made = Object.values(nodes()).filter((node) => !before[node.id])
  for (const [i, { id }] of made.entries()) held.set(id, `placed${i || ''}`)
  return (made.find((node) => node.type === kind) ?? made[0])!.id
}
async function pickUp(node: AnyNode, copy: boolean) {
  useEditor.setState({ mode: 'select', tool: null })
  await act(async () => {
    if (copy) duplicateNodeAndPickUp(node)
    else useEditor.getState().setMovingNode(node as never)
  })
  if (copy) held.set(getMovingNode()!.id, 'copy')
}

const outlinesOf = (kind: string) => {
  const extension = nodeRegistry.get(kind)?.extensions?.[DRAWING_OUTLINE_EXTENSION_KEY]
  const outlines = (extension as DrawingOutlineExtension | undefined)?.outlines ?? []
  const drawn = outlines.filter(({ when }) => !when).map(({ source }) => source)
  return drawn.length ? drawn : [undefined]
}
/** Where a drawing starts; it then goes along and across from there. */
const STARTS: (Pointer & { name: string })[] = [
  ...PLACES.filter(({ name }) => ['ground', 'slab', 'by the wall', 'block top'].includes(name)),
  { name: 'wall end', at: [6.08, 0, 10.05] },
  { name: 'ceiling', at: [41.13, 0, 1.21] },
  { name: 'room', at: [81.13, 0, 1.21] },
]

/** Draws one from a start and says what was shown last. */
async function drawFrom(placed: Placed, view: View, start: Pointer, how: string, source?: string) {
  useDrawingOutline.setState({ choice: source ? { [placed.kind]: source } : {} } as never)
  await mount(view, placed, how === 'lines' ? 'lines' : 'grid')
  const corners = [start.at, moved(start.at, 3.1, 0.1), moved(start.at, 3.2, 2.4)]
  const line = source === 'line' || (!source && placed.family === 'draw-along-path')
  const clicks = recipeOf(placed.kind)
    ? [0]
    : source === 'rectangle'
      ? [0, 2]
      : line
        ? [0, 1]
        : !source || source === 'polygon' || source === 'curve'
          ? [0, 1, 2]
          : [0]
  const path =
    how === 'on one point'
      ? [start.at, start.at, start.at]
      : corners.filter((_, i) => clicks.includes(i))
  let state = ''
  for (const [i, at] of path.entries()) {
    const spot = i ? { at } : start
    await point('move', spot, view, how === 'Alt')
    if ((i || recipeOf(placed.kind)) && how === 'R') await press('r')
    if (i && how === 'typed 1.7') for (const key of '1.7') await press(key)
    state = shown()
    if (i && how === 'typed 1.7') await press('Enter')
    else await point('click', spot, view, how === 'Alt')
  }
  await press('Enter')
  await act(async () => emitter.emit('tool:cancel'))
  await unmount()
  return state
}

/** Every kind drawn as an outline or along a path. */
const drawnTable = (placed: Placed) =>
  test(
    `${placed.name}: drawn, moved and duplicated`,
    async () => {
      const table = new Table()
      let first: [Pointer, string | undefined] | undefined
      const draw = (view: View, start: Pointer, how: string, source?: string) =>
        drawFrom(placed, view, start, how, source)
      for (const source of outlinesOf(placed.kind))
        for (const view of VIEWS) {
          openScene()
          for (const start of STARTS)
            for (const how of ['', 'Alt', 'lines', 'R', 'typed 1.7', 'on one point']) {
              let state = ''
              const left = await wrote(async () => {
                state = await draw(view, start, how, source)
              }, placed.content)
              const from = [source, `from ${start.name}`]
              if (left && !how && view === '3d') first ??= [start, source]
              table.add(
                from.filter(Boolean).join(' '),
                view,
                how,
                [state, left].filter(Boolean).join(' '),
              )
            }
        }

      openScene()
      const before = nodes()
      await draw('3d', first![0], '', first![1])
      const id = takes(before, placed.kind)
      history().clear()
      for (const view of VIEWS)
        for (const [verb, how] of handling(nodes()[id]!, ['', 'Alt', 'lines', 'back'])) {
          let state = ''
          const left = await wrote(async () => {
            await pickUp(nodes()[id]!, verb === 'duplicated')
            await mount(view, null, how === 'lines' ? 'lines' : 'grid')
            const from = moved(first![0].at, 1.5, 0.05)
            const to = moved(from, 1.3, 0.8)
            const drop = how === 'back' ? from : to
            await point('move', { at: from }, view, how === 'Alt')
            await point('move', { at: to }, view, how === 'Alt')
            if (how === 'back') await point('move', { at: drop }, view, false)
            state = shown()
            await point('click', { at: drop }, view, how === 'Alt')
            await letGo()
          }, placed.content)
          table.add(verb, view, how, [state, left].filter(Boolean).join(' '))
        }
      expect(table.toString()).toMatchSnapshot()
    },
    TIMEOUT,
  )

/** The lines drawn beside a ghost: what it lines up with, and the measures round an opening. */
function guides() {
  const lines = useAlignmentGuides
    .getState()
    .guides.map(
      ({ axis, movingAnchorKind, candidateAnchorKind, candidateNodeId }) =>
        `${movingAnchorKind} on ${axis} of ${candidateAnchorKind} of ${candidateNodeId.replace('_t', '')}`,
    )
  const measures = useOpeningGuides
    .getState()
    .guides.map((guide) =>
      'value' in guide ? `${guide.id} ${Math.round(guide.value * 1000) / 1000}` : guide.id,
    )
  return [...lines, ...measures].join(', ') || 'none'
}

/** What the keys do to a ghost held still, the guides beside it, and a tool that is not ready. */
const inputsTable = (placed: Placed) =>
  test(
    `${placed.name}: keys and guides`,
    async () => {
      const table = new Table()
      const { toolChoices: choices } = nodeRegistry.get(placed.kind)!
      const keys = ['r', 't', ...(choices ?? []).map(({ key }) => key.toLowerCase())]
      for (const view of VIEWS) {
        openScene()
        const arrive = async (place: Pointer, snap: 'grid' | 'lines' = 'grid') => {
          await mount(view, placed, snap)
          await point('move', place, view)
        }
        let first: (typeof PLACES)[number] | undefined
        for (const place of PLACES) {
          await arrive(place, 'lines')
          if (!usePlacementPreview.getState().valid) continue
          first ??= place
          table.add(`guides at ${place.name}`, view, '', guides())
        }
        table.add('hidden walls take the pointer', view, '', String(hiddenWallPointerEventsHeld()))
        if (!first) continue
        for (const presses of [
          [],
          ...keys.flatMap((key) => [[key], [key, key]]),
          ['1', '.', '7', 'Enter'],
        ]) {
          let state = ''
          const left = await wrote(async () => {
            await arrive(first)
            for (const key of presses) await press(key)
            state = shown()
            await point('click', first, view)
          }, placed.content)
          table.add('pressed', view, presses.join(' ') || 'nothing', `${state} ${left}`)
        }
        // Alt pressed and let go without the pointer moving.
        await arrive(first)
        const still = ghostPose()
        await key('keydown', 'Alt')
        const free = ghostPose()
        await key('keyup', 'Alt')
        const moves = String(free) !== String(still)
        table.add('Alt held still', view, '', moves ? 'lets go of the grid' : 'nothing')
        expect(ghostPose()).toEqual(still)
        await press('Escape')
        table.add('after Escape', view, '', shown())
      }
      expect(table.toString()).toMatchSnapshot()
    },
    TIMEOUT,
  )

export function placementInputs() {
  beforeEach(setUp)
  afterEach(tearDown)
  for (const placed of PLACED.filter((each) => !isDrawn(each) && each.kind !== 'rock'))
    inputsTable(placed)
  test('a tool that lacks what it places shows and writes nothing', async () => {
    for (const { kind, name, content } of PLACED.filter(
      ({ kind }) => nodeRegistry.get(kind)?.toolReady,
    ))
      for (const view of VIEWS) {
        openScene()
        await mount(view, { kind, name, content: {} } as Placed)
        const place = PLACES[0]!
        const wrotes = await wrote(async () => {
          await point('move', place, view)
          expect(usePlacementPreview.getState().node).toBeNull()
          await point('click', place, view)
        }, content)
        expect(wrotes).toBe('')
      }
  })
}

/** The pointer of a drag: over `at` in the level, seen from a side, whatever it hits on the way. */
type Grip = { at: Point; face: Point; hits?: string; px: number; alt?: boolean }
/** The pointer's own ray, as the canvas gives it, and what it is aimed at. */
function sightOf({ at, face }: Grip) {
  const poses = worldPoses(nodes(), { explicitParents: true })
  const { position, axes } = poses.pose(level.id)!
  const turned = (v: readonly number[]) =>
    [0, 1, 2].map((i) => axes.reduce((sum, axis, j) => sum + axis[i]! * v[j]!, 0)) as Point
  const world = (v: Point) => turned(v).map((n, i) => n + position[i]!) as Point
  const target = new Vector3(...world(at))
  // Off the face, a little aside and above, as one stands before it.
  const eye = target
    .clone()
    .addScaledVector(new Vector3(...turned(face)), 4)
    .add(new Vector3(...turned([0.5, 0.7, 0.3])))
  return {
    world,
    height: position[1],
    target,
    eye,
    ray: new Ray(eye, target.clone().sub(eye).normalize()),
  }
}
/** The plan as it is drawn on the page: a hundred pixels to the metre. */
const PLAN_PX = 100
const onPage = ({ at, px }: Grip, view: View) =>
  view === '2d'
    ? { clientX: at[0] * PLAN_PX, clientY: at[2] * PLAN_PX }
    : { clientX: px, clientY: 0 }
const planOnPage = {
  getScreenCTM: () => ({ inverse: () => null }),
  ownerSVGElement: {
    getBoundingClientRect: () => ({ left: -1e6, right: 1e6, top: -1e6, bottom: 1e6 }),
    createSVGPoint: () => ({
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: this.x / PLAN_PX, y: this.y / PLAN_PX }
      },
    }),
  },
}
function dragTo(grip: Grip, view: View) {
  const { at, hits } = grip
  const { world, height, target, eye, ray } = sightOf(grip)
  const native = { altKey: !!grip.alt, buttons: 1, ...onPage(grip, view), target: new Element() }
  if (view === '2d') {
    const { target: _, ...moved } = native
    window.dispatchEvent(
      Object.assign(new Event('pointermove'), { ...moved, pointerId: 1, button: -1 }),
    )
    return
  }
  // What stands before it is hit half way there.
  const hitAt = hits ? eye.clone().lerp(target, 0.5) : target
  if (hits)
    emitter.emit('node:move', {
      node: nodes()[hits],
      position: hitAt.toArray(),
      localPosition: [0, 0, 0],
      normal: [0, 0, 1],
      nativeEvent: { nativeEvent: native, ray, distance: ray.origin.distanceTo(hitAt) },
      stopPropagation() {},
    } as never)
  const ground = ray.intersectPlane(new Plane(new Vector3(0, 1, 0), -height), new Vector3())
  if (!ground) return
  emitter.emit('grid:move', {
    position: ground.toArray(),
    localPosition: [at[0], 0, at[2]],
    localRay: { origin: ray.origin.toArray(), direction: ray.direction.toArray() },
    nativeEvent: native,
  } as never)
}
/** What happens in a drag: the pointer goes somewhere, or something else does. */
type Step = Grip | (() => unknown)
/** Takes a node by its grip at `from`, goes through the steps and lets go at the last. */
async function byGrip(id: string, view: View, from: Grip, steps: Step[], snap: 'grid' | 'lines') {
  const target = Object.assign(new Element(), {
    closest: (selector: string) =>
      selector === (view === '2d' ? '[data-pascal-floorplan-2d]' : 'canvas') ? target : null,
  })
  useEditor.setState({ mode: 'select', tool: null })
  await act(async () => useEditor.getState().setMovingNode(nodes()[id] as never))
  const page = document as unknown as { querySelector?: unknown }
  const { querySelector } = page
  if (view === '2d') page.querySelector = () => planOnPage
  const { ray } = sightOf(from)
  const press = {
    ...{ pointerId: 1, button: 0, target, ...onPage(from, view) },
    ...(view === '3d' && {
      ray: { origin: ray.origin.toArray(), direction: ray.direction.toArray() },
    }),
  }
  await mount(view, null, snap, { placementDragMode: true, placementDragPointer: press })
  let last = from
  for (const step of steps)
    if (typeof step === 'function') await act(step)
    else {
      last = step
      await act(async () => dragTo(step, view))
    }
  // The canvas hears what it is told of the pointer, as it hears the pointer.
  const { PointerEvent: native } = globalThis
  globalThis.PointerEvent ??= Event as unknown as typeof PointerEvent
  if (view === '3d')
    target.dispatchEvent = (event) => {
      const over = () => dragTo(last, view)
      window.addEventListener('pointermove', over, true)
      window.dispatchEvent(event)
      window.removeEventListener('pointermove', over, true)
      return true
    }
  const up = Object.assign(new Event('pointerup'), {
    ...{ pointerId: 1, button: 0, altKey: !!last.alt, ...onPage(last, view) },
  })
  Object.defineProperty(up, 'target', { value: target })
  await act(async () => {
    window.dispatchEvent(up)
    await new Promise((done) => setTimeout(done, 1))
  })
  await letGo()
  page.querySelector = querySelector
  globalThis.PointerEvent = native
}
const asSaved = (value: unknown) => JSON.parse(JSON.stringify(value))
/** Every node of `base` is saved as it was. One that was not replaced since needs no look. */
function expectSaved(base: Record<string, AnyNode>) {
  const now = nodes()
  const replaced = Object.keys(base).filter((id) => now[id] !== base[id])
  const only = (all: Record<string, AnyNode>) => replaced.map((id) => all[id] ?? null)
  expect(asSaved(only(now))).toMatchObject(asSaved(only(base)))
}
/** The way along a face from left to right. */
const along = ([x, y, z]: Point): Point =>
  Math.abs(y) > 0.9 || Math.hypot(x, z) < 1e-6
    ? [1, 0, 0]
    : [z / Math.hypot(x, z), 0, -x / Math.hypot(x, z)]
/** What a node is drawn at in the building: its own marks, or where it stands. */
function standing(id: string): Point {
  const node = nodes()[id]!
  const stands = 'center' in node && typeof node.center === 'number' ? node.center : undefined
  const host = nodes()[node.parentId!]
  const poses = worldPoses(nodes(), { explicitParents: true })
  if (stands !== undefined && host) {
    const at = openingHostFrame(host, openingHostFeatures(host)[0]!, stands, 0)!
    return relativeSurfaceFrame(
      { ...at, position: transformPoint(poses.pose(host.id)!, at.position) },
      poses.pose(level.id)!,
    ).position
  }
  // Fields that came back from an edit stand in another order.
  const stored = node as unknown as Record<string, unknown>
  const marks = [...MARKS].flatMap((key) => (stored[key] ? [stored[key]] : []))
  const first = JSON.stringify(marks)
    .match(/-?[\d.]+(?:e-?\d+)?/g)
    ?.map(Number)
  if (!('position' in node) && first)
    return relativeSurfaceFrame(
      {
        ...poses.pose(id)!,
        position: transformPoint(poses.pose(node.parentId!)!, [first[0]!, 0, first[1]!]),
      },
      poses.pose(level.id)!,
    ).position
  return relativeSurfaceFrame(poses.pose(id)!, poses.pose(level.id)!).position
}
/** Where what is moved soon runs into the end of its host. */
const AT_AN_END = new Set([
  'slab edge',
  'countertop',
  // As narrow as a drag: past the end of it nothing holds what is on it.
  'shelf board',
  'wall end',
  'fence end',
  'under a sloped wall top',
  'gable',
  'dormer front',
  'roof eave',
])
const SLOPE: Point = [0, Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)]
const FALLS_OFF = new Set(['slab edge', 'countertop'])
const MARKS = new Set(['center', 'polygon', 'outline', 'start', 'path', 'points'])

/**
 * Every kind taken by its grip, on each host it goes on, from both sides, in both views: let go
 * where it was taken it leaves the scene alone, and it goes the way the pointer does.
 */
const grabTable = (placed: Placed) =>
  test(
    `${placed.name}: taken by its grip`,
    async () => {
      const wrong: string[] = []
      let tried = 0
      const places: (Pointer & { name: string })[] = isDrawn(placed) ? STARTS : PLACES
      for (const place of places) {
        openScene()
        const before = nodes()
        if (isDrawn(placed)) await drawFrom(placed, '3d', place, '', outlinesOf(placed.kind)[0])
        else {
          await mount('3d', placed)
          await point('move', place, '3d')
          await point('click', place, '3d')
          await unmount()
        }
        const made = Object.values(nodes()).find(
          (node) => !before[node.id] && node.type === placed.kind,
        )
        if (!made || !isRegistryMovable(made)) continue
        // An automatically spanned drawing occupies the entire wall. Size it to leave
        // room for the same grip travel in both directions.
        if ('autoSpan' in made && made.autoSpan && recipeOf(made.type))
          useScene.getState().updateNode(made.id, { autoSpan: false, span: 2 })
        // What follows from it is written by itself.
        await act(() => new Promise((done) => setTimeout(done, 1)))
        history().clear()
        const onSlope =
          'surfaceBinding' in made && made.surfaceBinding?.feature.startsWith('slope:')
        const face = onSlope ? SLOPE : (place.face ?? [0, 1, 0])
        // A wall and a fence slide square to themselves.
        const across =
          made.type === 'wall' || made.type === 'fence'
            ? ([made.start[1] - made.end[1], 0, made.end[0] - made.start[0]] as Point)
            : null
        const right = across?.map((v) => v / Math.hypot(...across)) ?? along(face)
        const go = right.map(Math.abs) as Point
        // An upright face has a back; one looked down on has none.
        const sides: Point[] =
          Math.abs(face[1]) < 0.1 ? [face, face.map((v) => -v) as Point] : [face]
        const base = nodes()
        const start = standing(made.id)
        // Taken beside its middle, as a grip is.
        const grip = start.map((v, i) => v + 0.06 * go[i]! + (i === 1 ? 0.05 : 0)) as Point
        const hosted = placed.opens || Math.abs(face[1]) < 0.1
        for (const view of VIEWS)
          for (const [side, from] of (view === '3d' ? sides : [face]).entries())
            for (const hits of view === '3d' && hosted && place.host !== 'fence_t'
              ? [undefined, 'fence_t']
              : [undefined])
              for (const by of [0, 0.4, -0.4])
                for (const snap of by ? (['lines', 'grid'] as const) : (['grid'] as const)) {
                  tried++
                  const was = nodes()
                  const to = grip.map((v, i) => v + by * go[i]!) as Point
                  const taken = { at: grip, face: from, hits, px: 100 }
                  await byGrip(
                    made.id,
                    view,
                    taken,
                    [taken, ...(by ? [{ at: to, face: from, hits, px: 100 + 100 * by }] : [])],
                    snap,
                  )
                  const steps = history().pastStates.length
                  const went = nodes()[made.id]
                    ? standing(made.id).reduce((sum, v, i) => sum + (v - start[i]!) * go[i]!, 0)
                    : Number.NaN
                  const strays = nodes()[made.id]
                    ? Math.hypot(
                        ...standing(made.id).map((v, i) =>
                          // Past the edge it comes down on what is below; a robot always does.
                          i === 1 && (FALLS_OFF.has(place.name) || placed.kind === 'robot')
                            ? 0
                            : v - start[i]! - went * go[i]!,
                        ),
                      )
                    : Number.NaN
                  const how = `${place.name} ${view} ${side ? 'behind' : ''} ${hits ?? ''} ${by} ${snap}`
                  if (!by) {
                    if (steps || !Bun.deepEquals(nodes(), was))
                      wrong.push(`${how}: wrote ${edited(placed.content, was)} in ${steps}`)
                  } else if (
                    // What does not fit there stays; nothing goes the other way or off its host.
                    !(went * by >= -1e-6) ||
                    Math.abs(went) > 0.65 ||
                    strays > 0.3
                  )
                    wrong.push(`${how}: went ${went.toFixed(2)}, aside ${strays.toFixed(2)}`)
                  else if (
                    snap === 'lines' &&
                    !AT_AN_END.has(place.name) &&
                    Math.abs(went - by) > 0.1
                  )
                    wrong.push(`${how}: went only ${went.toFixed(2)}`)
                  if (steps > 1) wrong.push(`${how}: ${steps} steps`)
                  while (history().pastStates.length) await act(async () => history().undo())
                  // An undone shaft keeps the limits its move worked out.
                  expectSaved(base)
                }
        // What goes on meanwhile, and what is passed on the way.
        const went = () =>
          nodes()[made.id]
            ? standing(made.id).reduce((sum, v, i) => sum + (v - start[i]!) * go[i]!, 0)
            : Number.NaN
        const undone = async () => {
          while (history().pastStates.length) await act(async () => history().undo())
          expectSaved(base)
        }
        const to = (by: number, alt = true): Grip => ({
          alt,
          at: grip.map((v, i) => v + by * go[i]!) as Point,
          face,
          px: 100 + 100 * by,
        })
        const elsewhere = places
          .filter(({ host }) => host !== place.host)
          .filter((_, i, all) => i === 0 || i === all.length >> 1)
        for (const view of VIEWS) {
          const how = `${place.name} ${view}`
          const was = nodes()
          await byGrip(
            made.id,
            view,
            to(0, false),
            [
              to(0.1, false),
              ...elsewhere.map((there) => () => point('move', there, view)),
              to(0, false),
            ],
            'grid',
          )
          if (history().pastStates.length || !Bun.deepEquals(nodes(), was))
            wrong.push(`${how}: back at the start wrote ${edited(placed.content, was)}`)
          await undone()
          if (AT_AN_END.has(place.name)) continue
          const drag = async (steps: Step[], snap: 'lines' | 'grid' = 'lines') => {
            await byGrip(made.id, view, to(0, snap !== 'grid'), steps, snap)
            const by = went()
            const updates = Object.values(nodes()).flatMap((node) => {
              const was = base[node.id] as unknown as Record<string, unknown> | undefined
              const data = Object.entries(node).filter(
                ([key, value]) => was && !Bun.deepEquals(value, was[key]),
              )
              return data.length ? [{ id: node.id, data: Object.fromEntries(data) }] : []
            })
            await undone()
            return { by, updates }
          }
          const near = (name: string, by: number, wanted: number) => {
            if (!(Math.abs(by - wanted) < 0.1))
              wrong.push(`${how}: ${name} went ${by.toFixed(2)}, not ${wanted.toFixed(2)}`)
          }
          const once = await drag([to(0.4)])
          near('in one movement', once.by, 0.4)
          const peer = async (updates: { id: string; data: object }[]) =>
            useScene.getState().updateNodes(updates as never)
          const moved = () => peer(once.updates)
          near('moved by a peer', (await drag([to(0.1), moved, to(0.2)])).by, once.by + 0.2)
          // Added to where it is now, or still in hand and nothing saved.
          const added = (name: string, by: number, from: number) =>
            near(name, by, by < from + 0.1 ? from : from + 0.2)
          added('moved by a peer at the end', (await drag([to(0.2), moved])).by, once.by)
          const alt = async () => {
            for (const type of ['keydown', 'keyup'])
              window.dispatchEvent(Object.assign(new Event(type), { key: 'Alt', code: 'AltLeft' }))
          }
          added('and Alt pressed', (await drag([to(0.2), moved, alt])).by, once.by)
          near(
            'moved by a peer and brought back',
            (await drag([to(0.2), moved, to(0)])).by,
            once.by,
          )
          // Off the grid now, and the grid has no say in what is brought back.
          const back = (await drag([to(0.2, false), moved, to(0, false)], 'grid')).by
          if (Math.abs(back - once.by) > 1e-3)
            wrong.push(`${how}: brought back it went ${back.toFixed(3)}, not ${once.by.toFixed(3)}`)
          const host = nodes()[made.parentId!]
          if (!host || host.id === level.id) continue
          const shift = (at: number[]) =>
            at.map((v, i) => v + 0.3 * go[at.length === 2 && i === 1 ? 2 : i]!)
          const pushed = Object.fromEntries(
            Object.entries(host).flatMap(([key, value]) =>
              ['start', 'end', 'position'].includes(key) ? [[key, shift(value as number[])]] : [],
            ),
          )
          if (!Object.keys(pushed).length) continue
          const push = () => peer([{ id: host.id, data: pushed }])
          await act(push)
          const alone = went()
          await undone()
          near('on a host a peer moved', (await drag([to(0.1), push, to(0.2)])).by, alone + 0.2)
          added('on a host moved at the end', (await drag([to(0.2), push])).by, alone)
        }
      }
      const movable = isRegistryMovable({ type: placed.kind, id: 'x' } as never)
      expect(tried > 0).toBe(movable)
      expect(wrong).toEqual([])
    },
    TIMEOUT,
  )

export function placementGrabs() {
  beforeEach(setUp)
  afterEach(tearDown)
  for (const placed of PLACED) grabTable(placed)
  for (const [name, from, to] of [
    ['item', 'item top', 'ground'],
    ['item', 'shelf board', 'ground'],
    ['item', 'countertop', 'ground'],
    ['item', 'ground', 'item top'],
    ['item', 'item top', 'shelf board'],
    ['item for a wall', 'wall front', 'under a sloped wall top'],
    ['window', 'wall front', 'under a sloped wall top'],
    ['window', 'wall front', 'gable'],
    ['door', 'wall front', 'under a sloped wall top'],
  ] as const)
    test(`${name}: taken by its grip from ${from} to ${to}`, async () => {
      openScene()
      const before = nodes()
      const placed = PLACED.find((each) => each.name === name)!
      const [start, end] = [from, to].map((at) => PLACES.find((place) => place.name === at)!)
      await mount('3d', placed)
      await point('move', start!, '3d')
      await point('click', start!, '3d')
      await unmount()
      const made = Object.values(nodes()).find(
        (node) => !before[node.id] && node.type === placed.kind,
      )!
      const face = start!.face ?? [0, 1, 0]
      const drop = { face: [0, 1, 0] as Point, ...end!, px: 500 }
      await byGrip(
        made.id,
        '3d',
        { at: standing(made.id), face, px: 100 },
        [drop, () => point('move', end!, '3d')],
        'lines',
      )
      expect(nodes()[made.id]!.parentId).toBe(end!.host ?? level.id)
      const [x, , z] = standing(made.id)
      expect(Math.hypot(x - end!.at[0], z - end!.at[2])).toBeLessThan(1)
    })
}

/** How far the hit areas of the cross and of an arrow reach, as they are drawn. */
const reachOf = (handle: CanonicalHandleDescriptor) => (isMoveHandle(handle) ? 0.27 : 0.18)
const marks = (handle: CanonicalHandleDescriptor) => gripPart(handle).rank === 0

/** Every kind's grips, as they are placed, seen from near, from far and in the plan: none lies on another. */
export function placementGrips() {
  beforeEach(setUp)
  afterEach(tearDown)
  for (const placed of PLACED)
    test(`${placed.name}: every grip can be taken by its middle`, async () => {
      const wrong: string[] = []
      let seen = 0
      const places: (Pointer & { name: string })[] = isDrawn(placed) ? STARTS : PLACES
      for (const place of places) {
        openScene()
        const before = nodes()
        if (isDrawn(placed)) await drawFrom(placed, '3d', place, '', outlinesOf(placed.kind)[0])
        else {
          await mount('3d', placed)
          await point('move', place, '3d')
          await point('click', place, '3d')
          await unmount()
        }
        const made = Object.values(nodes()).find(
          (node) => !before[node.id] && node.type === placed.kind,
        )
        if (!made) continue
        const scene = createSceneApi(useScene)
        const declared = nodeRegistry.forNode(made)?.handles ?? []
        const handles = withGizmoHandles(
          made,
          (typeof declared === 'function'
            ? declared(made as never, scene)
            : declared) as CanonicalHandleDescriptor[],
        ).filter(
          (handle) =>
            !('visible' in handle && handle.visible?.(made as never, scene) === false) &&
            !('latchGroup' in handle && handle.latchGroup),
        )
        const apart = (
          name: string,
          points: [number, number][],
          reach: (index: number) => number,
          all = handles,
        ) => {
          for (const [i, a] of points.entries())
            for (const [j, b] of points.entries())
              if (j > i && !(marks(all[i]!) && marks(all[j]!))) {
                seen++
                const gap = Math.hypot(a[0] - b[0], a[1] - b[1])
                if (gap < Math.max(GRIP_GAP, 0.8 * (reach(i) + reach(j))) - 0.5)
                  wrong.push(`${place.name} ${name}: ${i} and ${j} ${gap.toFixed(0)} px apart`)
              }
        }
        for (const distance of [6, 40]) {
          const rig = new Group()
          for (const handle of handles) {
            const [root, body, grip] = [new Group(), new Group(), new Group()]
            root.position.fromArray(handle.placement.position(made as never, scene) as Point)
            root.rotation.set(0.3, 0.7, 0)
            body.userData.gripReach = reachOf(handle)
            grip.userData.grip = gripPart(handle)
            rig.add(grip.add(root.add(body)))
          }
          const upright = 'surfaceBinding' in made ? 0.4 : 0.8
          const camera = new PerspectiveCamera(45, 1.6, 0.1, 1000)
          const [x, y, z] = [0, 1, 2].map(
            (axis) =>
              rig.children.reduce(
                (sum, child) => sum + child.children[0]!.position.getComponent(axis),
                0,
              ) / Math.max(1, handles.length),
          ) as Point
          camera.position.set(x + distance * 0.45, y + distance * upright, z + distance * 0.7)
          camera.lookAt(x, y, z)
          camera.updateMatrixWorld(true)
          const size = { width: 1280, height: 800 }
          spaceRigGrips(rig, camera, size)
          rig.updateMatrixWorld(true)
          const at = rig.children.map((child) =>
            child.children[0]!.children[0]!.getWorldPosition(new Vector3()),
          )
          const scale = at.map(
            (point) =>
              400 /
              Math.tan(Math.PI / 8) /
              -point.clone().applyMatrix4(camera.matrixWorldInverse).z,
          )
          apart(
            `at ${distance} m`,
            at.map((point) => {
              const { x, y } = point.clone().project(camera)
              return [(x * size.width) / 2, (y * size.height) / 2]
            }),
            (index) => reachOf(handles[index]!) * scale[index]!,
          )
        }
        const frame = planHandleFrames(made, level.id).node
        const plan = planHandleDescriptors(made, false).flatMap((descriptor) => {
          const projection = projectPlanHandle(descriptor, made, scene, frame)
          return projection.enabled ? [{ descriptor, projection }] : []
        })
        for (const unit of [0.005, 0.04])
          apart(
            `plan ${unit}`,
            spacePlanGrips(plan, unit).map(([x, y], i) => [
              (plan[i]!.projection.position[0] + x) / unit,
              (plan[i]!.projection.position[1] + y) / unit,
            ]),
            () => 0.1 / unit,
            plan.map(({ descriptor }) => descriptor),
          )
      }
      if (seen === 0) console.log('GRIPS none', placed.name)
      expect(wrong).toEqual([])
    }, 60_000)
}

/** Kinds that take long to work out have a part of their own. */
type Part = 'openings' | 'surfaces' | 'site' | 'drawn'
const partOf = (placed: Placed): Part =>
  isDrawn(placed)
    ? 'drawn'
    : placed.opens
      ? 'openings'
      : placed.category === 'site'
        ? 'site'
        : 'surfaces'

export function placementTable(part: Part) {
  beforeEach(setUp)
  afterEach(tearDown)
  for (const placed of PLACED.filter((each) => partOf(each) === part))
    (isDrawn(placed) ? drawnTable : placedTable)(placed)
}
