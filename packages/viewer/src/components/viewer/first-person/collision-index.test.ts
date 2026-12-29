import { expect, spyOn, test } from 'bun:test'
import { BoxGeometry, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { computeBoundsTree } from 'three-mesh-bvh'
import { stepCapsuleWithBvhCollisions } from './bvh-capsule-collision'
import { createCapsuleCollisionWorkspace } from './capsule-collision-workspace'
import { WalkCollisionIndex, walkColliderRaycast } from './collision-index'

const material = new MeshBasicMaterial()
function box(w: number, h: number, d: number) {
  const shape = new BoxGeometry(w, h, d)
  shape.computeBoundsTree = computeBoundsTree
  shape.computeBoundsTree()
  return shape
}

test('29 storeys preserve slab and wall response, including negative Y and bucket boundaries', () => {
  const all: Mesh[] = []
  const floor = box(10, 0.2, 10)
  const wall = box(0.2, 3, 6)
  for (let level = -14; level <= 14; level++) {
    const slab = new Mesh(floor, material)
    slab.position.set(0, level * 4 - 0.1, 0)
    const barrier = new Mesh(wall, material)
    barrier.position.set(0.1, level * 4 + 1.5, 0)
    slab.updateMatrixWorld()
    barrier.updateMatrixWorld()
    all.push(slab, barrier)
  }
  const index = new WalkCollisionIndex(all)
  const workspace = createCapsuleCollisionWorkspace()
  function step(colliderMeshes: Mesh[], start: Vector3, speed: Vector3) {
    const position = start.clone()
    const velocity = speed.clone()
    stepCapsuleWithBvhCollisions({
      position,
      velocity,
      colliderMeshes,
      capsuleRadius: 0.25,
      capsuleLength: 0.8,
      delta: 1 / 60,
      workspace,
    })
    return [...position.toArray(), ...velocity.toArray()]
  }
  for (let level = -14; level <= 14; level++) {
    const start = new Vector3(-0.27, level * 4 + 0.67, 0)
    const speed = new Vector3(3, -3, 0)
    const hits = index.select(start, 0.45)
    expect(hits.length).toBeLessThanOrEqual(6)
    expect(hits).toBe(index.meshes)
    const result = step(hits, start, speed)
    expect(result).toEqual(step(all, start, speed))
    expect(result[0]).toBeCloseTo(-0.25)
    expect(result[1]).toBeCloseTo(level * 4 + 0.65)
  }
  expect(index.select(new Vector3(0, 0, 0), 0)).toContain(all[26]!)
})

test('moving cab crosses bands, tall shafts remain unique and ties retain publication order', () => {
  const shaft = new Mesh(box(0.2, 1000, 1), material)
  const cab = new Mesh(box(2, 0.1, 2), material)
  const wall = new Mesh(box(1, 2, 1), material)
  cab.userData.dynamic = true
  const index = new WalkCollisionIndex([shaft, wall, cab])
  const position = new Vector3()
  expect(index.select(position, 0)).toEqual([shaft, wall, cab])
  cab.position.y = 56
  cab.updateMatrixWorld()
  expect(index.select(position, 0)).toEqual([shaft, wall])
  position.y = 56
  expect(index.select(position, 0)).toEqual([shaft, cab])
  cab.visible = false
  expect(index.select(position, 0)).toEqual([shaft])
})

test('fallback ground rays bypass out-of-range trees without clipping spawn columns', () => {
  const slab = new Mesh(box(10, 0.2, 10), material)
  slab.position.y = -12
  slab.updateMatrixWorld()
  slab.raycast = walkColliderRaycast
  const ray = new Raycaster(new Vector3(0, 1, 0), new Vector3(0, -1, 0), 0, 1.1)
  const intersect = spyOn(slab.geometry.boundsTree!, 'raycastObject3D')
  try {
    expect(ray.intersectObject(slab)).toHaveLength(0)
    expect(intersect).not.toHaveBeenCalled()
    ray.far = Infinity
    expect(ray.intersectObject(slab)[0]?.point.y).toBeCloseTo(-11.9)
    expect(intersect).toHaveBeenCalledTimes(1)
  } finally {
    intersect.mockRestore()
  }
})
