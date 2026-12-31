// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import {
  calculateLevelMiters,
  DoorNode,
  OPENING_CASING_PROUD,
  sceneRegistry,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { buildDoorPreviewMesh } from '../door/door-system'
import { buildWindowPreviewMesh } from '../window/window-system'
import { OPENING_CASING_MESH_NAME } from './opening-casing-geometry'
import { generateExtrudedWall } from './wall-geometry'

const INCH = 0.0254
const CASING = 2 * INCH
const THICKNESS = 0.2

const wall = WallNode.parse({
  id: 'wall_casing',
  start: [0, 0],
  end: [4, 0],
  height: 2.5,
  thickness: THICKNESS,
})

/** A preview mesh built with the wall in the scene, as the systems build it. */
function built<T extends THREE.Mesh>(build: () => T): T {
  const previous = useScene.getState().nodes
  useScene.setState({ nodes: { ...previous, [wall.id]: wall } })
  try {
    return build()
  } finally {
    useScene.setState({ nodes: previous })
  }
}

/** The casing's boxes in the unit's own frame. */
function casingBounds(unit: THREE.Mesh): THREE.Box3[] {
  return unit.children
    .filter((child) => child.name === OPENING_CASING_MESH_NAME)
    .map((child) => {
      const geometry = (child as THREE.Mesh).geometry
      geometry.computeBoundingBox()
      return geometry.boundingBox!.clone()
    })
}

const window = (values: Partial<WindowNode> = {}) =>
  WindowNode.parse({
    id: 'window_casing',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.2, 0],
    width: 1.2,
    height: 1,
    sill: false,
    casingFaceA: true,
    casingFaceB: true,
    ...values,
  })

const door = (values: Partial<DoorNode> = {}) =>
  DoorNode.parse({
    id: 'door_casing',
    parentId: wall.id,
    wallId: wall.id,
    position: [2, 1.05, 0],
    width: 0.9,
    height: 2.1,
    casingFaceA: true,
    casingFaceB: true,
    ...values,
  })

