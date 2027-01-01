import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { nodeRegistry, ShelfNode, sceneRegistry, useScene } from '@pascal-app/core'
import { BoxGeometry, Group, Mesh, Raycaster, Vector3 } from 'three'
import type { FrameWorkBudget } from '../../../engine/stream-contracts'
import useViewer from '../../../store/use-viewer'
import { type WalkWorld, withinWalkCoverage } from './build-collider-world'
import { prepareWalk } from './walk-ahead'
import { acquireWalkColliderCells, advanceWalkCells } from './walk-collider-cells'

const DOWN = new Vector3(0, -1, 0)
const DECK = ShelfNode.parse({ id: 'shelf_deck' })
const FAR = ShelfNode.parse({ id: 'shelf_far' })
const EYE = new Vector3(0, 1.4, 0)
let restore: () => void

/** A deck to stand on, and as many things 230 m away as it takes for the index to last a while. */
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  nodeRegistry._register({
    kind: 'shelf',
    schemaVersion: 1,
    schema: ShelfNode as never,
    category: 'furnish',
    capabilities: {},
  })
  useScene.setState({ nodes: { [DECK.id]: DECK, [FAR.id]: FAR }, dirtyNodes: new Set() })
  sceneRegistry.nodes.set(DECK.id, new Mesh(new BoxGeometry(200, 0.2, 4).translate(0, -0.1, 0)))
  const far = new Group()
  for (let i = 0; i < 6000; i++) {
    const thing = new Mesh(new BoxGeometry(1, 1, 1))
    thing.position.set(230 + i, 0, 0)
    far.add(thing)
  }
  far.updateMatrixWorld(true)
  sceneRegistry.nodes.set(FAR.id, far)
})

afterEach(() => {
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, dirtyNodes: new Set() })
  restore()
})

/** What a model does that has streamed in, wherever it stands. */
const streamIn = () => useViewer.setState((s) => ({ geometryRevision: s.geometryRevision + 1 }))
const floorUnder = (world: WalkWorld | null, at = EYE) =>
  new Raycaster(at, DOWN, 0, 3).intersectObjects(world?.meshes ?? [])[0]?.point.y

function build(lease: ReturnType<typeof acquireWalkColliderCells>, at = EYE) {
  for (let i = 0; i < 400; i++) {
    const world = lease.stream.advance(at, false, undefined, true)
    if (world) return world
  }
  throw new Error('no ground after 400 frames')
}

test('models that go on streaming in elsewhere do not start the build over', () => {
  let lease = acquireWalkColliderCells(undefined, false)
  const { stream } = lease
  let world = stream.advance(EYE, false, undefined, true)
  expect(world).toBeNull()
  for (let frame = 0; !world && frame < 400; frame++) {
    streamIn()
    const next = acquireWalkColliderCells(undefined, false)
    lease.release()
    lease = next
    expect(lease.stream).toBe(stream)
    world = lease.stream.advance(EYE, false, undefined, true)
  }
  expect(floorUnder(world)).toBeCloseTo(0)
  expect(lease.behind).toBe(true)
  // Enough to stand on, but whoever stands already gets the scene as it is.
  const waiting = acquireWalkColliderCells(undefined, false)
  expect(waiting.stream).toBe(stream)
  const standing = acquireWalkColliderCells(undefined)
  expect(standing.stream).not.toBe(stream)
  expect(standing.behind).toBe(false)
  for (const each of [lease, waiting, standing]) each.release()
})

test('the driver who gets out finds the ground that was prepared on the way', () => {
  const ahead = prepareWalk(null, EYE.toArray())
  for (let frame = 0; frame < 400; frame++) {
    ahead.step()
    if (frame % 3 === 0) streamIn()
  }
  const lease = acquireWalkColliderCells(undefined, false)
  ahead.release()
  expect(floorUnder(lease.stream.advance(EYE, false, undefined, true))).toBeCloseTo(0)
  lease.release()
})

