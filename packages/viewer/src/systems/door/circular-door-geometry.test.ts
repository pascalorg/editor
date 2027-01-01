// @ts-expect-error — bun:test is provided by the Bun runtime.
import { describe, expect, test } from 'bun:test'
import {
  calculateLevelMiters,
  DoorNode,
  OPENING_CASING_PROUD,
  sceneRegistry,
  WallNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { generateExtrudedWall } from '../wall/wall-geometry'
import { buildDoorDraft, buildPlainDoorGeometry } from './door-recipe'
import { buildDoorPreviewMesh, updateDoorMesh } from './door-system'

const WALL = 0.2
const round = (patch: Partial<DoorNode> = {}) =>
  DoorNode.parse({
    id: 'door_round',
    position: [2, 1, 0],
    width: 2,
    height: 2,
    frameThickness: 0.02,
    openingShape: 'circle',
    ...patch,
  })
const draft = (node: DoorNode, swingAngle = 0) => {
  const root = buildDoorDraft(node, { wallThickness: WALL, swingAngle })
  root.updateMatrixWorld(true)
  return root
}
const meshes = (root: THREE.Object3D, name: string) => {
  const found: THREE.Mesh[] = []
  root.traverse((part) => {
    if (part instanceof THREE.Mesh && part.name === name) found.push(part)
  })
  return found
}
const corners = (mesh: THREE.Mesh) => {
  const position = mesh.geometry.getAttribute('position')
  return Array.from({ length: position.count }, (_, i) =>
    new THREE.Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld),
  )
}
const box = (mesh: THREE.Object3D) => new THREE.Box3().setFromObject(mesh, true)
/** Signed volume: right only when a body is closed and every face looks out. */
const volume = ({ geometry }: THREE.Mesh) => {
  const p = geometry.getAttribute('position')
  const at = (i: number) => new THREE.Vector3().fromBufferAttribute(p, i)
  let sum = 0
  for (let i = 0; i < p.count; i += 3) sum += at(i).dot(at(i + 1).cross(at(i + 2)))
  return sum / 6
}

