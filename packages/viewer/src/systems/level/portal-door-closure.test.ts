import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  sceneRegistry,
  toggleDoorOpenState,
  useInteractive,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import {
  buildPortalGraph,
  type PortalCell,
  type StructuralRecord,
  type WorldBox,
} from '../../engine/portal-graph'
import {
  planVisibility,
  type VisibilityPlan,
  type VisibilityView,
} from '../../engine/visibility-plan'
import {
  createClosedDoorPolicy,
  DOOR_PREOPEN_M,
  isDoorShut,
  isOpaqueLeafDoor,
  isOpaqueLeafDrawn,
  isWallClosedOpaqueDoor,
} from './portal-door-closure'

const id = 'door_leaf' as DoorNode['id']
const bounds: WorldBox = [5, 0, -0.5, 5.2, 2.1, 0.5]
const far = [0, 1.6, 0] as const
const shut = { doors: {}, doorAnimations: {} }
const makeDoor = (over: object = {}) => DoorNode.parse({ id, parentId: 'wall_a', ...over })
const makeWall = (over: object = {}) =>
  WallNode.parse({ id: 'wall_a', start: [5, -4], end: [5, 4], children: [id], ...over })
const table = (...nodes: AnyNode[]) => Object.fromEntries(nodes.map((n) => [n.id, n]))
const glass = { ...makeDoor().segments[0]!, type: 'glass' as const }

const reset = () => {
  sceneRegistry.clear()
  useInteractive.setState({ doors: {}, doorAnimations: {} })
  useLiveNodeOverrides.setState({ overrides: new Map() })
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
}
beforeEach(reset)
afterEach(reset)

/** A mounted leaf, drawn as the door system draws it: an unseen hit box over its visible parts. */
function mountLeaf(material: THREE.Material = new THREE.MeshStandardMaterial()) {
  const root = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshBasicMaterial({ visible: false }),
  )
  const leaf = new THREE.Mesh(new THREE.BoxGeometry(), material)
  leaf.userData.slotId = 'panel'
  root.add(leaf)
  sceneRegistry.nodes.set(id, root)
  return { root, leaf }
}

test('only a wall of solid, shut doors out of reach is closed', () => {
  const closed = (door: AnyNode, wall = makeWall(), states: object = shut, eye = far) =>
    isWallClosedOpaqueDoor(wall, table(door), states as typeof shut, eye, bounds, 3)
  expect(closed(makeDoor())).toBe(true)
  for (const doorType of ['double', 'french', 'pocket'])
    expect(closed(makeDoor({ doorType }))).toBe(true)

  for (const over of [
    { segments: [glass] },
    { segments: [...makeDoor().segments, glass] },
    { segments: [{ ...glass, type: 'empty' }] },
    { segments: [] },
    { openingKind: 'opening' },
    { openingShape: 'arch' },
    { sidelightLeft: 0.3 },
    { transomHeight: 0.4 },
    { visible: false },
    { swingAngle: 0.5 },
    { doorType: 'pocket', operationState: 0.2 },
    // These leave a joint, or a gap beside the wall, when they are shut.
    { doorType: 'barn' },
    { doorType: 'folding' },
    { doorType: 'garage-rollup' },
  ])
    expect(closed(makeDoor(over)), JSON.stringify(over)).toBe(false)

  for (const over of [
    { wallType: 'curtain' },
    { wallType: 'railing' },
    { curveOffset: 1 },
    { height: 2.4 },
    { visible: false },
    { children: [] },
    { children: [id, 'door_missing'] },
  ])
    expect(closed(makeDoor(), makeWall(over)), JSON.stringify(over)).toBe(false)

  const pane = WindowNode.parse({ id: 'window_a', parentId: 'wall_a' })
  const ajar = DoorNode.parse({ id: 'door_ajar', parentId: 'wall_a', swingAngle: 0.1 })
  for (const other of [pane, ajar]) {
    const wall = makeWall({ children: [id, other.id] })
    expect(isWallClosedOpaqueDoor(wall, table(makeDoor(), other), shut, far, bounds, 3)).toBe(false)
  }
})

test('a wall is never closed without bounds, or from within reach of the door', () => {
  const wall = makeWall()
  const nodes = table(makeDoor())
  const at = (x: number, box: WorldBox | undefined = bounds) =>
    isWallClosedOpaqueDoor(wall, nodes, shut, [x, 1, 0], box, 3)
  expect(DOOR_PREOPEN_M).toBeGreaterThan(2.5)
  expect(at(5 - DOOR_PREOPEN_M)).toBe(true)
  expect(at(5 - DOOR_PREOPEN_M + 0.001)).toBe(false)
  expect(at(5.2 + DOOR_PREOPEN_M - 0.001)).toBe(false)
  expect(isWallClosedOpaqueDoor(wall, nodes, shut, far, undefined, 3)).toBe(false)
  expect(at(0, [5, 0, 0, Number.NaN, 2, 1])).toBe(false)
})