test('and stands on it at once, though more of the surroundings is still being asked for', () => {
  const ahead = prepareWalk(null, EYE.toArray())
  const lease = acquireWalkColliderCells(undefined, false)
  for (let frame = 0; !lease.stream.standing && frame < 400; frame++) ahead.step()
  const { stream } = lease
  expect(stream.needsUpdate(EYE)).toBe(true)
  const none = { tryStart: () => false } as unknown as FrameWorkBudget
  const landing = stream.advance(EYE, false, none, true)
  expect(stream.pending).toBe(true)
  expect(floorUnder(landing)).toBeCloseTo(0)
  // Not for someone who is elsewhere by now.
  expect(stream.advance(EYE.clone().setX(40), false, none, true)).toBeNull()
  ahead.release()
  lease.release()
})

test('listing a large scene takes the time it is given, not a number of frames', () => {
  let time = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => (time += 0.001))
  try {
    const lease = acquireWalkColliderCells(undefined, false)
    let frames = 0
    for (; !lease.stream.standing && frames < 100; frames++, time += 80)
      lease.stream.advance(EYE, false, undefined, true)
    expect(frames).toBeLessThan(5)
    lease.discard()
  } finally {
    clock.mockRestore()
  }
})

test('an edited scene, and a place without a floor, are looked at anew', () => {
  const first = acquireWalkColliderCells(undefined, false)
  first.stream.advance(EYE, false, undefined, true)
  useScene.setState((s) => ({ nodes: { ...s.nodes, [FAR.id]: { ...FAR, visible: false } } }))
  const edited = acquireWalkColliderCells(undefined, false)
  expect(edited.stream).not.toBe(first.stream)
  // Nothing to land on out there yet.
  const out = new Vector3(0, 1.4, 60)
  for (let i = 0; i < 400 && edited.stream.building; i++)
    expect(edited.stream.advance(out, false, undefined, true)).toBeNull()
  expect(edited.stream.building).toBe(false)
  streamIn()
  const again = acquireWalkColliderCells(undefined, false)
  expect(again.stream).not.toBe(edited.stream)
  for (const each of [first, edited, again]) each.release()
})

test('what is taken away during a build is gone with the next one', () => {
  const wall = ShelfNode.parse({ id: 'shelf_wall' })
  useScene.setState((s) => ({ nodes: { ...s.nodes, [wall.id]: wall } }))
  const mesh = new Mesh(new BoxGeometry(0.2, 3, 4).translate(3, 1.5, 0))
  sceneRegistry.nodes.set(wall.id, mesh)
  const ahead = new Raycaster(EYE, new Vector3(1, 0, 0), 0, 5)
  const blocked = (world: WalkWorld) => ahead.intersectObjects(world.meshes!).length
  const first = acquireWalkColliderCells(undefined, false)
  expect(first.stream.advance(EYE, false, undefined, true)).toBeNull()
  sceneRegistry.nodes.delete(wall.id)
  streamIn()
  const stale = acquireWalkColliderCells(undefined, false)
  build(stale)
  const fresh = acquireWalkColliderCells(undefined)
  expect(blocked(build(fresh))).toBe(0)
  for (const each of [first, stale, fresh]) each.release()
})

test('the ground follows a runner while the models stream in, and is never a step short', () => {
  let installed = acquireWalkColliderCells(undefined, false)
  let world = build(installed)
  let next: typeof installed | null = null
  const runner = EYE.clone()
  let refreshed = 0
  for (let frame = 0; frame < 900; frame++) {
    runner.x += 5 / 60
    if (frame % 5 === 0) streamIn()
    if (!next) next = acquireWalkColliderCells(undefined)
    else {
      const again = acquireWalkColliderCells(undefined)
      next.release()
      next = again
    }
    const built = advanceWalkCells(next, installed, runner, false, undefined, false)
    if (built.world) world = built.world
    if (built.world && built.lease !== installed) {
      installed.release()
      installed = built.lease
      next = null
      refreshed++
    }
    expect(withinWalkCoverage(world, runner)).toBe(true)
  }
  expect(refreshed).toBeGreaterThan(1)
  next?.release()
  installed.release()
})