describe('round door', () => {
  test('is a ring through the wall, a solid disc inside it, and no sill bar', () => {
    const root = draft(round())
    const [frame] = meshes(root, 'door-circular-frame')
    expect(frame!.userData.slotId).toBe('frame')
    expect(box(frame!).getSize(new THREE.Vector3()).toArray()).toEqual([
      expect.closeTo(2, 5),
      expect.closeTo(2, 5),
      expect.closeTo(WALL, 5),
    ])
    const polygon = 32 * Math.sin((2 * Math.PI) / 64)
    expect(volume(frame!)).toBeCloseTo(polygon * (1 - 0.98 ** 2) * WALL, 3)

    const [leaf] = meshes(root, 'door-circular-leaf')
    expect(leaf!.userData.slotId).toBe('panel')
    for (const { x, y } of corners(leaf!)) expect(Math.hypot(x, y)).toBeLessThan(0.98)

    // Everything of the door stays inside its round, the jamb brackets included.
    for (const part of root.children)
      part.traverse((child) => {
        if (child instanceof THREE.Mesh)
          for (const { x, y } of corners(child)) expect(Math.hypot(x, y)).toBeLessThan(1.03)
      })
  })

  for (const doorType of ['hinged', 'double'] as const)
    test(`a ${doorType} leaf has no hole in either face, its joints' ends included`, () => {
      const leaves = meshes(draft(round({ doorType })), 'door-circular-leaf')
      const ray = new THREE.Raycaster()
      for (const face of [-1, 1])
        for (let x = -0.955; x < 0.96; x += 0.0137)
          for (const y of [0.031, 0.31, 0.603, 0.72, 0.791, 0.8501, 0.861, 0.8673])
            for (const side of [-1, 1]) {
              if (Math.hypot(x, y) > 0.97 || Math.abs(x) < 0.004) continue
              ray.set(new THREE.Vector3(x, side * y, 3 * face), new THREE.Vector3(0, 0, -face))
              // Faces are drawn from the front only, so this misses wherever one is absent or inside out.
              const [hit] = ray.intersectObjects(leaves)
              expect(hit).toBeDefined()
              // Leaf from 0.055 to 0.1, its joints 16 mm deep at most.
              expect(hit!.point.z).toBeGreaterThan(face > 0 ? 0.0835 : 0.0545)
              expect(hit!.point.z).toBeLessThan(face > 0 ? 0.1005 : 0.0715)
            }
    })

  test('has joinery: the leaf face stands at more than one depth', () => {
    const [leaf] = meshes(draft(round()), 'door-circular-leaf')
    const depths = new Set(corners(leaf!).map(({ z }) => Math.round(z * 1000)))
    expect(depths.size).toBeGreaterThan(8)
  })

  test('a center handle is one knob on each face, dead centre', () => {
    const knobs = meshes(draft(round({ handleSide: 'center' })), 'door-handle')
    expect(knobs).toHaveLength(2)
    for (const knob of knobs) {
      const center = box(knob).getCenter(new THREE.Vector3())
      expect(center.x).toBeCloseTo(0, 5)
      expect(center.y).toBeCloseTo(0, 5)
    }
    expect(Math.sign(knobs[0]!.position.z - knobs[1]!.position.z)).not.toBe(0)
  })

  for (const handleStyle of ['lever', 'lever-curved', 'knob', 'bar', 'plate'] as const)
    for (const handleSide of ['left', 'right'] as const)
      test(`${handleStyle} on the ${handleSide} stays on the leaf at any height`, () => {
        const hingesSide = handleSide === 'left' ? 'right' : 'left'
        for (const handleHeight of [0.1, 1.05, 1.9])
          for (const handle of meshes(
            draft(round({ handleStyle, handleSide, hingesSide, handleHeight })),
            'door-handle',
          )) {
            expect(Math.sign(box(handle).getCenter(new THREE.Vector3()).x)).toBe(
              handleSide === 'left' ? -1 : 1,
            )
            for (const { x, y } of corners(handle)) expect(Math.hypot(x, y)).toBeLessThan(0.976)
          }
      })

  for (const [width, height] of [
    [2, 2],
    [0.9, 0.9],
    [1.2, 2.1],
  ] as const)
    for (const doorType of ['hinged', 'double'] as const)
      for (const hingesSide of ['left', 'right'] as const)
        for (const swingDirection of ['inward', 'outward'] as const)
          test(`${width} × ${height} ${doorType} ${hingesSide} ${swingDirection} swings clear of jamb, stop and casing`, () => {
            const node = round({ width, height, doorType, hingesSide, swingDirection })
            const jamb = new THREE.Vector2(width / 2 - 0.02, height / 2 - 0.02)
            const face = swingDirection === 'inward' ? 1 : -1
            const leafBack = face * (WALL / 2 - 0.045)
            let worst = 0
            for (let step = 0; step <= 30; step++) {
              const root = draft(node, (step / 30) * (Math.PI / 2))
              const stops = meshes(root, 'door-jamb-stop').flatMap(corners)
              for (const leaf of meshes(root, 'door-circular-leaf'))
                for (const p of corners(leaf)) {
                  const inWall = Math.abs(p.z) < WALL / 2 - 1e-6
                  const inCasing =
                    p.z * face > WALL / 2 && p.z * face < WALL / 2 + OPENING_CASING_PROUD
                  if (inWall) worst = Math.max(worst, Math.hypot(p.x / jamb.x, p.y / jamb.y))
                  if (inCasing)
                    expect(Math.hypot((2 * p.x) / width, (2 * p.y) / height)).toBeLessThan(1)
                  // The stop's own band, only where it is drawn.
                  const radius = Math.hypot(p.x / jamb.x, p.y / jamb.y)
                  const behind = (leafBack - p.z) * face
                  if (
                    radius > 1 - 0.011 / Math.min(jamb.x, jamb.y) &&
                    behind > 0.002 &&
                    behind < 0.03
                  )
                    for (const s of stops)
                      if (Math.abs(s.x - p.x) < 0.002)
                        expect(Math.abs(s.y - p.y)).toBeGreaterThan(0.002)
                }
            }
            expect(worst).toBeGreaterThan(0.9)
            expect(worst).toBeLessThan(1)
          })

  test('the live door swings its leaf in place, from the same buffers', () => {
    const node = round({ hingesSide: 'left', swingDirection: 'inward', position: [0, 0, 0] })
    const mesh = buildDoorPreviewMesh(node)
    const leaf = mesh.children.find(({ userData }) => userData.pascalSwingLeaf)!
    expect(leaf.rotation.y).toBeCloseTo(0, 6)
    const buffers = leaf.children.map((part) => (part as THREE.Mesh).geometry)
    const closed = box(leaf)
    expect(updateDoorMesh({ ...node, swingAngle: Math.PI / 2 }, mesh)).toBe(true)
    expect(mesh.children.includes(leaf)).toBe(true)
    expect(leaf.children.map((part) => (part as THREE.Mesh).geometry)).toEqual(buffers)
    expect(leaf.rotation.y).toBeCloseTo(-Math.PI / 2, 6)
    expect(leaf.rotation.y).toBeCloseTo(leaf.userData.pascalSwingLeaf.openRotationY, 6)
    mesh.updateMatrixWorld(true)
    const open = box(leaf)
    // Out into the room on the inward side, with the way through left clear.
    expect(open.max.z).toBeGreaterThan(1.5)
    expect(open.max.x).toBeLessThan(-0.6)
    expect(closed.max.x).toBeGreaterThan(0.9)
  })

  test('merges to the slots the paint tool offers', () => {
    const result = buildPlainDoorGeometry({
      node: round({ handleSide: 'center' }),
      deps: { wallThickness: WALL } as never,
      detail: 'high',
      depsVersion: 'test',
    })
    expect([...new Set(result.parts.map(({ materialSlot }) => materialSlot))].sort()).toEqual([
      'frame',
      'hardware',
      'panel',
    ])
  })

  test('a passage has no parts, and a sliding or lit one is a rectangle throughout', () => {
    expect(draft(round({ openingKind: 'opening' })).children).toHaveLength(0)
    for (const patch of [
      { doorType: 'sliding' },
      { doorType: 'pocket' },
      { transomHeight: 0.3 },
    ] as const)
      expect(meshes(draft(round(patch)), 'door-circular-frame')).toHaveLength(0)
  })

  test('a pair of half discs meets in the middle', () => {
    const leaves = meshes(draft(round({ doorType: 'double' })), 'door-circular-leaf')
    expect(leaves).toHaveLength(2)
    expect(box(leaves[0]!).max.x).toBeCloseTo(-0.002, 4)
    expect(box(leaves[1]!).min.x).toBeCloseTo(0.002, 4)
  })

  test('the click proxy leaves the corners of the round to the wall', () => {
    const proxy = buildDoorPreviewMesh(round()).getObjectByName('cutout') as THREE.Mesh
    proxy.visible = true
    const hit = (x: number, y: number) =>
      new THREE.Raycaster(new THREE.Vector3(x, y, 3), new THREE.Vector3(0, 0, -1)).intersectObject(
        proxy,
      ).length
    expect(hit(0, 0)).toBeGreaterThan(0)
    expect(hit(0.9, 0.9)).toBe(0)
    expect(hit(-0.9, -0.9)).toBe(0)
  })
})