test('a door counts as open from the moment its swing is queued until it is back in its frame', () => {
  const door = makeDoor()
  useScene.setState({ nodes: table(door) as Record<AnyNodeId, AnyNode> })
  const now = () => isDoorShut(door, useInteractive.getState())
  expect(now()).toBe(true)
  toggleDoorOpenState(id, { persist: false })
  expect(useInteractive.getState().doors[id]).toBeUndefined()
  expect(now()).toBe(false)
  useInteractive.getState().cancelDoorAnimation(id)
  expect(now()).toBe(true)
  for (const [swingAngle, expected] of [
    [1.2, false],
    [-0.01, false],
    [0.0005, true],
  ] as const) {
    useInteractive.getState().setDoorOpenState(id, { swingAngle })
    expect(now()).toBe(expected)
  }
})

test('the leaf has to be drawn, whole and opaque', () => {
  expect(isOpaqueLeafDoor(makeDoor())).toBe(true)
  expect(isOpaqueLeafDrawn(id)).toBe(false)
  const { root, leaf } = mountLeaf()
  expect(isOpaqueLeafDrawn(id)).toBe(true)
  leaf.material = new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.4 })
  expect(isOpaqueLeafDrawn(id)).toBe(false)
  leaf.material = new THREE.MeshStandardMaterial()
  leaf.material.userData.isGlass = true
  expect(isOpaqueLeafDrawn(id)).toBe(false)
  leaf.material = new THREE.MeshStandardMaterial()
  root.visible = false
  expect(isOpaqueLeafDrawn(id)).toBe(false)
  root.visible = true
  root.remove(leaf)
  expect(isOpaqueLeafDrawn(id)).toBe(false)
})

const room = (key: string, x: number): PortalCell => ({
  kind: 'cell',
  id: key,
  complete: true,
  bounds: [x, 0, -4, x + 5, 3, 4],
})
const records: StructuralRecord[] = [
  room('hall', 0),
  room('bath', 5.1),
  { kind: 'door', from: 'hall', to: 'bath', bounds, openings: [id] },
]
const tub = { handle: 7, bounds: [7, 0, -1, 8, 1, 1] as const, cells: ['bath'] }

test('the room behind a shut door is culled, and drawn on the very frame of a swing or an approach', () => {
  mountLeaf()
  const nodes = table(makeDoor())
  useScene.setState({ nodes: nodes as Record<AnyNodeId, AnyNode> })
  // One graph throughout: nothing here waits for the structure to be read again.
  const graph = buildPortalGraph(1, records)
  let previous: VisibilityPlan | undefined
  let frame = 0
  const visible = (pose: VisibilityView['pose'] = [1, 1.6, 0]) => {
    previous = planVisibility(
      { epoch: 1, viewKey: 'eye', frame: ++frame, pose, pass: 'beauty', previous },
      [tub],
      graph,
      createClosedDoorPolicy(nodes),
    )
    return previous.visible.has(tub.handle)
  }
  expect(visible()).toBe(true)
  expect(visible()).toBe(false)
  toggleDoorOpenState(id, { persist: false })
  expect(visible()).toBe(true)
  useInteractive.getState().cancelDoorAnimation(id)
  visible()
  expect(visible()).toBe(false)
  expect(visible([5 - DOOR_PREOPEN_M + 0.01, 1.6, 0])).toBe(true)
  visible()
  expect(visible()).toBe(false)
  useLiveNodeOverrides.setState({ overrides: new Map([[id, { width: 2 }]]) as never })
  expect(visible()).toBe(true)
})

test('a door without a certificate stays open', () => {
  mountLeaf()
  const policy = createClosedDoorPolicy(table(makeDoor()))
  const link = { kind: 'door', from: 'hall', to: 'bath', bounds, openings: [id] } as const
  const eye = { pose: far }
  expect(policy(link, eye)).toBe(true)
  expect(policy({ ...link, openings: undefined }, eye)).toBe(false)
  expect(policy({ ...link, openings: [id, 'door_gone'] }, eye)).toBe(false)
  expect(policy({ ...link, bounds: undefined }, eye)).toBe(false)
  expect(policy({ ...link, kind: 'opening' }, eye)).toBe(false)
  expect(createClosedDoorPolicy(table(makeDoor({ segments: [glass] })))(link, eye)).toBe(false)
})

test('a round leaf shuts its room as a square one does, unless it is a passage', () => {
  expect(isOpaqueLeafDoor(makeDoor({ openingShape: 'circle' }))).toBe(true)
  expect(isOpaqueLeafDoor(makeDoor({ openingShape: 'circle', openingKind: 'opening' }))).toBe(false)
  expect(isOpaqueLeafDoor(makeDoor({ openingShape: 'circle', transomHeight: 0.3 }))).toBe(false)
})
