import { expect, test } from 'bun:test'
import { type RootState, useThree } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { useLayoutEffect } from 'react'
import {
  type Intersection,
  Mesh,
  Object3D,
  OrthographicCamera,
  SphereGeometry,
  Vector2,
} from 'three'
import {
  EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY,
  EDITOR_POINT_HIT_AREA_USER_DATA_KEY,
} from '../../../lib/direct-manipulation'
import { EditorHandleHitPriority, prioritizeEditorHandleHits } from './handle-hit-priority'

function hit(name: string, distance: number, handle = false): Intersection {
  const object = new Object3D()
  object.name = name
  if (handle) object.userData[EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY] = true
  return { object, distance, point: undefined as never }
}
const names = (hits: Intersection[]) => hits.map((entry) => entry.object.name)

test('a handle behind a wall comes first, so the hover goes where the press goes', () => {
  const hits = [hit('wall', 3), hit('floor', 5), hit('up', 6, true), hit('cube', 6.2, true)]
  expect(names(prioritizeEditorHandleHits(hits))).toEqual(['up', 'cube', 'wall', 'floor'])
})

test('of handles that overlap, the one whose middle is nearest to the pointer goes first', () => {
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
  camera.position.z = 5
  camera.updateMatrixWorld()
  const grip = (name: string, x: number, distance: number) => {
    const object = new Mesh(new SphereGeometry(0.2))
    object.name = name
    object.position.x = x
    object.updateMatrixWorld()
    object.userData[EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY] = true
    return { object, distance, point: undefined as never }
  }
  const hits = [hit('wall', 2), grip('arrow', 0.15, 3), grip('dot', 0, 4)]
  const at = (x: number) =>
    names(
      prioritizeEditorHandleHits(hits, {
        camera,
        pointer: new Vector2(x, 0),
        size: { width: 800, height: 800 },
      }),
    )
  expect(at(0.05)).toEqual(['dot', 'arrow', 'wall'])
  expect(at(0.1)).toEqual(['arrow', 'dot', 'wall'])
  // A corner under an arrow is taken wherever the two overlap.
  hits[2]!.object.userData[EDITOR_POINT_HIT_AREA_USER_DATA_KEY] = true
  expect(at(0.1)).toEqual(['dot', 'arrow', 'wall'])
  hits.push(grip('other dot', 0.12, 2))
  hits.at(-1)!.object.userData[EDITOR_POINT_HIT_AREA_USER_DATA_KEY] = true
  expect(at(0.1)).toEqual(['other dot', 'dot', 'arrow', 'wall'])
})

test('without a handle on the ray the order is untouched', () => {
  const hits = [hit('wall', 3), hit('floor', 5)]
  expect(prioritizeEditorHandleHits(hits)).toBe(hits)
})

test('mounted, it is the canvas event filter; unmounted, the previous one comes back', async () => {
  let state: RootState | null = null
  const Probe = () => {
    state = useThree((root) => root)
    return null
  }
  const previous = (hits: Intersection[]) => hits.filter((entry) => entry.object.name !== 'grid')
  const Previous = () => {
    const setEvents = useThree((root) => root.setEvents)
    useLayoutEffect(() => setEvents({ filter: previous }), [setEvents])
    return null
  }
  const before = await create(
    <>
      <Probe />
      <Previous />
    </>,
  )
  await before.update(
    <>
      <Probe />
      <Previous />
      <EditorHandleHitPriority />
    </>,
  )
  const hits = [hit('grid', 1), hit('wall', 3), hit('cube', 6, true)]
  const filter = (state as RootState | null)?.events.filter
  expect(names(filter!(hits, state!))).toEqual(['cube', 'wall'])
  await before.update(
    <>
      <Probe />
      <Previous />
    </>,
  )
  expect((state as RootState | null)?.events.filter).toBe(previous)
  await before.unmount()
})
