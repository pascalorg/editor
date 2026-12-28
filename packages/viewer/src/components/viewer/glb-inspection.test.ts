// @ts-expect-error Bun types are not part of the viewer declaration build.
import { expect, test } from 'bun:test'
import type { AnyNode } from '@pascal-app/core'
import { Group, Mesh, MeshStandardMaterial, Vector3 } from 'three'
import { heldReasons, hideFromScene } from '../../lib/scene-visibility'
import { applyShadowOnly } from '../../lib/shadow-only'
import {
  applyBakedSurfaceRoles,
  attachBakedLevelParts,
  createBakedLevelShadowSync,
} from './glb-inspection'

test('fitted shingles use outdoor light without darkening a shared indoor paint or hosted parts', () => {
  const source = new MeshStandardMaterial()
  const roof = new Mesh(undefined, source)
  const item = new Mesh(undefined, source)
  item.userData.pascalId = 'item_1'
  roof.add(item)
  const finish = new Mesh(undefined, source)
  const reset = applyBakedSurfaceRoles(
    new Map([
      ['rseg_1', roof],
      ['element_1', finish],
    ]),
    {
      rseg_1: { type: 'roof-segment', fittedSurface: {} },
      element_1: {
        type: 'element',
        shapeSource: {
          kind: 'mesh',
          plainGeometry: { materialSlots: [{ variant: 'inspection-tile' }] },
        },
      },
    } as unknown as Record<string, AnyNode>,
  )
  expect(roof.material.userData.noRooms).toBe(true)
  expect(item.material).toBe(source)
  expect(source.userData.noRooms).toBeUndefined()
  expect(source.polygonOffset).toBe(false)
  expect(finish.material.polygonOffsetUnits).toBe(-4)
  reset()
  expect(roof.material).toBe(source)
  expect(roof.userData.__bakedMaterial).toBeUndefined()
  expect(finish.material).toBe(source)
})

test('detached battens and vents move with the roof without double lifting, including a cached exploded mount', () => {
  const root = new Group(),
    building = new Group(),
    roof = new Group(),
    vent = new Mesh(),
    nested = new Mesh(),
    orphan = new Mesh()
  const wrapper = new Group()
  root.add(wrapper)
  wrapper.add(building, vent, orphan)
  roof.userData.pascalId = 'roof'
  building.position.set(3, 0, 9)
  building.rotation.y = 0.6
  building.add(roof)
  roof.position.y = 3.68
  roof.add(nested)
  vent.userData.pascalId = 'vent'
  orphan.userData.pascalId = 'missing'
  nested.userData.pascalId = 'trim'
  vent.position.set(1, 5.4, 3)
  const nodes = {
    vent: { id: 'vent', parentId: 'cover' },
    cover: { id: 'cover', parentId: 'roof' },
    roof: { id: 'roof', type: 'level' },
    trim: { id: 'trim', parentId: 'roof' },
  } as unknown as Record<string, AnyNode>
  const pos = () => vent.getWorldPosition(new Vector3())
  const parts = [{ id: 'roof', node: roof, baseY: 3.68 }]
  const original = pos()
  for (const initial of [0, 5]) {
    roof.position.y = 3.68 + initial
    const reset = attachBakedLevelParts(root, parts, nodes)
    expect(pos().distanceTo(original.clone().add(new Vector3(0, initial, 0)))).toBeLessThan(1e-6)
    expect(orphan.parent).toBe(wrapper)
    expect(nested.parent).toBe(roof)
    roof.position.y = 8.68
    root.updateMatrixWorld(true)
    expect(pos().y).toBeCloseTo(10.4)
    expect(vent.position.y).toBe(5.4)
    reset()
    expect(vent.parent).toBe(wrapper)
    expect(roof.children.length).toBe(1)
    expect(pos().distanceTo(original)).toBeLessThan(1e-6)
  }
})

test('inspection orbit clears baked levels once, keeping masks through solo and a rebuild', () => {
  const floor = new Group(),
    roof = new Mesh()
  floor.add(roof)
  let walks = 0
  const visit = floor.traverse.bind(floor)
  floor.traverse = (fn) => {
    walks++
    visit(fn)
  }
  const sync = createBakedLevelShadowSync()
  hideFromScene(roof, 'isolated')
  applyShadowOnly(floor)
  sync(floor, false, true)
  expect(heldReasons(roof)?.has('isolated')).toBe(true)
  expect(heldReasons(roof)?.has('shadow-only')).toBe(false)
  const first = walks
  for (let f = 0; f < 120; f++) sync(floor, false, true)
  expect(walks).toBe(first)
  sync(floor, true, false)
  const added = new Mesh()
  floor.add(added)
  sync(floor, true, false)
  expect(heldReasons(added)?.has('shadow-only')).toBe(true)
  sync(floor, false, true)
  expect(heldReasons(added)).toBeUndefined()
  expect(heldReasons(roof)?.has('isolated')).toBe(true)
  applyShadowOnly(roof)
  sync(floor, false, false)
  expect(heldReasons(roof)?.has('shadow-only')).toBe(false)
  sync(floor, false, true)
  applyShadowOnly(added)
  sync(floor, false, true, 1)
  expect(heldReasons(added)).toBeUndefined()
})

test('ridge caps use the same outdoor lighting as tile planes, without changing interior hardware', () => {
  const source = new MeshStandardMaterial()
  const inline = new Mesh(undefined, source),
    scripted = new Mesh(undefined, source),
    interior = new Mesh(undefined, source)
  const metadata = { bim: { group: 'Roof', category: 'roof-junction', sourceId: 'roof-caps' } }
  const restore = applyBakedSurfaceRoles(
    new Map([
      ['inline', inline],
      ['scripted', scripted],
      ['inside', interior],
    ]),
    {
      inline: { type: 'discrete-accessory', metadata },
      scripted: { type: 'item', metadata },
      inside: { type: 'discrete-accessory', metadata: { bim: { group: 'Furniture' } } },
    } as unknown as Record<string, AnyNode>,
  )
  expect(inline.material.userData.noRooms).toBe(true)
  expect(inline.material.customProgramCacheKey()).not.toBe(source.customProgramCacheKey())
  expect(scripted.material.userData.noRooms).toBe(true)
  expect(interior.material).toBe(source)
  expect(source.userData.noRooms).toBeUndefined()
  restore()
  expect(inline.material).toBe(source)
  expect(scripted.material).toBe(source)
})

test('inspection never replaces active clay or loses the texture backup across toggles', () => {
  const source = new MeshStandardMaterial()
  const clay = new MeshStandardMaterial()
  const roof = new Mesh(undefined, clay)
  roof.userData.__bakedMaterial = source
  const inspect = () =>
    applyBakedSurfaceRoles(new Map([['roof', roof]]), {
      roof: { type: 'roof-segment', fittedSurface: {} },
    } as unknown as Record<string, AnyNode>)
  const leave = inspect()
  expect(roof.material).toBe(clay)
  expect(roof.userData.__bakedMaterial.userData.noRooms).toBe(true)
  roof.material = roof.userData.__bakedMaterial
  leave()
  expect(roof.material).toBe(source)
  expect(roof.userData.__bakedMaterial).toBe(source)
  delete roof.userData.__bakedMaterial
  const exit = inspect()
  roof.material = clay
  exit()
  expect(roof.material).toBe(clay)
  expect(roof.userData.__bakedMaterial).toBe(source)
})
