import { expect, test } from 'bun:test'
import {
  type AnyNode,
  DoorNode,
  nodeRegistry,
  SiteNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { KeyboardControls } from '@react-three/drei'
import { createRef } from 'react'
import { BoxGeometry, Mesh, MeshBasicMaterial, type Vector3 } from 'three'
import { computeBoundsTree } from 'three-mesh-bvh'
import { createWalkthroughInput } from '../../../index'
import { holdLiveFrame } from '../../../lib/live-frame-hold'
import useViewer from '../../../store/use-viewer'
import {
  box,
  mountLiveWalk,
  registerObject,
  registerStructure,
  setNodes,
} from '../__tests__/walk-storey.fixture'
import {
  frames,
  installWalkthroughHarness,
  key,
  render,
  unmount,
} from '../__tests__/walkthrough-controller.fixture'
import BVHEcctrl, { type BVHEcctrlApi, type EcctrlProps } from '../bvh-ecctrl'
import { useDrivingHudStore } from './driving-physics'

installWalkthroughHarness()

function solid(size: [number, number, number], at: [number, number, number], turn = 0) {
  const mesh = new Mesh(new BoxGeometry(...size), new MeshBasicMaterial())
  mesh.position.set(...at)
  mesh.rotation.y = turn
  mesh.updateMatrixWorld(true)
  mesh.geometry.computeBoundsTree = computeBoundsTree
  mesh.geometry.computeBoundsTree()
  return mesh
}

/** Every place of a body that walks to its right from the origin. */
async function walkRight(props: EcctrlProps) {
  const body = createRef<BVHEcctrlApi>()
  await render(
    <KeyboardControls map={[]}>
      <BVHEcctrl
        ref={body}
        colliderCapsuleArgs={[0.25, 0.8, 4, 8]}
        delay={0}
        floatHeight={0.5}
        position={[0, 1.15, 0]}
        {...props}
      />
    </KeyboardControls>,
  )
  const way: Vector3[] = []
  body.current!.setMovement({ rightward: true })
  for (let i = 0; i < 120; i++) {
    await frames(1)
    way.push(body.current!.group!.position.clone())
  }
  await unmount()
  return way
}

test('a wall that turns a step aside does not turn it into what an edit is still changing', async () => {
  const LIMIT = -0.3
  const floor = solid([40, 0.2, 40], [0, -0.1, 0])
  const slanted = solid([6, 3, 0.2], [2, 1.5, 0], Math.PI / 4)
  const meshes = [floor, slanted]
  const free = await walkRight({ colliderMeshes: meshes })
  expect(free.at(-1)!.z).toBeLessThan(LIMIT - 0.5)

  const kept = await walkRight({
    colliderMeshes: meshes,
    constrainStep: (position, velocity, _, dt) => {
      if (position.z + velocity.z * dt < LIMIT) velocity.z = 0
    },
  })
  expect(Math.min(...kept.map(({ z }) => z))).toBeGreaterThanOrEqual(LIMIT)
  // And it does not get through the wall instead.
  const nearSide = ({ x, z }: Vector3) => (x - 2) * Math.SQRT1_2 + z * Math.SQRT1_2
  expect(Math.max(...kept.map(nearSide))).toBeLessThan(-0.3)
  expect(kept.at(-1)!.x).toBeGreaterThan(0.3)
})

test('a body stands on a floor that its list of near solids leaves out', async () => {
  const near = [solid([1, 1, 1], [30, 0.5, 0])]
  const all = [solid([40, 0.2, 40], [0, -0.1, 0])]
  const way = await walkRight({
    colliderMeshes: () => near,
    supportMeshes: () => [...near, ...all],
  })
  expect(way.at(-1)!.y).toBeGreaterThan(0.9)
  expect(way.at(-1)!.x).toBeGreaterThan(1)
})

test('a walker away from the edited opening walks on while its wall waits to be built', async () => {
  const site = SiteNode.parse({ id: 'site_edit' })
  const wall = WallNode.parse({ id: 'wall_edit', start: [-3, -4], end: [3, -4] })
  const door = DoorNode.parse({
    id: 'door_edit',
    parentId: wall.id,
    wallId: wall.id,
    position: [3, 1.05, 0],
  })
  const camera = await mountLiveWalk(() => {
    registerStructure('wall')
    registerStructure('door')
    nodeRegistry._register({
      ...nodeRegistry.get('door'),
      walkCollisionStrip: () => ({ host: wall.id, x: 0, z: -4, nx: 0, nz: 1, depth: 1 }),
    } as never)
    setNodes([site, { ...wall, children: [door.id] } as AnyNode, door])
    registerObject(site)
    registerObject(wall, box([6, 3, 0.2], [0, 1.5, -4]))
  })
  createWalkthroughInput().setMove(0, 1)
  await frames(10)
  const before = camera.position.z
  useScene.getState().updateNode(door.id, { position: [3.1, 1.05, 0] })
  useScene.getState().markDirty(wall.id)
  // The door is drawn again before the wall around it is.
  registerObject(door)
  await frames(15)
  expect(useScene.getState().dirtyNodes.has(wall.id)).toBe(true)
  expect(camera.position.z).toBeLessThan(before - 0.3)
})

test('B5: capture hold blocks both car entry (with cached nearCar) and body height cycling', async () => {
  const site = SiteNode.parse({ id: 'site_hold' })
  await mountLiveWalk(() => {
    setNodes([site])
    registerObject(site)
  })
  await frames(2)
  useViewer.getState().setWalkthroughScale(1)
  useDrivingHudStore.getState().setSnapshot({ nearCar: true })
  const release = holdLiveFrame()
  try {
    key('KeyE')
    expect(useViewer.getState().walkthroughMovement).toBe('walk')
    key('KeyH')
    expect(useViewer.getState().walkthroughScale).toBe(1)
  } finally {
    release()
    useDrivingHudStore.getState().setSnapshot({ nearCar: false })
  }
})