describe('opening casing', () => {
  test('the wall is cut to the unit itself, never to its casing', () => {
    const wallMesh = new THREE.Mesh()
    sceneRegistry.nodes.set(wall.id, wallMesh)
    const unit = window()
    try {
      const geometry = generateExtrudedWall(wall, [unit], calculateLevelMiters([wall]))
      const body = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }))
      const solid = (x: number, y: number) =>
        new THREE.Raycaster(
          new THREE.Vector3(x, y, 1),
          new THREE.Vector3(0, 0, -1),
        ).intersectObject(body).length > 0
      const [left, right] = [unit.position[0] - unit.width / 2, unit.position[0] + unit.width / 2]
      const [bottom, top] = [unit.position[1] - unit.height / 2, unit.position[1] + unit.height / 2]
      // Open right up to the unit's edges…
      expect(solid(unit.position[0], unit.position[1])).toBe(false)
      expect(solid(right - 0.005, unit.position[1])).toBe(false)
      expect(solid(unit.position[0], top - 0.005)).toBe(false)
      // …and solid wall behind every board of the casing.
      expect(solid(left - CASING / 2, unit.position[1])).toBe(true)
      expect(solid(right + CASING / 2, unit.position[1])).toBe(true)
      expect(solid(unit.position[0], top + CASING / 2)).toBe(true)
      expect(solid(unit.position[0], bottom - CASING / 2)).toBe(true)
      geometry.dispose()
    } finally {
      sceneRegistry.nodes.delete(wall.id)
    }
  })

  test('the hit proxy stays the unit size', () => {
    const mesh = built(() => buildWindowPreviewMesh(window()))
    const proxy = mesh.getObjectByName('cutout') as THREE.Mesh
    proxy.geometry.computeBoundingBox()
    const size = proxy.geometry.boundingBox!.getSize(new THREE.Vector3())
    expect(size.x).toBeCloseTo(1.2, 6)
    expect(size.y).toBeCloseTo(1, 6)
  })

  test('a window is framed on both wall faces, the boards outside the faces and the opening', () => {
    const unit = window()
    const mesh = built(() => buildWindowPreviewMesh(unit))
    const casing = mesh.children.filter((child) => child.name === OPENING_CASING_MESH_NAME)
    const boxes = casingBounds(mesh)
    // One merged casing mesh per wall face (head, two legs, and bottom).
    expect(boxes).toHaveLength(2)
    for (const box of boxes) {
      const onA = box.min.z >= THICKNESS / 2 - 1e-6
      const onB = box.max.z <= -THICKNESS / 2 + 1e-6
      expect(onA || onB).toBe(true)
      expect(box.max.z - box.min.z).toBeCloseTo(OPENING_CASING_PROUD, 6)
    }
    mesh.updateMatrixWorld(true)
    const hits = (x: number, y: number) =>
      new THREE.Raycaster(
        mesh.localToWorld(new THREE.Vector3(x, y, 1)),
        new THREE.Vector3(0, 0, -1),
      ).intersectObjects(casing).length
    // Head, bottom, and both legs hit on both faces; interior of opening stays clear.
    expect(hits(0, unit.height / 2 + CASING / 2)).toBeGreaterThanOrEqual(2)
    expect(hits(0, -unit.height / 2 - CASING / 2)).toBeGreaterThanOrEqual(2)
    expect(hits(unit.width / 2 + CASING / 2, 0)).toBeGreaterThanOrEqual(2)
    expect(hits(-unit.width / 2 - CASING / 2, 0)).toBeGreaterThanOrEqual(2)
    expect(hits(0, 0)).toBe(0)
    const all = boxes.reduce((sum, box) => sum.union(box), new THREE.Box3())
    expect(all.min.x).toBeCloseTo(-unit.width / 2 - CASING, 6)
    expect(all.max.y).toBeCloseTo(unit.height / 2 + CASING, 6)
    expect(all.min.y).toBeCloseTo(-unit.height / 2 - CASING, 6)
    expect(all.max.z).toBeCloseTo(THICKNESS / 2 + OPENING_CASING_PROUD, 6)
  })

  test('turning a face off takes its boards away, wherever the unit faces', () => {
    for (const rotationY of [0, Math.PI]) {
      const boxes = casingBounds(
        built(() =>
          buildWindowPreviewMesh(window({ casingFaceB: false, rotation: [0, rotationY, 0] })),
        ),
      )
      expect(boxes).toHaveLength(1)
      // Face a is the wall's +z; a unit turned half round sees it at its own -z.
      const sign = rotationY === 0 ? 1 : -1
      for (const box of boxes)
        expect(box.getCenter(new THREE.Vector3()).z * sign).toBeGreaterThan(0)
    }
    const none = built(() =>
      buildWindowPreviewMesh(window({ casingFaceA: false, casingFaceB: false })),
    )
    expect(casingBounds(none)).toHaveLength(0)
  })

  test('a sill drops the bottom board under it on its own face only', () => {
    const unit = window({ sill: true, sillThickness: 0.03 })
    const mesh = built(() => buildWindowPreviewMesh(unit))
    const casing = mesh.children.filter(
      (child): child is THREE.Mesh => child.name === OPENING_CASING_MESH_NAME,
    )
    const boxes = casingBounds(mesh)
    const front = boxes.find((box) => box.min.z > 0)
    const back = boxes.find((box) => box.max.z < 0)
    expect(front?.min.y).toBeCloseTo(-unit.height / 2 - 0.03 - CASING, 6)
    expect(back?.min.y).toBeCloseTo(-unit.height / 2 - CASING, 6)
    // On the front face, the sill occupies [-h/2 - 0.03, -h/2], so the bottom apron sits below it;
    // the legs still extend down to the top of that apron at -h/2 - 0.03.
    const frontMesh = casing.find((m) => {
      m.geometry.computeBoundingBox()
      return m.geometry.boundingBox!.min.z > 0
    })!
    const backMesh = casing.find((m) => {
      m.geometry.computeBoundingBox()
      return m.geometry.boundingBox!.max.z < 0
    })!
    mesh.updateMatrixWorld(true)
    const hitsMesh = (target: THREE.Mesh, x: number, y: number) =>
      new THREE.Raycaster(
        mesh.localToWorld(new THREE.Vector3(x, y, 1)),
        new THREE.Vector3(0, 0, -1),
      ).intersectObject(target).length
    expect(hitsMesh(frontMesh, 0, -unit.height / 2 - 0.015)).toBe(0)
    expect(hitsMesh(frontMesh, 0, -unit.height / 2 - 0.03 - CASING / 2)).toBeGreaterThan(0)
    expect(
      hitsMesh(frontMesh, unit.width / 2 + CASING / 2, -unit.height / 2 - 0.015),
    ).toBeGreaterThan(0)
    expect(hitsMesh(backMesh, 0, -unit.height / 2 - 0.015)).toBeGreaterThan(0)
  })

  test('a door is cased at its head and legs, never across the floor', () => {
    const unit = door()
    const mesh = built(() => buildDoorPreviewMesh(unit))
    const casing = mesh.children.filter((child) => child.name === OPENING_CASING_MESH_NAME)
    const boxes = casingBounds(mesh)
    expect(boxes).toHaveLength(2)
    for (const box of boxes) expect(box.min.y).toBeGreaterThanOrEqual(-unit.height / 2 - 1e-6)
    mesh.updateMatrixWorld(true)
    const hits = (x: number, y: number) =>
      new THREE.Raycaster(
        mesh.localToWorld(new THREE.Vector3(x, y, 1)),
        new THREE.Vector3(0, 0, -1),
      ).intersectObjects(casing).length
    expect(hits(0, unit.height / 2 + CASING / 2)).toBeGreaterThanOrEqual(2)
    expect(hits(unit.width / 2 + CASING / 2, 0)).toBeGreaterThanOrEqual(2)
    expect(hits(0, -unit.height / 2 + 0.01)).toBe(0)
    const all = boxes.reduce((sum, box) => sum.union(box), new THREE.Box3())
    expect(all.max.y).toBeCloseTo(unit.height / 2 + CASING, 6)
    expect(all.max.x).toBeCloseTo(unit.width / 2 + CASING, 6)
  })

  test('an arched door is cased with a band that follows its arch, clear of the opening', () => {
    const unit = door({ openingShape: 'arch', archHeight: 0.45 })
    const mesh = built(() => buildDoorPreviewMesh(unit))
    const casing = mesh.children.filter((child) => child.name === OPENING_CASING_MESH_NAME)
    expect(casing).toHaveLength(2)
    mesh.updateMatrixWorld(true)
    const hitsCasing = (x: number, y: number) =>
      new THREE.Raycaster(
        mesh.localToWorld(new THREE.Vector3(x, y, 1)),
        new THREE.Vector3(0, 0, -1),
      ).intersectObjects(casing).length
    // Over the crown and beside the legs: through both faces' bands.
    expect(hitsCasing(0, unit.height / 2 + CASING / 2)).toBeGreaterThan(0)
    expect(hitsCasing(unit.width / 2 + CASING / 2, 0)).toBeGreaterThan(0)
    // Under the crown and just inside a jamb, the opening stays clear of boards.
    expect(hitsCasing(0, unit.height / 2 - 0.01)).toBe(0)
    expect(hitsCasing(unit.width / 2 - 0.01, unit.height / 2 - 0.45 - 0.05)).toBe(0)
  })
})

