import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  sceneRegistry,
  useInteractive,
  useLiveNodeOverrides,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import {
  type Aperture,
  buildPortalGraph,
  EXTERIOR,
  type PortalCell,
  type StructuralRecord,
} from '../../engine/portal-graph'
import { planVisibility, type VisibilityView } from '../../engine/visibility-plan'
import { EXTERIOR_GLASS_CULL_HULL_ENTER_M } from '../../lib/daylight/material-hooks'
import {
  createExteriorGlassPortalPolicy,
  createPaneCertificate,
  GLASS_LOOKAHEAD_M,
  openingPortal,
  wallOpenings,
} from './portal-glass-policy'

const REACH = EXTERIOR_GLASS_CULL_HULL_ENTER_M + GLASS_LOOKAHEAD_M
const id = 'window_a' as WindowNode['id']
const pane: Aperture = {
  kind: 'glass',
  from: 'near',
  to: EXTERIOR,
  bounds: [0, 1, 0, 2, 2, 0.1],
  openings: [id],
}
const eye = (z: number): VisibilityView => ({
  epoch: 1,
  viewKey: 'eye',
  frame: 1,
  pose: [1, 1.5, z],
  pass: 'beauty',
})
const certified = () => true
const outdoors = { cameraOutside: true, perspective: true, certified }

const reset = () => {
  sceneRegistry.clear()
  useInteractive.setState({ windows: {}, windowAnimations: {} })
  useLiveNodeOverrides.setState({ overrides: new Map() })
}
beforeEach(reset)
afterEach(reset)

test('facade glass closes past the mirror ramp, and only for a perspective eye outdoors', () => {
  const policy = createExteriorGlassPortalPolicy(outdoors)
  expect(policy(pane, eye(0.1 + REACH))).toBe(true)
  expect(policy({ ...pane, from: EXTERIOR, to: 'near' }, eye(-REACH))).toBe(true)
  expect(policy(pane, eye(0.1 + REACH - 0.01))).toBe(false)
  expect(policy(pane, eye(0.1 + EXTERIOR_GLASS_CULL_HULL_ENTER_M))).toBe(false)
  for (const over of [
    { cameraOutside: false },
    { perspective: false },
    { certified: () => false },
    { lookaheadOffsetM: 70 },
  ])
    expect(createExteriorGlassPortalPolicy({ ...outdoors, ...over })(pane, eye(100))).toBe(false)
  const bare = createExteriorGlassPortalPolicy({ cameraOutside: true, perspective: true })
  expect(bare(pane, eye(100))).toBe(false)
  // A negative margin may not move the limit inside the ramp.
  const eager = createExteriorGlassPortalPolicy({ ...outdoors, lookaheadOffsetM: -20 })
  expect(eager(pane, eye(30))).toBe(false)

  for (const over of [
    { bounds: undefined },
    { bounds: [0, 1, 0, Number.NaN, 2, 0.1] as const },
    { to: 'other' },
    { kind: 'opening' as const },
    { kind: 'door' as const },
  ])
    expect(policy({ ...pane, ...over }, eye(100)), JSON.stringify(over)).toBe(false)
  expect(policy(pane, { ...eye(100), pose: [1, Number.NaN, 100] })).toBe(false)
})

