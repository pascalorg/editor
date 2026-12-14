import { describe, expect, test } from 'bun:test'
import { DoorNode, useScene, WallNode } from '@pascal-app/core'
import * as THREE from 'three'
import { OPENING_CASING_MESH_NAME } from '../wall/opening-casing-geometry'
import { buildDoorPreviewMesh, doorStaticSignature, updateDoorMesh } from './door-system'

/**
 * A door's frame used to be 0.07 m deep whatever its wall, so a thicker wall showed its cut faces
 * around the frame. Left unset, the depth now follows the host wall: its thickness exactly.
 * An explicit depth is still rendered as stored.
 */
function doorOn(wallThickness: number, patch: Partial<DoorNode> = {}) {
  const wall = WallNode.parse({
    id: `wall_frame_${wallThickness}`,
    start: [0, 0],
    end: [4, 0],
    thickness: wallThickness,
  })
  const door = DoorNode.parse({
    id: 'door_frame_test',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.05, 0],
    width: 0.9,
    height: 2.1,
    ...patch,
  })
  const previous = useScene.getState().nodes
  useScene.setState({ nodes: { ...previous, [wall.id]: wall } })
  const mesh = buildDoorPreviewMesh(door)
  useScene.setState({ nodes: previous })
  return mesh
}

/** The depth of the door's hit box: the frame's extent through the wall. */
function hitboxDepth(mesh: THREE.Mesh): number {
  const box = mesh.geometry as THREE.BoxGeometry
  return box.parameters.depth
}

/**
 * The deepest extent of the door's frame perimeter (posts and head, excluding
 * the proud interior jamb stops and wall-face casings), in the door's own frame.
 */
function frameExtent(
  mesh: THREE.Mesh,
  width = 0.9,
  height = 2.1,
  frameThickness = 0.05,
): {
  min: number
  max: number
} {
  mesh.updateWorldMatrix(true, true)
  const toDoor = mesh.matrixWorld.clone().invert()
  const extent = { min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY }
  const halfInnerX = width / 2 - frameThickness + 1e-4
  const innerTopY = height / 2 - frameThickness + 1e-4
  const point = new THREE.Vector3()
  mesh.traverse((object) => {
    const part = object as THREE.Mesh
    if (
      !part.isMesh ||
      part === mesh ||
      part.name === 'cutout' ||
      part.name === OPENING_CASING_MESH_NAME ||
      part.userData.slotId !== 'frame'
    )
      return
    const positions = part.geometry.getAttribute('position')
    if (!positions) return
    for (let i = 0; i < positions.count; i++) {
      point.fromBufferAttribute(positions, i).applyMatrix4(part.matrixWorld).applyMatrix4(toDoor)
      if (Math.abs(point.x) >= halfInnerX || point.y >= innerTopY) {
        extent.min = Math.min(extent.min, point.z)
        extent.max = Math.max(extent.max, point.z)
      }
    }
  })
  return extent
}

describe("a door's frame depth follows its wall", () => {
  test('a door with no frame depth in a 0.2 m wall gets a 0.2 m frame', () => {
    const mesh = doorOn(0.2)
    expect(hitboxDepth(mesh)).toBeCloseTo(0.2, 9)
    const extent = frameExtent(mesh)
    expect(extent.max).toBeCloseTo(0.1, 6)
    expect(extent.min).toBeCloseTo(-0.1, 6)
  })

  test('an explicit 0.07 m frame stays 0.07 m in a 0.2 m wall', () => {
    const mesh = doorOn(0.2, { frameDepth: 0.07 })
    expect(hitboxDepth(mesh)).toBeCloseTo(0.07, 9)
    const extent = frameExtent(mesh)
    expect(extent.max).toBeCloseTo(0.035, 6)
    expect(extent.min).toBeCloseTo(-0.035, 6)
  })

  test('the same door on a thicker wall re-resolves', () => {
    expect(hitboxDepth(doorOn(0.1))).toBeCloseTo(0.1, 9)
    expect(hitboxDepth(doorOn(0.35))).toBeCloseTo(0.35, 9)
  })
})

describe('a face-mounted door set off the wall centre', () => {
  test('rebuilds its leaves on the wall face when its offset across the wall changes', () => {
    const wall = WallNode.parse({
      id: 'wall_frame_offset',
      start: [0, 0],
      end: [4, 0],
      thickness: 0.3,
    })
    const door = DoorNode.parse({
      id: 'door_frame_offset',
      parentId: wall.id,
      wallId: wall.id,
      position: [2, 1.05, 0],
      width: 1,
      height: 2.1,
      frameDepth: 0.07,
      doorType: 'sliding',
      slidingStyle: 'single',
      sidelightLeft: 1.1,
      mounting: 'face',
      handle: false,
    })
    const previous = useScene.getState().nodes
    useScene.setState({ nodes: { ...previous, [wall.id]: wall } })
    // In the door's own frame: the leaf's back face, from the door's centre plane.
    const leafBack = (mesh: THREE.Object3D) => {
      mesh.updateWorldMatrix(true, true)
      const leaf = mesh.getObjectByName('door-sliding-leaf-left-1')!
      const box = new THREE.Box3().setFromObject(leaf)
      return box.applyMatrix4(mesh.matrixWorld.clone().invert()).min.z
    }
    const mesh = new THREE.Mesh()
    updateDoorMesh(door, mesh)
    const centred = leafBack(mesh)
    // 5 cm toward the front face: the leaves stand 5 cm nearer the door's centre plane.
    updateDoorMesh({ ...door, position: [2, 1.05, 0.05] }, mesh)
    const set = leafBack(mesh)
    useScene.setState({ nodes: previous })
    expect(centred).toBeCloseTo(0.15 + 0.02 + 0.03, 6)
    expect(set).toBeCloseTo(0.1 + 0.02 + 0.03, 6)
  })
})

test('the geometry key of a face-mounted door follows its offset across the wall', () => {
  const door = DoorNode.parse({
    doorType: 'sliding',
    slidingStyle: 'single',
    mounting: 'face',
    position: [2, 1.05, 0],
  })
  const key = (over: Partial<DoorNode>) =>
    doorStaticSignature({ ...door, ...over } as DoorNode, 0.3, null, true)
  // The worker's cache and the in-place pose read this key: a stale one keeps the old leaves.
  expect(key({ position: [2, 1.05, 0.05] })).not.toBe(key({}))
  // An exposed box in the reveal fills the cutout's head through the wall: it follows it too.
  const exposed = { mounting: 'reveal', operator: 'exposed' } as const
  expect(key({ ...exposed, position: [2, 1.05, 0.05] })).not.toBe(key(exposed))
  // Moving along the wall or up keeps it, and so does any offset of a reveal door without a box.
  expect(key({ position: [3, 1.2, 0] })).toBe(key({}))
  expect(key({ mounting: 'reveal', position: [2, 1.05, 0.05] })).toBe(key({ mounting: 'reveal' }))
})
