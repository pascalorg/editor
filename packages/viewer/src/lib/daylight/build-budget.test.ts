// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, test } from 'bun:test'
import { Box3, BufferAttribute, BufferGeometry, Group, InstancedMesh, Mesh, Vector3 } from 'three'
import { firstRoomBuildBudget } from './build-budget'
import type { RoomSceneInput } from './rooms'

function room(): RoomSceneInput {
  return {
    bounds: new Box3(new Vector3(), new Vector3(10, 3, 10)),
    levels: [{ y: 0, building: 0 }],
    zones: [
      {
        id: 'room',
        levelIndex: 0,
        polygon: [
          [0, 0],
          [10, 0],
          [10, 10],
          [0, 10],
        ],
      },
    ],
    covers: [],
    walls: [],
    openings: [],
    lamps: [],
    virtualLampsOn: true,
  }
}

test('small rooms allow one task; large floor maps and many rooms or structural roots slice', () => {
  const input = room()
  expect(firstRoomBuildBudget(input)).toBe(48)
  input.bounds.max.set(100, 3, 100)
  expect(firstRoomBuildBudget(input)).toBe(8)
  input.bounds.max.set(10, 3, 10)
  input.zones = Array.from({ length: 65 }, () => input.zones[0]!)
  expect(firstRoomBuildBudget(input)).toBe(8)
  input.zones = input.zones.slice(0, 1)
  input.walls = Array.from({ length: 513 }, () => ({ object: new Group(), levelIndex: 0 }))
  expect(firstRoomBuildBudget(input)).toBe(8)
})

test('a single merged or instanced baked mesh cannot qualify by having few roots', () => {
  const input = room()
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(300_003), 3))
  input.walls = [{ object: new Mesh(geometry), levelIndex: 0 }]
  expect(firstRoomBuildBudget(input)).toBe(8)
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(3000), 3))
  expect(firstRoomBuildBudget(input)).toBe(48)
  const instances = new InstancedMesh(geometry, undefined, 101)
  input.walls[0]!.object = instances
  expect(firstRoomBuildBudget(input)).toBe(8)
  instances.dispose()
  geometry.dispose()
})

test('sizing counts lazy document openings without evaluating their builders', () => {
  const input = room()
  input.openings = Array.from({ length: 512 }, (_, index) => ({
    id: `window_${index}`,
    kind: 'window',
    get object(): Group {
      throw new Error('Sizing must not build a document opening')
    },
  }))
  expect(firstRoomBuildBudget(input)).toBe(48)
  input.openings.push(input.openings[0]!)
  expect(firstRoomBuildBudget(input)).toBe(8)
})

test('geometry-less meshes are skipped while their children still count', () => {
  const input = room()
  const mesh = new Mesh()
  mesh.geometry.dispose()
  Object.defineProperty(mesh, 'geometry', { value: undefined })
  input.walls = [{ object: mesh, levelIndex: 0 }]
  expect(firstRoomBuildBudget(input)).toBe(48)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(300_003), 3))
  mesh.add(new Mesh(geometry))
  expect(firstRoomBuildBudget(input)).toBe(8)
  geometry.dispose()
})
