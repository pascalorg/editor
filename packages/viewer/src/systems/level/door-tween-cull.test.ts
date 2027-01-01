import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  DoorNode,
  ItemNode,
  LevelNode,
  RoofNode,
  SiteNode,
  sceneRegistry,
  useInteractive,
  useScene,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import useViewer from '../../store/use-viewer'
import { furnishTests } from './interior-cull/__tests__/furnishing.fixture'
import { createInteriorCullController } from './interior-cull/frame-controller'
import { isDistanceCulledNode } from './interior-cull/suspension'
import * as build from './interior-structure-build'
import { isLiveOpen, sameLiveOpen } from './opening-state'

const TICKS = 20
const door = 'door_a' as AnyNodeId
const chair = 'item_chair' as AnyNodeId
const far = new THREE.Vector3(0, 0, 120)
let previousViewer = useViewer.getState()

const resetInteractive = () =>
  useInteractive.setState({ doors: {}, doorAnimations: {}, windows: {}, windowAnimations: {} })

furnishTests()

beforeEach(() => {
  previousViewer = useViewer.getState()
  sceneRegistry.clear()
  resetInteractive()
})
afterEach(() => {
  sceneRegistry.clear()
  resetInteractive()
  useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
  useViewer.setState(previousViewer, true)
})

/** A sealed storey with a chair, seen from far enough to cull it while its street door is shut. */
function house() {
  const nodes = Object.fromEntries(
    [
      SiteNode.parse({ id: 'site_a', children: ['building_a'] }),
      BuildingNode.parse({ id: 'building_a', parentId: 'site_a', children: ['level_a'] }),
      LevelNode.parse({
        id: 'level_a',
        parentId: 'building_a',
        level: 0,
        children: ['zone_a', 'wall_a', 'roof_a', chair],
      }),
      ZoneNode.parse({
        id: 'zone_a',
        parentId: 'level_a',
        name: 'Salon',
        enclosureStatus: 'enclosed',
        polygon: [
          [-10, -10],
          [10, -10],
          [10, 10],
          [-10, 10],
        ],
      }),
      WallNode.parse({
        id: 'wall_a',
        parentId: 'level_a',
        start: [-10, 10],
        end: [10, 10],
        frontSide: 'interior',
        backSide: 'exterior',
        children: [door],
      }),
      DoorNode.parse({ id: door, parentId: 'wall_a', position: [10, 1.05, 0] }),
      RoofNode.parse({ id: 'roof_a', parentId: 'level_a', visible: true }),
      ItemNode.parse({
        id: chair,
        parentId: 'level_a',
        asset: {
          id: 'chair',
          name: 'Chair',
          category: 'furniture',
          thumbnail: '',
          src: '/chair.glb',
          dimensions: [1, 1, 1],
        },
      }),
    ].map((node) => [node.id, node]),
  ) as Record<AnyNodeId, AnyNode>
  useScene.setState({ nodes })
  const mesh = new THREE.Group()
  mesh.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()))
  sceneRegistry.nodes.set(chair, mesh)
  sceneRegistry.byType.item!.add(chair)
  return nodes
}

/** Swings the door as its clock does, and returns the angle after each frame. */
function swing(from: number, to: number, step: () => void) {
  const angles: number[] = []
  for (let tick = 0; tick <= TICKS; tick++) {
    const eased = (tick / TICKS) ** 2 * (3 - (2 * tick) / TICKS)
    useInteractive.getState().setDoorOpenState(door, { swingAngle: from + (to - from) * eased })
    angles.push(useInteractive.getState().doors[door]!.swingAngle!)
    step()
  }
  return angles
}

test('a swing reads the interior structure again once when it opens and once when it shuts', () => {
  const nodes = house()
  const controller = createInteriorCullController()
  const builds = spyOn(build, 'buildInteriorStructure')
  const step = () => controller.update(far, nodes)
  try {
    step()
    step()
    expect(isDistanceCulledNode(chair)).toBe(true)
    const standing = builds.mock.calls.length
    expect(standing).toBeGreaterThan(0)

    const culled: boolean[] = []
    const watch = () => {
      step()
      culled.push(isDistanceCulledNode(chair))
    }
    const opening = swing(0, 1.2, watch)
    expect(new Set(opening).size).toBe(TICKS + 1)
    expect(builds.mock.calls.length - standing).toBe(1)
    // The first frame that shows the gap already draws the room behind it.
    expect(culled).toEqual(opening.map((angle) => angle === 0))

    culled.length = 0
    const closing = swing(1.2, 0, watch)
    expect(closing.at(-1)).toBe(0)
    expect(builds.mock.calls.length - standing).toBe(2)
    expect(culled).toEqual(closing.map((angle) => angle === 0))
  } finally {
    builds.mockRestore()
    controller.restoreAll()
  }
})

test('only a change between shut and open differs', () => {
  const shut = { a: { swingAngle: 0 }, b: { operationState: 0 } }
  expect(sameLiveOpen(shut, {})).toBe(true)
  expect(sameLiveOpen({}, shut)).toBe(true)
  expect(sameLiveOpen({ a: { swingAngle: 0.01 } }, { a: { swingAngle: 1.2 } })).toBe(true)
  expect(sameLiveOpen(shut, { a: { swingAngle: 1e-6 } })).toBe(false)
  expect(sameLiveOpen(shut, { ...shut, c: { operationState: 0.5 } })).toBe(false)
  expect(sameLiveOpen({ c: { operationState: 0.5 } }, shut)).toBe(false)
  // One door shuts as another opens: as many are open, but not the same ones.
  expect(sameLiveOpen({ a: { swingAngle: 1 } }, { b: { swingAngle: 1 } })).toBe(false)
  // Doors that swing the other way are open too.
  expect(isLiveOpen({ swingAngle: -0.5 })).toBe(true)
  expect(isLiveOpen(undefined)).toBe(false)
})
