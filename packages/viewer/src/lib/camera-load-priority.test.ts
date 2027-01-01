import { expect, jest, test } from 'bun:test'
import { PerspectiveCamera, Sphere, Vector3 } from 'three'
import { CameraLoadOrder, CameraLoadQueue, CameraLoadView } from './camera-load-priority'

const camera = () => {
  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 500)
  camera.updateMatrixWorld()
  return camera
}
const at = (x: number, z: number, radius: number) => ({
  sphere: new Sphere(new Vector3(x, 0, z), radius),
})

test('the place itself loads first, then what is in view by footprint, then the rest', () => {
  const subjects = {
    cupFar: at(0, -40, 0.05),
    sofaBehind: at(0, 5, 1.5),
    helipad: at(0, -80, 28),
    chairFar: at(0, -30, 0.6),
    wall: { first: true },
    sofa: at(0, -5, 1.5),
    chairNear: at(0, -6, 0.6),
  }
  const order = new CameraLoadOrder<keyof typeof subjects>().next(
    Object.keys(subjects) as (keyof typeof subjects)[],
    1,
    camera(),
    (id) => subjects[id],
  )
  expect(order).toEqual([
    'wall',
    'helipad',
    'sofa',
    'chairNear',
    'chairFar',
    'cupFar',
    'sofaBehind',
  ])
})

test('a load that does not say where it stands is ranked last', () => {
  expect(new CameraLoadView(camera()).score({ sphere: null })).toBe(0)
})

test('an order holds until the queue gains an entry or the camera moves', () => {
  const view = camera()
  const order = new CameraLoadOrder<string>()
  let described = 0
  const next = (revision: number) =>
    order.next(['a', 'b'], revision, view, () => {
      described++
      return at(0, -5, 1)
    })
  expect(next(1)).toEqual(['a', 'b'])
  view.position.x = 0.5
  view.rotation.y = 0.05
  view.updateMatrixWorld()
  expect(next(1)).toBeUndefined()
  expect(described).toBe(2)
  expect(next(2)).toBeDefined()
  view.rotation.y = 0.5
  view.updateMatrixWorld()
  expect(next(2)).toBeDefined()
  view.position.x = 4
  view.updateMatrixWorld()
  expect(next(2)).toBeDefined()
  view.fov = 20
  view.updateProjectionMatrix()
  expect(next(2)).toBeDefined()
  expect(next(2)).toBeUndefined()
})

test('ordering four thousand items describes each once', () => {
  const ids = Array.from({ length: 4000 }, (_, i) => i)
  let described = 0
  const order = new CameraLoadOrder<number>().next(ids, 1, camera(), (i) => {
    described++
    return at((i % 60) - 30, -(i % 97), 0.5)
  })!
  expect(described).toBe(4000)
  expect(new Set(order).size).toBe(4000)
})

test('each turn goes to what the camera needs at that moment', async () => {
  const queue = new CameraLoadQueue(1)
  const view = camera()
  queue.camera = view
  const started: string[] = []
  const ask = (name: string, subject: ReturnType<typeof at>) =>
    queue.request(subject, () => started.push(name))
  const near = ask('near', at(0, -5, 1))
  const ahead = ask('ahead', at(0, -20, 1))
  const behind = ask('behind', at(0, 8, 1))
  const gone = ask('gone', at(0, -6, 1))
  await Promise.resolve()
  expect(started).toEqual(['near'])
  gone()
  view.rotation.y = Math.PI
  view.updateMatrixWorld()
  near()
  near()
  expect(started).toEqual(['near', 'behind'])
  behind()
  expect(started).toEqual(['near', 'behind', 'ahead'])
  ahead()
})

test('full models hold back while silhouettes are arriving', async () => {
  const queue = new CameraLoadQueue(3, 1)
  const started: number[] = []
  const arrived = queue.expectSilhouette()
  for (let i = 0; i < 4; i++) queue.request(at(0, -5, 1), () => started.push(i))
  await Promise.resolve()
  expect(started).toHaveLength(1)
  arrived()
  arrived()
  expect(started).toHaveLength(3)
})

test('loads of one file share a turn, and hold it until the last of them ends', async () => {
  const queue = new CameraLoadQueue(1)
  const started: string[] = []
  const ask = (name: string, file: string, z: number) =>
    queue.request({ ...at(0, z, 1), file }, () => started.push(name))
  const near = ask('chair', 'chair.glb', -5)
  const table = ask('table', 'table.glb', -8)
  const far = ask('same chair', 'chair.glb', -50)
  await Promise.resolve()
  expect(started).toEqual(['chair', 'same chair'])
  near()
  expect(started).toHaveLength(2)
  const late = ask('late chair', 'chair.glb', -90)
  await Promise.resolve()
  expect(started).toEqual(['chair', 'same chair', 'late chair'])
  far()
  late()
  expect(started.at(-1)).toBe('table')
  table()
})

test('models that land are shown together: when the last is in, or a second later', async () => {
  jest.useFakeTimers()
  try {
    const queue = new CameraLoadQueue(2)
    const shown: string[] = []
    const ends = ['a', 'b', 'c', 'd'].map(() => queue.request(at(0, -5, 1), () => {}))
    await Promise.resolve()
    ends[0]!(() => shown.push('a'))
    ends[1]!(() => shown.push('b'))
    expect(shown).toEqual([])
    jest.advanceTimersByTime(1000)
    expect(shown).toEqual(['a', 'b'])
    ends[2]!(() => shown.push('c'))
    ends[3]!(() => shown.push('d'))
    expect(shown).toEqual(['a', 'b', 'c', 'd'])
  } finally {
    jest.useRealTimers()
  }
})

test('a load counts as unshown until what it brought is on screen, for what is in view and tall enough', () => {
  const place = (id: string, z: number, size: number) => ({
    id,
    sphere: new Sphere(new Vector3(0, size / 2, z), (size * Math.sqrt(3)) / 2),
  })
  const queue = new CameraLoadQueue(1)
  const start = () => {}
  const facade = queue.request(place('facade', -100, 60), start)
  const statue = queue.request(place('statue', -20, 10), start)
  queue.request(place('cup', -5, 0.1), start)
  queue.request(place('behind', 90, 60), start)
  const unshown = () => queue.unshownInView(180, 720)
  expect(unshown()).toEqual([])
  queue.camera = camera()
  expect(unshown()).toEqual(['facade', 'statue'])
  jest.useFakeTimers()
  try {
    // It landed, but waits to be shown with the others.
    facade(() => {})
    expect(unshown()).toEqual(['facade', 'statue'])
    jest.advanceTimersByTime(1000)
    expect(unshown()).toEqual(['statue'])
    // One that failed, or left the scene, is not waited for.
    statue()
    expect(unshown()).toEqual([])
  } finally {
    jest.useRealTimers()
  }
})
