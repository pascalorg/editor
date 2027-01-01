import { expect, test } from 'bun:test'
import { SpawnNode } from '@pascal-app/core'
import { parseArrivalWaypoints, spawnCarArrival } from './car-arrival'
import { spawnRenderDefinition } from './definition.render'

const spawn = SpawnNode.parse({ id: 'spawn_a', position: [10, 0, 5], rotation: 0.3 })

test("the car's start is told from the visitor's by its kind or by its name", () => {
  const waypoints = [
    [10, 0],
    [8, 0.5, -20],
  ]
  const arrival = { ...spawn, metadata: { kind: 'car-arrival', waypoints } }
  expect(spawnCarArrival(arrival as never)).toEqual({
    position: [10, 0, 5],
    rotation: 0.3,
    waypoints: [
      [10, 0],
      [8, -20],
    ],
  })
  const named = (name?: string) => spawnCarArrival({ ...spawn, name } as never)
  for (const name of [
    'Car Arrival Spawn — Causeway',
    'drive-spawn',
    'Arrivée voiture',
    'Driving arrival',
  ])
    expect(named(name)).not.toBeNull()
  for (const name of ['Spawn Point', 'Arrival court', undefined]) expect(named(name)).toBeNull()
})

test('its waypoints are read in either form and under either name, without what is no point', () => {
  const waypoints = [[1, 2], [3, 9, 4], [5], ['6', 7], [8, Number.NaN], null, [1, 2, 3, 4]]
  const points: [number, number][] = [
    [1, 2],
    [3, 4],
  ]
  expect(parseArrivalWaypoints({ waypoints })).toEqual(points)
  expect(parseArrivalWaypoints({ arrivalWaypoints: waypoints })).toEqual(points)
  for (const metadata of [undefined, null, {}, { waypoints: 'x' }, { waypoints: {} }])
    expect(parseArrivalWaypoints(metadata)).toEqual([])
})

test('the kind tells the viewer of it', () => {
  expect(spawnRenderDefinition.extensions?.['pascal:viewer']).toMatchObject({
    carArrival: spawnCarArrival,
  })
})