test('a round door or passage is cased with a full ring on each face', () => {
  for (const openingKind of ['door', 'opening'] as const) {
    const node = door({
      openingKind,
      openingShape: 'circle',
      width: 2,
      height: 2,
      casingWidth: 0.08,
    })
    const mesh = built(() => buildDoorPreviewMesh(node))
    const rings = mesh.children.filter(({ name }) => name === OPENING_CASING_MESH_NAME)
    expect(rings.map(({ userData }) => userData.slotId).sort()).toEqual(['casing-a', 'casing-b'])
    for (const ring of rings) {
      const position = (ring as THREE.Mesh).geometry.getAttribute('position')
      const quadrants = new Set<string>()
      for (let i = 0; i < position.count; i++) {
        const [x, y] = [position.getX(i), position.getY(i)]
        expect(Math.hypot(x, y)).toBeGreaterThan(1 - 1e-6)
        expect(Math.hypot(x, y)).toBeLessThan(1.08 + 1e-6)
        expect(Math.abs(position.getZ(i))).toBeGreaterThan(THICKNESS / 2 - 1e-6)
        expect(Math.abs(position.getZ(i))).toBeLessThan(THICKNESS / 2 + OPENING_CASING_PROUD + 1e-6)
        quadrants.add(`${x > 0}${y > 0}`)
      }
      expect(quadrants.size).toBe(4)
    }
  }
})
