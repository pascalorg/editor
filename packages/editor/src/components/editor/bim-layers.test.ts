import { expect, test } from 'bun:test'
import { layerNames } from './bim-layers'

const layers = [
  'Terrain',
  'Walls',
  'Roof',
  'Ceilings',
  'Plumbing',
  'HVAC',
  'Lighting & devices',
].map((name) => ({ name, ids: [] }))
test('exploded floors keep their roof and fixtures while concealed services stay in dedicated views', () => {
  expect(layerNames(layers, 'Explode', true)).toEqual([
    'Terrain',
    'Walls',
    'Roof',
    'Lighting & devices',
  ])
  expect(layerNames(layers, 'Explode', false)).toEqual(layerNames(layers, 'Explode', true))
  expect(layerNames(layers, 'Services')).toContain('Plumbing')
  expect(layerNames(layers, 'Explode', true, true)).toContain('HVAC')
})

test('a cut reveals rooms without the ceiling or overhead slab', () => {
  expect(layerNames([...layers, { name: 'Overhead slab', ids: [] }], 'Cut')).toEqual([
    'Walls',
    'Lighting & devices',
  ])
})
