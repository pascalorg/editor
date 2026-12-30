import { afterEach, expect, spyOn } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  CabinetModuleNode,
  CabinetNode,
  changedNodeKeys,
  DoorNode,
  editRecord,
  ItemNode,
  nodeRegistry,
  recordBase,
  SlabNode,
  useDrawnOverrides,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  getSavedSceneDocument,
  sfxEmitter,
  ToolManager,
  useAlignmentGuides,
  useEditor,
  usePlacementPreview,
  usePlacementTyping,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { isValidElement, type ReactNode } from 'react'
import { type Mesh, Ray, Raycaster } from 'three'
import * as stretch from '../cabinet/continuous-placement'
import * as geometry from '../cabinet/geometry'
import { beginKitchenPlacement } from '../cabinet/kitchen-placement'
import status from '../cabinet/placement-status'
import placementType from '../cabinet/placement-type'
import type { CabinetPresetId } from '../cabinet/presets'
import { runLocalToPlan } from '../cabinet/run-layout'
import { resolveCabinetWorldTransform } from '../cabinet/run-ops'
import * as stage from '../cabinet/stage-edit'
import { type DrawnView, openView, peerEdit, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'
import { boxAsset, paintFrame, stubHtml } from './harness'

type At = [number, number]
type Layout = '3d' | '2d' | 'split'
const wall = (start: At = [0, 0], end: At = [6, 0], curveOffset = 0) =>
  WallNode.parse({ parentId: level.id, start, end, thickness: 0.2, height: 3, curveOffset })
const back = wall()
const nodes = () => getSavedSceneDocument().nodes
const saved = (): ReturnType<typeof nodes> => JSON.parse(JSON.stringify(nodes()))
const runs = () => Object.values(nodes()).filter((n): n is CabinetNode => n.type === 'cabinet')
const parts = () =>
  Object.values(nodes()).filter((n): n is CabinetModuleNode => n.type === 'cabinet-module')
const preview = usePlacementPreview.getState
const typing = usePlacementTyping.getState
const steps = () => useScene.temporal.getState().pastStates.length
const selection = () => useViewer.getState().selection.selectedIds
let view: DrawnView | undefined
export function installCabinetView() {
  afterEach(async () => {
    await view?.close()
    view = undefined
    placementType.getState().setType('cabinet')
  })
  installEditorScene()
}
async function open(
  layout: Layout,
  entries: AnyNode[] = [],
  continuous = true,
  preset: CabinetPresetId = 'base-door',
) {
  storey(entries, layout)
  beginKitchenPlacement(preset)
  useEditor.getState().setSnappingMode('item', 'grid')
  if (continuous) useEditor.getState().setContinuation('cabinet', 'continuous')
  useEditor.setState({ gridSnapStep: 0.5, magneticSnap: true, isFloorplanHovered: layout === '2d' })
  // openView already mounts the families. Only mount a second input owner for a registry tool.
  // Keep the canvas host in plan-only layout too. Only the SVG receives pointer events there.
  const also = nodeRegistry.get('cabinet')?.tool ? <ToolManager /> : null
  view = await openView(layout === '2d' ? 'split' : layout, { also })
  const mounted = view
  return { ...mounted, ...pane(mounted, layout === '2d'), before: saved() }
}
// Compare the entire published edit, including the identities of the modules and any shifts,
// on the event that actually writes. A mesh release may win the race with browser click.
async function checkPlacement(send: () => Promise<unknown>) {
  const before = useScene.getState().nodes
  const { node, contextNodes } = preview()
  await send()
  const after = useScene.getState().nodes
  if (!node || before === after) return
  const shown = new Map([node, ...contextNodes].map((n) => [n.id, n]))
  for (const id of changedNodeKeys(before, after)) {
    const savedNode = after[id]
    if (savedNode && !before[id]) expect(shown.get(savedNode.id)).toEqual(savedNode)
  }
  for (const draft of shown.values()) {
    // A rename by a peer passes through a still click.
    const previous = before[draft.id]
    expect(clean(after[draft.id])).toEqual(
      clean(previous ? { ...draft, name: previous.name } : draft),
    )
  }
}
function pane(mounted: DrawnView, plan: boolean) {
  const send = plan ? mounted.plan!.event : mounted.canvas!.event
  const event = async (type: string, at: At, extra = {}) => {
    const fire = () =>
      send(type, at, { detail: 1, buttons: type === 'pointerdown' ? 1 : 0, ...extra })
    if (type === 'pointerup' || type === 'click' || type === 'dblclick') await checkPlacement(fire)
    else await fire()
    await act(async () => paintFrame())
  }
  const move = (at: At, extra = {}) => event('pointermove', at, extra)
  const press = async (at: At, extra = {}) => {
    for (const type of ['pointerdown', 'pointerup', 'click']) await event(type, at, extra)
  }
  const click = async (at: At, extra = {}) => {
    await move(at, extra)
    await press(at, extra)
  }
  const key: DrawnView['key'] = (value, options) =>
    value === 'Enter'
      ? checkPlacement(() => mounted.key(value, options))
      : mounted.key(value, options)
  const keys = async (...input: string[]) => {
    for (const value of input) await key(value)
  }
  const tap = async (key: string) => {
    const target = mounted.plan ?? mounted.canvas!
    await mounted.key(key)
    await act(async () => target.press(target.keyEvent('keyup', key, {})))
  }
  return { click, move, press, event, key, keys, tap }
}
const start: At = [0.75, 0.4],
  end: At = [3, 0.4],
  turn: At = [3.3, 2.7]
const clean = (v: unknown) =>
  JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'number' ? +x.toFixed(7) : x)))
