import { expect, test } from 'bun:test'
import { ItemNode } from '@pascal-app/core'
import { itemRenderDefinition } from './definition.render'
import { itemVehicle } from './vehicle'

type Size = [number, number, number]
const item = (name: string, dimensions: Size = [2, 1.18, 4.42], more: object = {}) =>
  ItemNode.parse({
    id: 'item_a',
    position: [1, 0, 2],
    rotation: [0, 0.5, 0],
    asset: { id: 'a', name, category: 'vehicles', thumbnail: '', src: '/a.glb', dimensions },
    ...more,
  })

test('an item that is called and sized like a car can be driven', () => {
  const car = item('Tesla Roadster', undefined, { name: 'Roadster — Court' })
  expect(itemVehicle(car)).toEqual({
    name: 'Roadster',
    position: [1, 0, 2],
    rotation: [0, 0.5, 0],
    filed: true,
  })
  const elsewhere = { ...car, asset: { ...car.asset, category: 'outdoor' } } as never
  expect(itemVehicle(elsewhere)?.filed).toBe(false)
  // Lengthwise along X, and scaled up to its size.
  expect(itemVehicle(item('Camaro', [4.4, 1.2, 1.9]))).not.toBeNull()
  expect(itemVehicle(item('Camaro', [1, 0.6, 2.2], { scale: [2, 2, 2] }))).not.toBeNull()
})

test('a toy, a lorry, and what only serves a car cannot', () => {
  expect(itemVehicle(item('Toy car', [0.1, 0.05, 0.2]))).toBeNull()
  expect(itemVehicle(item('Car transporter', [2.5, 3.5, 12]))).toBeNull()
  for (const name of ['Car lift', 'Tesla charger', 'Golf cart', 'Sofa'])
    expect(itemVehicle(item(name))).toBeNull()
})

test('an item that is incomplete is no car, and costs the scene nothing', () => {
  expect(itemVehicle({ id: 'item_broken', type: 'item' } as never)).toBeNull()
})

test('the kind tells the viewer of it', () => {
  expect(itemRenderDefinition.extensions?.['pascal:viewer']).toMatchObject({ vehicle: itemVehicle })
})
