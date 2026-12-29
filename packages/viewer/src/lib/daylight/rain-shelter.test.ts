import { beforeEach, describe, expect, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  type BufferGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  RingGeometry,
  Vector3,
} from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { type CpuTexture, compileWgsl } from './__tests__/wgsl-cpu'
import {
  drawRainShelter,
  ItemRoofs,
  isUnderRainRoof,
  RAIN_ALOFT_WGSL,
  RAIN_DRIVEN_WGSL,
  RAIN_SHELTER_WGSL,
  rainShelterMap,
} from './rain-shelter'

const { corner, map } = rainShelterMap
const texture: CpuTexture = { load: ([x, y]) => [map.image.data![y! * map.image.width + x!]!] }
const code = compileWgsl(RAIN_SHELTER_WGSL + RAIN_ALOFT_WGSL + RAIN_DRIVEN_WGSL, {
  roofs: texture,
}) as unknown as {
  rainShelter: (p: number[], corner: number[], roofs: CpuTexture) => number
  rainDriven: (p: number[], out: number[], corner: number[], roofs: CpuTexture) => number
  rainAloft: (p: number[], drift: number[], corner: number[], roofs: CpuTexture) => number
}
/** On a surface, and for a drop that comes down as `rain-particles` has it, along +x. */
const surface = (x: number, y: number, z: number) =>
  code.rainShelter([x, y, z], corner.value.toArray(), texture)
const drop = (x: number, y: number, z: number, drift = [-1.7 / 7, 0]) =>
  code.rainAloft([x, y, z], drift, corner.value.toArray(), texture)
/** On a pane that looks along +z. */
const pane = (y: number, z = 0.1, x = 0) =>
  code.rainDriven([x, y, z], [0, 1], corner.value.toArray(), texture)

const mesh = (geometry: BufferGeometry, y = 0, material = new MeshStandardMaterial()) => {
  const part = new Mesh(geometry, material)
  part.position.y = y
  return part
}
/** A canopy that rises from `low` at its rim to `high` at the oculus that is left open in it. */
function cupola(low: number, high: number, radius: number, oculus: number) {
  const geometry = new RingGeometry(oculus, radius, 48, 12).rotateX(-Math.PI / 2)
  const at = geometry.getAttribute('position')
  for (let i = 0; i < at.count; i++) {
    const out = (Math.hypot(at.getX(i), at.getZ(i)) - oculus) / (radius - oculus)
    at.setY(i, high + (low - high) * out)
  }
  return geometry
}
const EYE = new Vector3(1, 2, 1)
const show = (parts: Mesh[], boxes: Box3[] = []) => {
  const item = new Group()
  for (const part of parts) item.add(part)
  item.updateMatrixWorld()
  const roofs = new ItemRoofs()
  roofs.update(item)
  drawRainShelter(EYE, false, boxes, () => roofs.patches)
  return { item, roofs }
}
beforeEach(() => drawRainShelter(EYE, false, [], () => []))