// Measure the visible span of new modules in the actual run, including a nested return.
function ghost() {
  const run = preview().node as CabinetNode | null
  if (!run || useEditor.getState().getContinuation('cabinet') !== 'continuous') return run
  const original = useScene.getState().nodes
  const scene = editRecord(original)
  for (const n of preview().contextNodes) scene[n.id] = n
  const modules = run.children.flatMap((id) =>
    !original[id] && scene[id] ? [scene[id] as CabinetModuleNode] : [],
  )
  if (!modules.length) return run
  const left = Math.min(...modules.map((m) => m.position[0] - m.width / 2))
  const right = Math.max(...modules.map((m) => m.position[0] + m.width / 2))
  const pose = resolveCabinetWorldTransform(run, scene)
  return {
    ...run,
    width: right - left,
    rotation: pose.rotation,
    position: runLocalToPlan(pose, [(left + right) / 2, 0, modules[0]!.position[2]]),
  }
}
const dims = () => preview().dimensions.map((d) => d.id)
// Name generated ids in tree order, including identities shared between compartment
// stacks. Fingerprint every saved field and reference. Peer snapshots reorder the dictionary.
// Only round the projection error from canvas rays.
function graph() {
  const { nodes: scene, rootNodeIds } = getSavedSceneDocument()
  const all: AnyNode[] = []
  function visit(id: AnyNodeId) {
    const n = scene[id]!
    if (n.id !== id) throw new Error('Saved node under the wrong key')
    all.push(n)
    if ('children' in n && Array.isArray(n.children)) for (const child of n.children) visit(child)
  }
  for (const id of rootNodeIds) visit(id)
  expect(new Set(all).size).toBe(Object.keys(scene).length)
  const names = new Map<string, string>()
  for (const n of all) {
    names.set(n.id, n.type + names.size)
    if (n.type === 'cabinet-module')
      for (const part of n.stack ?? [])
        if (!names.has(part.id)) names.set(part.id, `part${names.size}`)
  }
  const json = JSON.stringify([rootNodeIds, all], (_, v) => {
    if (typeof v === 'number') return +v.toFixed(7)
    if (typeof v === 'string') return names.get(v) ?? v
    if (v && typeof v === 'object' && !Array.isArray(v))
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b, 'en')))
    return v
  })
  return Bun.hash(json).toString(16)
}
function neighbor(tight = false, depth = 0.6) {
  const run = CabinetNode.parse({
    name: 'Counter',
    parentId: level.id,
    position: [2, 0, 0.1 + depth / 2],
    width: 1,
    depth,
  })
  const modules = [-0.25, 0.25].map((x) =>
    CabinetModuleNode.parse({
      parentId: run.id,
      position: [x, 0.1, 0],
      width: 0.5,
      depth,
      showPlinth: false,
      withCountertop: false,
    }),
  )
  return [
    back,
    run,
    ...modules,
    ...(tight ? [wall([1.4, 0], [1.4, 2]), wall([2.6, 0], [2.6, 2])] : []),
  ]
}
const recordings = {
  L: '4cdb1f226dd39dee',
  U: 'd90210b0e4319fc1',
  alt: '9cb7be375a265595',
  angled: '3fdce6b5d988d31f',
  around: '1143b15ea7af75a',
  'base-door': 'd1bd90107d845037',
  behind: 'bb6b6a3d9bd0ec0c',
  beside: 'e4a9bb084511003e',
  blocked: 'b0d1504300b67cc2',
  byWindow: '14d27100ea701ac3',
  clearSaved: '6b9de96e571fe1cc',
  'cooktop-gas': 'abf4abec0514234',
  'cooktop-induction': '604e3808e1d1d4cf',
  correct: '3dca153a106b660',
  counter: 'b94738dbaaeafd4f',
  curve: 'df1e237357f0288c',
  deepCorner: '2750eb74d4b2cf47',
  deepLine: '9090a60b717d5065',
  dishwasher: 'ee8263132d99ef9c',
  door: '397cb78099ea206',
  'drawer-base': '45abb4a60398a1aa',
  fits: 'af86f7fc2c09c852',
  freeIsland: '981a92663c3a13da',
  'fridge-single': '23bbe5ed82b66b19',
  gap: 'f22933ec3be27b9c',
  gapSaved: 'aa4939e2e9225538',
  high: '844b038022f3d17c',
  insideLeft: '5f892b2f437537fb',
  island: 'a28ffecd55d5fe74',
  islandCorner: '4f1734a1e9317bb0',
  islandLine: '779485677dafbf89',
  itemHit: 'f1ecf41ced4d3d32',
  left: 'c2ad47474116f000',
  line: 'c0dc9c60d62d7e6c',
  low: 'd82c265d26e4a707',
  moved: '94d693a1df352a4d',
  movedInsert: 'eb6673d2dd05da97',
  'neighbor-delete': 'b33bfa739dcaba54',
  'neighbor-edit': '142ee8c68f88a1f0',
  'neighbor-move': '71c28bbc1fb849f4',
  nextPlaced: '5a91010c7483eeb1',
  offset: '3054c9bc4b66682c',
  otherStorey: '7291227d975aae6a',
  'oven-tower': 'd787e37f004fd3a5',
  pantryRun: '1b0da41f59069522',
  remainder: '879bb2db406af198',
  right: '1c4115bc03c50389',
  room: '5fc17d7fe54af42f',
  'run-delete': '818c264ca18c268d',
  'run-edit': '6625a58307607205',
  'run-move': '11151f2d25c1db27',
  shorter: '9764b4a2d25e2a28',
  'sink-base': '3a8667a35427cf2c',
  sized: 'a23692939a31df6',
  slabCanvas: 'cddef965d95c547b',
  slabPlan: 'c806c0b50877169',
  straight: '4634dce0e51fafed',
  supportCanvas: 'd506d41e9abb1dc2',
  supportPlan: 'f753bb10d0ea44c3',
  'tall-pantry': 'dda3ff1523f39604',
  thirtyInches: '79aee91889e6bfe',
  translated: 'b0a95b24ae868fa5',
  turned: '505eb98bb9ae81c0',
  two: '3897f81dd4d1e56b',
  twoFeet: '9920f31828267a3',
  typedInches: '362d9918f7a12a12',
  typedIsland: '3120a157aa631584',
  upperCanvas: '9618e5150342567b',
  upperPlan: 'a599e1cec95f7bf8',
  upperRun: 'df0789182a09deb7',
  wall: '6a7247c5c057a634',
  'wall-cabinet': 'c3dba4b35930614d',
  'wall-delete': '6c86a431a058af9a',
  'wall-edit': '9e0f11e00ad175bd',
  'wall-move': 'd5a8d254170cca1',
  wallGoneLeg: '9bc2b104fd9e3b4e',
  wallHit: 'a222364237942633',
  wallIsland: 'bcace789609b849d',
  wallTop: '9ef09aa42703bbfd',
}
function expectSave(name: keyof typeof recordings) {
  expect(graph()).toBe(recordings[name])
}
const windowAt = (bottom: number) =>
  WindowNode.parse({
    parentId: back.id,
    wallId: back.id,
    position: [1.65, bottom + 0.5, 0],
    width: 0.9,
    height: 1,
  })
