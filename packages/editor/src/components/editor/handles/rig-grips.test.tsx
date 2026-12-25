import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import type { AnyNode, CanonicalHandleDescriptor } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { act } from 'react'
import { Group, type Mesh, PerspectiveCamera, Vector3 } from 'three'
import { EDITOR_LAYER } from '../../../lib/constants'
import { gripPart, heldGrip, isPoint } from '../../../lib/grip-spacing'
import { polygonPointHandles } from '../../../lib/polygon-point-handles'
import { metresPerPixel, PointControl } from './point-control'
import { hoverPoint, revealRigGrips, spaceRigGrips } from './rig-grips'

const actEnvironment = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
beforeAll(() => Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true))
afterAll(() => Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment))

const place = { position: () => [0, 0, 0] as const }
const point = (data: object) =>
  ({ kind: 'point', placement: place, apply: () => ({}), ...data }) as CanonicalHandleDescriptor

test('a point that is free on its plane is a dot, and what has a direction keeps its arrows', () => {
  for (const free of [
    point({}),
    point({ endpoint: 'end', field: 'end', plan: () => null }),
    point({ list: { field: 'path', index: 1, minLength: 2 }, field: 'path.1' }),
    point({ role: 'add', field: 'polygon' }),
    point({ field: 'end', plane: 'node-normal' }),
    { kind: 'action', shape: 'corner-picker', placement: place } as CanonicalHandleDescriptor,
  ]) {
    expect(isPoint(gripPart(free))).toBe(true)
    expect(gripPart(free).rank).toBe(0)
  }
  for (const arrow of [
    point({ mover: true }),
    point({ axis: 'x', field: 'polygon' }),
    point({ commit: () => {} }),
    { kind: 'action', placement: place } as CanonicalHandleDescriptor,
  ])
    expect(isPoint(gripPart(arrow))).toBe(false)
})

const size = { width: 1000, height: 1000 }
/** Looks straight down on `metres` of floor. */
const above = (metres: number) => {
  const camera = new PerspectiveCamera(90, 1, 0.1, 1000)
  camera.position.set(0, metres / 2, 0)
  camera.up.set(0, 0, -1)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)
  return camera
}
const handlesOf = (ring: [number, number][]) =>
  polygonPointHandles({ id: 'x', parentId: 'level' } as unknown as AnyNode, 'polygon', ring, 0)
function rigOf(handles: CanonicalHandleDescriptor[], held = -1) {
  const rig = new Group()
  for (const [index, handle] of handles.entries()) {
    const [grip, root, body] = [new Group(), new Group(), new Group()]
    grip.userData = { grip: gripPart(handle), gripHeld: index === held }
    root.position.fromArray([...handle.placement.position({} as never, {} as never)])
    root.rotation.y = handle.placement.rotationY?.({} as never, {} as never) ?? 0
    body.userData.gripReach = 0.05
    rig.add(grip.add(root.add(body)))
  }
  rig.updateMatrixWorld(true)
  const body = (index: number) => rig.children[index]!.children[0]!.children[0]!
  return { rig, body, shown: () => handles.flatMap((_, i) => (body(i).visible ? [i] : [])) }
}
const square = (half: number): [number, number][] => [
  [-half, -half],
  [half, -half],
  [half, half],
  [-half, half],
]
const CORNERS = [0, 3, 6, 9]
const SIDES = [1, 4, 7, 10]
const ADDED = [2, 5, 8, 11]
const sorted = (...lists: number[][]) => lists.flat().sort((a, b) => a - b)

test('points that may be added show around the outline the pointer is at, and never over a corner', () => {
  const { rig, shown } = rigOf(handlesOf(square(2)))
  const camera = above(10)
  const at = (pointer: [number, number], view = camera) => {
    revealRigGrips(rig, view, size, pointer, false)
    return shown()
  }
  expect(at([400, 0])).toEqual(sorted(CORNERS, SIDES))
  // Inside it, and beside it.
  expect(at([20, 30])).toEqual(sorted(CORNERS, SIDES, ADDED))
  expect(at([220, 0])).toEqual(sorted(CORNERS, SIDES, ADDED))
  // 40 px across: a corner is within the reach of every middle.
  expect(at([0, 0], above(100))).toEqual(sorted(CORNERS, SIDES))
  // 8 px across: the corners are drawn over each other, and one shows.
  expect(at([0, 0], above(500))).toEqual(sorted([0], SIDES))
})

