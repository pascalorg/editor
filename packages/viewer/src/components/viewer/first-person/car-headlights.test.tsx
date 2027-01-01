import { afterEach, beforeEach, expect, test } from 'bun:test'
import { useScene } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { type Object3D, type Scene, SpotLight, Vector3 } from 'three'
import { registerRoomShadowSpots } from '../../../lib/daylight/room-shadow-lighting'
import { GatedSpotLightNode } from '../../../lib/daylight/room-spot-gate'
import { registerCarKinds, standIn } from './__tests__/car-kinds.fixture'
import { borrowHeadlights, CarHeadlights } from './car-headlights'

const before = useScene.getState()
let forget = () => {}
beforeEach(() => {
  forget = registerCarKinds()
})
afterEach(() => {
  useScene.setState(before, true)
  forget()
})

const car = standIn('acme:kart', 'kart_car')
const bench = { id: 'bench_a', type: 'acme:bench' }
const load = (...nodes: { id: string }[]) =>
  useScene.setState({
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: nodes.map((node) => node.id),
  } as never)

/** What Three hashes into the program of every lit surface. */
const lightsOf = (scene: Object3D) => {
  const ids: number[] = []
  scene.traverseVisible((object) => 'isLight' in object && ids.push(object.id))
  return ids
}

/** The spots of the rooms, as they hang there while the eye is outside: dark, and in the light set. */
function hangRoomSpots(scene: Object3D) {
  const spots = [0, 1, 2].map((slot) => {
    const spot = new SpotLight(0xffc080, 0, 9, 1.38, 0.85, 2)
    spot.position.set(slot, 2.5, 0)
    spot.target.position.set(slot, 0, 0)
    spot.castShadow = true
    scene.add(spot)
    return spot
  })
  return { spots, unhang: registerRoomShadowSpots(scene as Scene, spots) }
}
/** Whole frames: `advanceFrames(n)` runs each hook n times before the next one. */
const draw = async (renderer: { advanceFrames(n: number, dt: number): Promise<void> }) => {
  for (let i = 0; i < 3; i++) await renderer.advanceFrames(1, 1 / 60)
}
const aimOf = (spot: SpotLight) => [
  spot.color.getHex(),
  ...[spot.intensity, spot.distance, spot.angle, spot.penumbra, spot.decay],
  ...spot.position.toArray(),
  ...spot.target.position.toArray(),
]

test('the headlights shine through the dark room spots, and add no light to any program', async () => {
  for (const nodes of [[car], [bench]]) {
    load(...nodes)
    const renderer = await create(<CarHeadlights />)
    const scene = renderer.scene.instance as unknown as Object3D
    const { spots, unhang } = hangRoomSpots(scene)
    const lights = spots.map((spot) => spot.id)
    const hung = spots.map(aimOf)
    // The rooms look at their spots at 7, between the two halves of the loan.
    let seen: (number | string)[][] = []
    const claims = [false, false, false]
    function Rooms() {
      useFrame(() => {
        seen = spots.map(aimOf)
        spots.forEach((spot, i) => {
          spot.intensity = claims[i] ? 5 : 0
        })
      }, 7)
      return null
    }
    await renderer.update(
      <>
        <CarHeadlights />
        <Rooms />
      </>,
    )
    expect(lightsOf(scene)).toEqual(lights)

    const headlights = borrowHeadlights(scene)
    headlights.root.position.set(10, 0, 20)
    headlights.root.rotation.y = Math.PI / 2
    headlights.root.updateMatrixWorld(true)
    for (let i = 0; i < 60; i++) headlights.update(true, 1 / 60)
    await draw(renderer)
    expect(lightsOf(scene)).toEqual(lights)
    expect(seen).toEqual(hung)
    expect(spots.map((spot) => spot.intensity > 27)).toEqual([false, true, true])
    const beam = spots[2]!
    expect([beam.distance, beam.angle, beam.penumbra, beam.decay]).toEqual([48, 0.52, 0.55, 1.6])
    expect(beam.color.getHexString()).toBe('f4f8ff')
    const from = headlights.lamps[0]!.getWorldPosition(new Vector3())
    expect(beam.position.distanceTo(from)).toBeLessThan(1e-6)
    // The car is at x 10 and faces -x: the beam reaches 24 m ahead of it.
    expect(beam.target.matrixWorld.elements[12]).toBeCloseTo(-14, 5)

    // A spot that a room claims is the room's: as it hung, and lit by it alone.
    claims[2] = true
    await draw(renderer)
    expect(spots[2]!.intensity).toBe(5)
    expect(spots[2]!.position.toArray()).toEqual([2, 2.5, 0])
    expect(spots.map((spot) => spot.intensity > 27)).toEqual([true, true, false])
    claims[2] = false

    headlights.release()
    await draw(renderer)
    expect(spots.map(aimOf)).toEqual(hung)
    expect(lightsOf(scene)).toEqual(lights)
    unhang()
    await renderer.unmount()
  }
})

test('without room spots, a drive in a scene that came with a car never changes its set of lights', async () => {
  load(car)
  const renderer = await create(<CarHeadlights />)
  const scene = renderer.scene.instance as unknown as Object3D
  const lights = lightsOf(scene)
  expect(lights).toHaveLength(2)
  for (let drive = 0; drive < 2; drive++) {
    const headlights = borrowHeadlights(scene)
    for (const lamp of headlights.lamps)
      expect((lamp as SpotLight & { _lightNode: unknown })._lightNode).toBe(GatedSpotLightNode)
    for (let i = 0; i < 60; i++) headlights.update(true, 1 / 60)
    expect(headlights.lamps[0]!.intensity).toBeCloseTo(28, 2)
    expect(lightsOf(scene)).toEqual(lights)
    headlights.release()
    expect(headlights.lamps.map((lamp) => lamp.intensity)).toEqual([0, 0])
    expect(lightsOf(scene)).toEqual(lights)
  }
  await renderer.unmount()
})

test('without room spots, a scene without a car pays for no lights, whatever is placed in it later', async () => {
  load(bench)
  const renderer = await create(<CarHeadlights />)
  const scene = renderer.scene.instance as unknown as Object3D
  expect(lightsOf(scene)).toHaveLength(0)
  await act(async () =>
    useScene.setState((state) => ({ nodes: { ...state.nodes, [car.id]: car } }) as never),
  )
  expect(lightsOf(scene)).toHaveLength(0)
  // Its first drive brings its own, and takes them away.
  const headlights = borrowHeadlights(scene)
  expect(lightsOf(scene)).toHaveLength(2)
  headlights.release()
  expect(lightsOf(scene)).toHaveLength(0)
  await renderer.unmount()
})