const door = DoorNode.parse({
  parentId: back.id,
  wallId: back.id,
  position: [1.65, 1, 0],
  width: 0.9,
  height: 2,
})
const cornerReason = 'This corner does not fit here. Shorten the run or turn the other way.'
const openingReason = 'Placement blocked: overlaps a wall opening'
const sizeFields = ['cabinet-width', 'cabinet-depth', 'cabinet-height']
const free: At = [2, 2],
  gap: At = [2, 0.4]
const line = async (v: Awaited<ReturnType<typeof open>>) => {
  await v.click(start)
  await v.click(end)
}
async function change(node: AnyNode, patch: Record<string, unknown> | null) {
  await peerEdit(({ nodes }) => {
    if (patch) Object.assign(nodes[node.id]!, patch)
    else {
      const parent = nodes[node.parentId!] as typeof level
      parent.children = parent.children.filter((id) => id !== node.id)
      const remove = (n: AnyNode) => {
        if ('children' in n && Array.isArray(n.children))
          for (const id of n.children) remove(nodes[id]!)
        delete nodes[n.id]
      }
      remove(nodes[node.id]!)
    }
  })
}
function selected() {
  expect(useEditor.getState()).toMatchObject({ mode: 'select', tool: null })
  expect(selection()).toEqual([parts().at(-1)!.id])
  expect(steps()).toBe(1)
  expect(ghost()).toBeNull()
}
const blur = async (v: DrawnView) =>
  act(async () => {
    if (v.plan) v.plan.dom.dispatchEvent(new v.plan.dom.Event('blur'))
    else window.dispatchEvent(new Event('blur'))
  })