test('where nothing hovers, the points that may be added show with the shape', () => {
  const { rig, shown } = rigOf(handlesOf(square(2)))
  const hover = Reflect.get(globalThis, 'matchMedia')
  const at = (none: boolean) => {
    Reflect.set(globalThis, 'matchMedia', () => ({ matches: none }))
    // The last touch was far away.
    revealRigGrips(rig, above(10), size, hoverPoint({ x: 0.9, y: 0.9 }, size), false)
    return shown()
  }
  try {
    expect(at(false)).toEqual(sorted(CORNERS, SIDES))
    expect(at(true)).toEqual(sorted(CORNERS, SIDES, ADDED))
    expect(at(false)).toEqual(sorted(CORNERS, SIDES))
  } finally {
    Reflect.set(globalThis, 'matchMedia', hover)
  }
})

test('what a side gains is found by its name, wherever the kind lists its corners', () => {
  const handles = [...handlesOf(square(2))].reverse()
  const add = handles.findIndex((handle) => handle.kind === 'point' && handle.role === 'add')
  const taken = handles[add] as { becomes?: string }
  expect(taken.becomes).toBe('polygon.4')
  expect(heldGrip(handles, add)).toBe(null)
  const other = handles.findIndex((handle) => (handle as typeof taken).becomes === 'polygon.2')
  expect((handles[heldGrip(handles, other)!] as { field?: string }).field).toBe('polygon.2')
})

test('sixty corners take no more work a frame than four, but where the view or the shape changes', () => {
  const circle = (corners: number) =>
    Array.from({ length: corners }, (_, i): [number, number] => {
      const turn = (i / corners) * Math.PI * 2
      return [4 * Math.cos(turn), 4 * Math.sin(turn)]
    })
  /** Distances and projections: what the spacing is made of. */
  const work = (corners: number) => {
    const { rig } = rigOf(handlesOf(circle(corners)))
    const camera = above(10)
    const counts = [spyOn(Math, 'hypot'), spyOn(Vector3.prototype, 'applyMatrix4')]
    const frame = (pointer: [number, number]) => {
      for (const count of counts) count.mockClear()
      spaceRigGrips(rig, camera, size)
      revealRigGrips(rig, camera, size, pointer, false)
      return counts.reduce((sum, count) => sum + count.mock.calls.length, 0)
    }
    try {
      frame([0, 0])
      const still = frame([0, 0])
      let swept = 0
      for (let x = 0; x < 600; x += 5) swept += frame([x, 10])
      let orbit = 0
      for (let turn = 0; turn < 10; turn++) {
        camera.position.x += 0.05
        camera.updateMatrixWorld(true)
        orbit += frame([0, 0])
      }
      rig.children[0]!.children[0]!.position.x += 0.1
      const moved = frame([0, 0])
      for (const count of counts) count.mockClear()
      rig.children[0]!.children[0]!.position.x += 0.1
      revealRigGrips(rig, camera, size, [0, 0], true)
      const dragged = counts.reduce((sum, count) => sum + count.mock.calls.length, 0)
      return { still, swept, orbit, moved, dragged }
    } finally {
      for (const count of counts) count.mockRestore()
    }
  }
  const [four, sixty] = [work(4), work(60)]
  // Whether the pointer has moved, and nothing else.
  expect(sixty.still).toBeLessThanOrEqual(1)
  expect(sixty.dragged).toBe(0)
  expect(sixty.moved).toBeGreaterThan(0)
  // Over a still view the pointer's way across the outline and out of it.
  expect(sixty.swept).toBeLessThanOrEqual(5 * four.swept)
  // The view turns: each corner is placed once, and looks at its neighbours alone.
  expect(sixty.orbit).toBeLessThanOrEqual((60 / 4) * 2 * four.orbit)
})

test('in hand, the corners stay and the arrows of the other sides go', () => {
  const handles = handlesOf(square(2))
  for (const [taken, held, left] of [
    [3, 3, []],
    [4, 4, [4]],
    // The corner a side gains, once the outline has it.
    [2, 3, []],
  ] as const) {
    expect(heldGrip(handles, taken)).toBe(held)
    const { rig, shown } = rigOf(handles, held)
    revealRigGrips(rig, above(10), size, [0, 0], true)
    expect(shown()).toEqual(sorted(CORNERS, [...left]))
  }
})