describe('round hole in a wall', () => {
  for (const sill of [0, 0.15])
    test(`is concentric with the frame and solid under its curve, ${sill} m up`, () => {
      const wall = WallNode.parse({
        id: 'wall_round',
        start: [0, 0],
        end: [4, 0],
        height: 2.6,
        thickness: WALL,
      })
      const door = round({ parentId: wall.id, wallId: wall.id, position: [2, 1 + sill, 0] })
      sceneRegistry.nodes.set(wall.id, new THREE.Mesh())
      try {
        const geometry = generateExtrudedWall(wall, [door], calculateLevelMiters([wall]))
        const mesh = new THREE.Mesh(
          geometry.index ? geometry.toNonIndexed() : geometry,
          new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
        )
        const solid = (x: number, y: number) =>
          new THREE.Raycaster(
            new THREE.Vector3(x, y, 3),
            new THREE.Vector3(0, 0, -1),
          ).intersectObject(mesh).length > 0
        for (let i = 0; i < 32; i++) {
          const angle = ((i + 0.37) * Math.PI) / 16
          const at = (r: number) =>
            [2 + r * Math.cos(angle), 1 + sill + r * Math.sin(angle)] as const
          expect(solid(...at(0.985))).toBe(false)
          const [x, y] = at(1.015)
          if (y > 0.001) expect(solid(x, y)).toBe(true)
        }
        for (const x of [1.1, 2.9]) expect(solid(x, 0.05)).toBe(true)
        const hole = 32 * Math.sin((2 * Math.PI) / 64)
        expect(volume(mesh)).toBeCloseTo((4 * 2.6 - hole) * WALL, 2)
      } finally {
        sceneRegistry.nodes.delete(wall.id)
      }
    })
})