describe('what keeps the rain off', () => {
  test('a vaulted canopy, however tall, all of the way down, and its oculus lets it in', () => {
    show([mesh(cupola(2.8, 5.4, 18, 3))])
    // The canopy of Stark's atrium: the air inside of its box is as dry as the floor.
    for (const x of [-15, -9, -5, 5, 9, 15])
      for (const y of [0, 1.5, 2.2]) expect([surface(x, y, 0), drop(x, y, 0)]).toEqual([0, 0])
    expect([surface(5, 3.8, 0), drop(5, 3.8, 0)]).toEqual([0, 0])
    expect([surface(0, 0, 0), drop(0, 4, 0)]).toEqual([1, 1])
    // The corners of that box are out in the garden, and the canopy itself is wet.
    for (const y of [0, 2, 4]) expect([surface(15, y, 15), drop(15, y, 15)]).toEqual([1, 1])
    for (const x of [4, 8, 12, 16]) {
      const top = 5.4 - (2.6 * (x - 3)) / 15
      expect([surface(x, top, 0), drop(x, top + 0.1, 0)]).toEqual([1, 1])
    }
  })

  test('a roof 180 m up, and nothing beside it or on it', () => {
    show([], [new Box3(new Vector3(-20, 180, -25), new Vector3(20, 180.5, 25))])
    for (const [x, z] of [
      [0, 0],
      [-15, -15],
      [18, 20],
    ] as const)
      for (const y of [0, 1, 90]) expect([surface(x, y, z), drop(x, y, z)]).toEqual([0, 0])
    for (const at of [30, -26]) expect([surface(at, 1, 0), drop(at, 1, 0)]).toEqual([1, 1])
    expect([surface(0, 180.5, 0), drop(0, 182, 0)]).toEqual([1, 1])
  })

  test('but for what the wind blows in at the edge', () => {
    show([], [new Box3(new Vector3(-5, 3, -3), new Vector3(5, 3.3, 3))])
    expect([drop(0, 1, 0), drop(0, 4, 0), drop(8, 1, 0)]).toEqual([0, 1, 1])
    // It comes down slanted, from -x: in at one side, and off the other.
    expect([drop(-4.8, 1, 0), drop(5.2, 1, 0)]).toEqual([1, 0])
    // The ground dries over half a metre, with no steps in it.
    const edge = [4.7, 4.8, 4.9, 5, 5.1, 5.2, 5.3].map((x) => surface(x, 0, 0))
    expect(edge[0]).toBe(0)
    expect(edge.at(-1)).toBe(1)
    for (let i = 1; i < edge.length; i++) expect(edge[i]! - edge[i - 1]!).toBeWithin(0, 0.21)
  })

  test('and for the glass that a gale streams down, but not deep in a porch or a hall', () => {
    const roof = (y: number, deep: number) =>
      show([], [new Box3(new Vector3(-20, y, -20), new Vector3(20, y + 0.2, deep))])
    expect(pane(2)).toBe(1)
    // Below a sail that leans out by 4 m or by 11, and a balcony of 1.5 m.
    for (const [y, deep] of [
      [130, 4],
      [100, 11],
    ] as const) {
      roof(y, deep)
      for (const y of [0, 2, 40]) expect(pane(y)).toBe(1)
    }
    roof(2.8, 1.5)
    for (const y of [0.1, 0.8, 1.5]) expect(pane(y)).toBe(1)
    // It dries up towards the soffit, step by step.
    const up = [1.6, 1.8, 2, 2.2, 2.4].map((y) => pane(y))
    for (const [i, value] of up.entries()) expect(value).toBeLessThanOrEqual(up[i - 1] ?? 1)
    expect(up.at(-1)).toBeLessThan(0.7)
    // At the back of a porch, and in the lobby behind the glass front of an atrium.
    roof(2.6, 5.5)
    for (const y of [0.8, 1.5, 2.3]) expect(pane(y)).toBeLessThan(0.05)
    roof(180, 18)
    for (const y of [0, 2, 40]) expect(pane(y)).toBe(0)
  })

  test('no post, ring, leaf, vehicle or plank', () => {
    const leaves = new MeshStandardMaterial({ alphaTest: 0.5 })
    const { roofs } = show([
      mesh(new BoxGeometry(0.4, 6, 0.4)),
      mesh(new RingGeometry(3.6, 4, 32).rotateX(-Math.PI / 2), 3),
      mesh(new PlaneGeometry(6, 6).rotateX(-Math.PI / 2), 5, leaves),
      mesh(new BoxGeometry(2, 1.18, 4.42).rotateY(0.6), 0.6),
      mesh(new BoxGeometry(9, 0.1, 1), 3),
    ])
    expect(roofs.patches).toHaveLength(0)
    expect(surface(0, 0, 0)).toBe(1)
  })

  test('follows an item that moves, and forgets one that is gone', () => {
    const { item, roofs } = show([mesh(new BoxGeometry(6, 0.2, 6), 3)])
    expect(roofs.update(item)).toBe(false)
    expect(isUnderRainRoof(new Vector3(0, 0, 0))).toBe(true)
    item.position.x = 10
    item.updateMatrixWorld()
    expect(roofs.update(item)).toBe(true)
    drawRainShelter(EYE, false, [], () => roofs.patches)
    const under = [0, 10].map((x) => isUnderRainRoof(new Vector3(x, 0, 0)))
    expect(under).toEqual([false, true])
    expect(roofs.update(undefined)).toBe(true)
    expect(roofs.patches).toHaveLength(0)
  })

  test('goes with the eye along roofs that are longer than the map, and past it all is open', () => {
    const boxes = [new Box3(new Vector3(-500, 3, -3), new Vector3(500, 3.3, 3))]
    for (const x of [0, 40, 1.5]) {
      drawRainShelter(new Vector3(x, 2, 0), x > 0, boxes, () => [])
      expect([surface(x, 0, 0), drop(x, 0, 0)]).toEqual([0, 0])
      for (const far of [-120, 120]) expect(surface(x + far, 0, 0)).toBe(0)
      expect([surface(x + 135, 0, 0), drop(x + 135, 0, 0)]).toEqual([1, 1])
      expect(isUnderRainRoof(new Vector3(x + 135, 0, 0))).toBe(false)
    }
    // At the end of them, none of the map is spent on the open country behind the eye.
    drawRainShelter(new Vector3(-520, 2, 0), true, boxes, () => [])
    for (const x of [-499, -400, -270]) expect(surface(x, 0, 0)).toBe(0)
    expect(surface(-501, 0, 0)).toBe(1)
  })

  test('a nave of 200 m is dry to its far end, wherever it is seen from', () => {
    const nave = [new Box3(new Vector3(0, 33, -7), new Vector3(200, 34, 7))]
    for (const [i, x] of [-60, -10, 1, 100, 199, 240].entries()) {
      drawRainShelter(new Vector3(x, 2, 0), i > 0, nave, () => [])
      for (const at of [1, 64, 130, 199]) {
        expect([surface(at, 0, 0), drop(at + 0.5, 0, 0)]).toEqual([0, 0])
        expect(isUnderRainRoof(new Vector3(at, 0, 0))).toBe(true)
        // As sharp at its sides as it ever was.
        for (const side of [-1, 1]) {
          expect(surface(at, 0, side * 6.7)).toBe(0)
          expect(surface(at, 0, side * 7.3)).toBe(1)
        }
      }
      for (const at of [-1, 201]) expect(surface(at, 0, 0)).toBe(1)
    }
  })

  test('a shed or a paved square far off does not cost a nave its far end', () => {
    const nave = new Box3(new Vector3(0, 33, -7), new Vector3(200, 34, 7))
    const shed = new Box3(new Vector3(-262, 3, -2), new Vector3(-258, 3.2, 2))
    const square = new Box3(new Vector3(-150, -0.2, -90), new Vector3(210, 0, 90))
    for (const others of [[shed], [square], [shed, square]])
      for (const x of [-20, 1, 100, 199]) {
        drawRainShelter(new Vector3(x, 2, 0), false, [nave, ...others], () => [])
        for (const at of [1, 64, 130, 199]) expect(surface(at, 1, 0)).toBe(0)
      }
    // The shed is dry as well, from close by.
    drawRainShelter(new Vector3(-250, 2, 0), true, [nave, shed, square], () => [])
    expect(surface(-260, 0, 0)).toBe(0)
  })

  /** Slabs of `[x, z, width, depth]` in one geometry, as a plugin merges them. */
  const slabs = (parts: readonly (readonly number[])[], turn = 0) => {
    const geometry = mergeGeometries(
      parts.map(([x, z, w, d]) => new BoxGeometry(w, 0.3, d).translate(x!, 0, z!)),
    )
    return mesh(geometry.rotateY(turn), 9)
  }

  test('a thin roof around a yard or along two sides of it, but not the yard', () => {
    for (const turn of [0, 0.4, Math.PI / 4]) {
      const at = (x: number, z: number) =>
        surface(x * Math.cos(turn) + z * Math.sin(turn), 0, z * Math.cos(turn) - x * Math.sin(turn))
      for (const wide of [2.6, 3.2, 5]) {
        const [west, north] = [
          [-25 + wide / 2, 0, wide, 40],
          [0, -20 + wide / 2, 50, wide],
        ] as const
        const [east, south] = [
          [25 - wide / 2, 0, wide, 40],
          [0, 20 - wide / 2, 50, wide],
        ] as const
        for (const parts of [
          [west, north],
          [west, north, east, south],
        ]) {
          const { roofs } = show([slabs(parts, turn)])
          expect(roofs.patches).toHaveLength(1)
          for (const [x, z] of parts) expect(at(x, z)).toBe(0)
          expect(at(-25 + wide / 2, -20 + wide / 2)).toBe(0)
          for (const [x, z] of [
            [0, 0],
            [-25 + wide + 1, 5],
            [-26.2, 0],
            [0, -21.2],
          ] as const)
            expect(at(x, z)).toBe(1)
        }
      }
    }
    // The aisle around a choir.
    show([mesh(new RingGeometry(15, 18, 64).rotateX(-Math.PI / 2), 12)])
    for (let turn = 0; turn < 6.2; turn += 0.3) {
      const [x, z] = [Math.cos(turn), Math.sin(turn)]
      expect(surface(16.5 * x, 0, 16.5 * z)).toBe(0)
      for (const out of [13.8, 19.2]) expect(surface(out * x, 0, out * z)).toBe(1)
    }
  })

  test('no truss, railing or trellis, and of a roof with one only the roof', () => {
    const lines = (count: number, pitch: number, thick: number) =>
      Array.from({ length: count }, (_, i) => [0, (i - count / 2) * pitch, 24, thick])
    const across = lines(9, 3, 0.4).map(([x, z, w, d]) => [z!, x!, d!, w!])
    const truss = [...lines(9, 3, 0.4), ...across]
    const rail = [
      [0, -12, 30, 0.1],
      [0, 12, 30, 0.1],
      [-15, 0, 0.1, 24],
      [15, 0, 0.1, 24],
    ]
    for (const parts of [truss, rail, lines(46, 0.52, 0.12), lines(40, 0.6, 0.18)])
      for (const turn of [0, 0.3]) expect(show([slabs(parts, turn)]).roofs.patches).toHaveLength(0)
    show([slabs([...rail, [-10, 0, 4, 20]])])
    expect(surface(-10, 0, 0)).toBe(0)
    for (const [x, z] of [
      [15, 0],
      [5, 12],
      [0, 0],
    ] as const)
      expect(surface(x, 0, z)).toBe(1)
  })

  test('reads a part from its place in the scene', () => {
    const roofs = new ItemRoofs()
    const item = new Group().add(mesh(new BoxGeometry(6, 0.2, 6)))
    new Group().add(item).applyMatrix4(new Matrix4().makeTranslation(3, 9, -3))
    item.parent!.updateMatrixWorld()
    roofs.update(item)
    const [patch] = roofs.patches
    expect([patch!.x, patch!.z]).toEqual([0, -12])
    expect(Math.max(...patch!.heights)).toBeCloseTo(9.1, 5)
  })
})