test('the arrow of a side stands clear of its middle, out of the outline, whichever way it turns', () => {
  for (const ring of [square(1), square(1).reverse()]) {
    const { rig, body } = rigOf(handlesOf(ring))
    spaceRigGrips(rig, above(10), size)
    rig.updateMatrixWorld(true)
    for (const index of SIDES) {
      const [x, , z] = body(index).matrixWorld.elements.slice(12)
      expect(Math.max(Math.abs(x!), Math.abs(z!))).toBeGreaterThan(1.2)
      expect(Math.min(Math.abs(x!), Math.abs(z!))).toBeLessThan(1e-6)
    }
    for (const index of [...CORNERS, ...ADDED]) expect(body(index).position.length()).toBe(0)
  }
})

test('pointing at a dot, or taking it, builds no material', async () => {
  const dot = (hover: boolean, held = false) => (
    <PointControl
      held={held}
      hover={hover}
      onHoverChange={() => {}}
      onPointerDown={() => {}}
      position={[0, 0, 0]}
    />
  )
  const renderer = await create(dot(false), { width: 800, height: 600 })
  try {
    const mark = () => {
      const found: Mesh[] = []
      ;(renderer.scene.instance as unknown as Group).traverse((object) => {
        if (object.userData.pointLook) found.push(object as Mesh)
      })
      return found[0]!
    }
    await renderer.advanceFrames(1, 16)
    const first = mark()
    const material = first.material
    const rest = first.userData.pointLook.radius
    await act(async () => renderer.update(dot(true)))
    await renderer.advanceFrames(1, 16)
    expect(mark().userData.pointLook.radius).toBeGreaterThan(rest)
    expect(mark().material).toBe(material)
    await act(async () => renderer.update(dot(true, true)))
    await renderer.advanceFrames(1, 16)
    expect(mark().userData.pointLook.held).toBe(1)
    expect(mark().material).toBe(material)
  } finally {
    await act(async () => renderer.unmount())
  }
})

test('two dots that overlap keep their size, and nothing of a dot is left with the last one', async () => {
  const dots = (
    <>
      {[0, 0.1].map((x) => (
        <PointControl
          hover={false}
          key={x}
          onHoverChange={() => {}}
          onPointerDown={() => {}}
          position={[x, 0, 0]}
        />
      ))}
    </>
  )
  const renderer = await create(dots, { width: 800, height: 600 })
  await renderer.advanceFrames(2, 16)
  const placed = spyOn(Vector3.prototype, 'applyMatrix4')
  await renderer.advanceFrames(3, 16)
  expect(placed).not.toHaveBeenCalled()
  placed.mockRestore()
  const materials = new Set<{ addEventListener: Mesh['addEventListener'] }>()
  const reach: number[] = []
  // As the thumbnail's camera: a point never stands in a picture of the project.
  const picture = new PerspectiveCamera()
  picture.layers.disable(EDITOR_LAYER)
  let pictured = 0
  ;(renderer.scene.instance as unknown as Group).traverse((object) => {
    if ((object as Mesh).isMesh && object.layers.test(picture.layers)) pictured++
    if (object.userData.pointLook) materials.add((object as Mesh).material as never)
    if (object.userData.editorPointHitArea) {
      reach.push(object.getWorldScale(new Vector3()).x)
    }
  })
  expect(pictured).toBe(0)
  expect(reach).toHaveLength(2)
  expect(reach[0]).toBeCloseTo(reach[1]!, 2)
  expect(materials.size).toBe(1)
  let gone = 0
  for (const material of materials)
    material.addEventListener('dispose' as never, (() => gone++) as never)
  await act(async () => renderer.unmount())
  await Promise.resolve()
  expect(gone).toBe(1)
})

test('a pixel takes twice the room at twice the distance', () => {
  const at = new Vector3()
  expect(metresPerPixel(above(20), at, 1000)).toBeCloseTo(2 * metresPerPixel(above(10), at, 1000))
  expect(metresPerPixel(above(10), at, 1000)).toBeCloseTo(0.01)
})