test('cells that were built while their floor was are for nobody else', () => {
  const lease = acquireWalkColliderCells(undefined, false)
  build(lease)
  lease.discard()
  const next = acquireWalkColliderCells(undefined, false)
  expect(next.stream).not.toBe(lease.stream)
  next.release()
})

test('nobody waits for workers that are busy with the rest of the scene', () => {
  // The compiler asks the same ones for every shape that streams in, and they answer in order.
  const never = { run: () => new Promise<{}>(() => {}) }
  let time = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => time)
  try {
    const lease = acquireWalkColliderCells(never, false)
    const runner = EYE.clone()
    let world: WalkWorld | null = null
    for (let frame = 0; !world && frame < 60; frame++, time += 16)
      world = lease.stream.advance(runner, false, undefined, true)
    expect(floorUnder(world)).toBeCloseTo(0)
    for (let frame = 0; frame < 600; frame++, time += 16) {
      runner.x += 5 / 60
      world = lease.stream.advance(runner, false) ?? world
      expect(withinWalkCoverage(world!, runner)).toBe(true)
    }
    lease.release()
  } finally {
    clock.mockRestore()
  }
})

test('a frame that grants the walk a little does not make it wait longer than one that refuses', () => {
  let time = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => (time += 0.02))
  const frames = (grants: number) => {
    const lease = acquireWalkColliderCells(undefined, false)
    let count = 0
    for (let world = null; !world && count < 2000; count++, time += 80) {
      let left = grants
      const budget = { tryStart: () => left-- > 0 } as unknown as FrameWorkBudget
      world = lease.stream.advance(EYE, false, budget, true) as never
    }
    lease.discard()
    return count
  }
  try {
    const refused = frames(0)
    expect(refused).toBeLessThan(60)
    expect(frames(5)).toBeLessThanOrEqual(refused)
  } finally {
    clock.mockRestore()
  }
})

/** What a walk stands on while `next` is built: a lease that stays has news, or none. */
function replace(
  next: ReturnType<typeof acquireWalkColliderCells>,
  installed: ReturnType<typeof acquireWalkColliderCells>,
  ground: WalkWorld,
) {
  let turn = advanceWalkCells(next, installed, EYE, false, undefined, false)
  for (let frame = 0; frame < 400 && next.stream.building; frame++) {
    // Nobody falls while it is not known yet what there is instead.
    expect(turn.lease).toBe(installed)
    turn = advanceWalkCells(next, installed, EYE, false, undefined, false)
  }
  expect(next.stream.building).toBe(false)
  return { ...turn, ground: turn.lease === installed ? (turn.world ?? ground) : turn.world }
}

test('a floor that is taken away is not stood on any more', () => {
  const installed = acquireWalkColliderCells(undefined)
  const deck = build(installed)
  expect(floorUnder(deck)).toBeCloseTo(0)
  useScene.setState({ nodes: { [FAR.id]: FAR } })
  sceneRegistry.nodes.delete(DECK.id)
  const next = acquireWalkColliderCells(undefined)
  const { lease, ground } = replace(next, installed, deck)
  expect(lease).toBe(next)
  expect(floorUnder(ground)).toBeUndefined()
  next.release()
  installed.release()
})

test('a build that is behind cannot take the floor away', () => {
  const installed = acquireWalkColliderCells(undefined)
  const deck = build(installed)
  useScene.setState({ nodes: { [FAR.id]: FAR } })
  const first = acquireWalkColliderCells(undefined)
  streamIn()
  const late = acquireWalkColliderCells(undefined)
  expect(late.behind).toBe(true)
  const { lease, ground } = replace(late, installed, deck)
  expect(lease).toBe(installed)
  expect(floorUnder(ground)).toBeCloseTo(0)
  for (const each of [first, late, installed]) each.release()
})