test('rooms of one facade close one by one, and nothing outdoors is ever hidden', () => {
  const room = (key: string, z: number): PortalCell => ({
    kind: 'cell',
    id: key,
    complete: true,
    bounds: [0, 0, z, 4, 3, z + 4],
  })
  const window = (from: string, z: number): StructuralRecord => ({
    ...pane,
    from,
    bounds: [4, 1, z + 1, 4.1, 2, z + 3],
  })
  const graph = buildPortalGraph(1, [
    room('near', 0),
    room('far', -30),
    window('near', 0),
    window('far', -30),
  ])
  const items = [
    { handle: 1, bounds: [1, 0, 1, 2, 1, 2] as const, cells: ['near'] },
    { handle: 2, bounds: [1, 0, -29, 2, 1, -28] as const, cells: ['far'] },
    // A terrace chair, a car, and a planter that leans into a room.
    { handle: 3, bounds: [5, 0, -29, 6, 1, -28] as const },
    { handle: 4, bounds: [20, 0, -60, 24, 2, -58] as const, cells: [EXTERIOR] },
    { handle: 5, bounds: [3, 0, -29, 5, 1, -28] as const, cells: ['far', EXTERIOR] },
  ]
  const shown = (z: number, over: object = {}) => {
    const policy = createExteriorGlassPortalPolicy({ ...outdoors, ...over })
    const view = { ...eye(z), pose: [30, 1.6, z] as const }
    const previous = planVisibility(view, items, graph, policy)
    return [...planVisibility({ ...view, frame: 2, previous }, items, graph, policy).visible]
  }
  expect(shown(10)).toEqual([1, 3, 4, 5])
  expect(shown(100)).toEqual([3, 4, 5])
  expect(shown(100, { cameraOutside: false })).toEqual([1, 2, 3, 4, 5])
  expect(shown(100, { perspective: false })).toEqual([1, 2, 3, 4, 5])
  // 37 m from the far pane: both rooms are back.
  expect(shown(0)).toEqual([1, 2, 3, 4, 5])
})

function mountPane(over: object = {}) {
  const root = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshBasicMaterial({ visible: false }),
  )
  const part = (slotId: string, material: THREE.Material) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material)
    mesh.userData.slotId = slotId
    root.add(mesh)
  }
  const material = new THREE.MeshStandardMaterial({ transparent: true, roughness: 0.1, ...over })
  material.userData.isOpeningGlass = true
  part('glass', material)
  part('frame', new THREE.MeshStandardMaterial())
  sceneRegistry.nodes.set(id, root)
  return material
}

test('only shut, flat windows of smooth opening glass are certified', () => {
  const node = (over: object = {}) => WindowNode.parse({ id, parentId: 'wall_a', ...over })
  const holds = (over: object = {}) => createPaneCertificate({ [id]: node(over) })(pane)
  expect(holds()).toBe(false)
  const material = mountPane()
  expect(holds()).toBe(true)
  for (const over of [
    { windowType: 'louvered' },
    { windowType: 'bay' },
    { openingKind: 'opening' },
    { openingShape: 'arch' },
    { operationState: 0.3 },
    { visible: false },
  ])
    expect(holds(over), JSON.stringify(over)).toBe(false)
  expect(createPaneCertificate({})(pane)).toBe(false)
  expect(createPaneCertificate({ [id]: node() })({ ...pane, openings: undefined })).toBe(false)

  useInteractive.getState().setWindowOpenState(id as AnyNodeId, { operationState: 0.2 })
  expect(holds()).toBe(false)
  useInteractive.setState({ windows: {} })
  // Frost keeps 5% of the room in sight, and glass that is not on the facade never turns opaque.
  material.roughness = 0.6
  expect(holds()).toBe(false)
  material.roughness = 0.1
  material.userData.isOpeningGlass = false
  expect(holds()).toBe(false)
})

test('a cut is named after what fills it, and a mixed wall is left open', () => {
  const door = DoorNode.parse({ id: 'door_a' })
  const window = WindowNode.parse({ id })
  const french = DoorNode.parse({
    id: 'door_glass',
    segments: [{ ...door.segments[0]!, type: 'glass' }],
  })
  expect(openingPortal(door)).toEqual({ kind: 'door', openings: [door.id] })
  expect(openingPortal(window)).toEqual({ kind: 'glass', openings: [id] })
  expect(openingPortal(french)).toEqual({ kind: 'opening' })
  expect(openingPortal(undefined)).toEqual({ kind: 'opening' })
  const nodes = Object.fromEntries([door, window, french].map((n) => [n.id, n as AnyNode]))
  const wall = (children: string[]) =>
    WallNode.parse({ id: 'wall_a', start: [0, 0], end: [4, 0], children })
  expect(wallOpenings(wall([door.id]), nodes, 3)).toEqual([door.id])
  expect(wallOpenings(wall([id]), nodes, 3)).toEqual([id])
  for (const children of [[], [door.id, id], [door.id, french.id], [door.id, 'item_x']])
    expect(wallOpenings(wall(children), nodes, 3)).toBeUndefined()
})