function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children)
  return typeof node === 'string' ? node : ''
}
export async function measureHover(
  layout: Layout,
  check: (
    count: (at: At) => Promise<unknown[]>,
    v: Awaited<ReturnType<typeof open>>,
    oscillate: (a: At, b: At) => Promise<void>,
  ) => Promise<void>,
) {
  const items = Array.from({ length: 1993 }, (_, i) =>
    ItemNode.parse({
      parentId: level.id,
      asset: boxAsset,
      position: [10 + (i % 50), 0, 10 + Math.floor(i / 50)],
    }),
  )
  const v = await open(layout, [...neighbor(), ...items], false)
  const scene = useScene.getState().nodes
  expect(Object.keys(scene)).toHaveLength(2000)
  const scans = spyOn(Object, 'values')
  const picks = spyOn(Ray.prototype, 'intersectBox')
  const rays = spyOn(Raycaster.prototype, 'intersectObjects')
  const plans = spyOn(stage, 'stageSceneEdit')
  const spans = spyOn(stretch, 'planCabinetContinuousStretch')
  const stores = [
    useScene,
    useViewer,
    useEditor,
    usePlacementPreview,
    usePlacementTyping,
    useAlignmentGuides,
    status,
    useLiveNodeOverrides,
  ]
  const writes = stores.map(() => 0)
  const stops = stores.map((s, i) =>
    s.subscribe(() => {
      writes[i]!++
    }),
  )
  const builds = spyOn(geometry, 'buildCabinetGeometry')
  const siblings = spyOn(useScene.document, 'byParent')
  let invalidations = 0
  stops.push(
    useDrawnOverrides.subscribe((now, before) => {
      if (now.overrides !== before.overrides) invalidations++
    }),
  )
  const spies = [picks, rays, plans, spans, scans, builds, siblings]
  try {
    const count = async (at: At) => {
      const scene = useScene.getState().nodes
      writes.fill(0)
      for (const spy of spies) spy.mockClear()
      await v.move(at)
      return [
        picks.mock.calls.length,
        rays.mock.calls.length,
        plans.mock.calls.length,
        spans.mock.calls.length,
        scans.mock.calls.filter(([obj]) => obj === scene || recordBase(obj) === scene).length,
        [...writes],
      ]
    }
    const costs: { invalidations: number; builds: number }[] = []
    await check(count, v, async (a, b) => {
      await v.move(a)
      const short = ghost()!.children.length
      await v.move(b)
      const long = ghost()!.children.length
      expect(long).toBeGreaterThan(short)
      for (const [at, length] of [
        [a, short],
        [b, long],
      ] as const) {
        invalidations = 0
        expect((await count(at)).slice(0, 5)).toEqual([0, 0, 1, 1, 0])
        expect(ghost()!.children).toHaveLength(length)
        expect(siblings.mock.calls.filter(([id]) => id === level.id)).toHaveLength(0)
        costs.push({ invalidations, builds: builds.mock.calls.length })
      }
    })
    expect(costs).toEqual(Array(6).fill({ invalidations: 0, builds: 0 }))
  } finally {
    for (const stop of stops) stop()
    for (const spy of spies) spy.mockRestore()
  }
}
const colors = (v: DrawnView) => {
  const seen = new Set<string>()
  v.canvas!.scene().traverse((object) => {
    const m = (object as Mesh).material
    if (m && !Array.isArray(m) && 'color' in m)
      seen.add((m.color as import('three').Color).getHexString())
  })
  return [...seen]
}

export {
  back,
  blur,
  change,
  clean,
  colors,
  cornerReason,
  dims,
  door,
  end,
  expectSave,
  free,
  gap,
  ghost,
  line,
  neighbor,
  nodes,
  open,
  openingReason,
  pane,
  parts,
  preview,
  runs,
  saved,
  selected,
  selection,
  sizeFields,
  start,
  steps,
  turn,
  typing,
  wall,
  windowAt,
}

export function slab(elevation: number) {
  return SlabNode.parse({
    parentId: level.id,
    elevation,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 6],
      [0, 6],
    ],
  })
}
export async function captureFeedback(actions: () => Promise<void>) {
  const heard: string[] = []
  const labels: string[] = []
  const listen = (name: string) => {
    heard.push(name)
  }
  const html = stubHtml(({ children }) => {
    labels.push(textOf(children))
    return null
  })
  sfxEmitter.on('*', listen)
  try {
    await actions()
    return { heard, labels }
  } finally {
    html.mockRestore()
    sfxEmitter.off('*', listen)
  }
}
