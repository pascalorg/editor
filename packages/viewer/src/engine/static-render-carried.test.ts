import { afterEach, describe, expect, test } from 'bun:test'
import { Group, type Mesh, MeshStandardMaterial, type Object3D } from 'three'
import { carryNode, putDownNode } from '../lib/carried-node'
import { box, closeWorlds, world } from './__tests__/transversal-world'

afterEach(() => {
  putDownNode()
  closeWorlds()
})

/** Longer than the steady replay needs to settle. */
const FRAMES = 12

/** Where a car can be parked. */
const PARKED = {
  'on a storey': (car: Group) => world([], [new Group().add(box(new MeshStandardMaterial()), car)]),
  'outside the storeys': (car: Group) =>
    world([car], [new Group().add(box(new MeshStandardMaterial()))]),
}

for (const [where, park] of Object.entries(PARKED)) {
  describe(`a car that is driven, ${where}`, () => {
    const paint = new MeshStandardMaterial()
    /** The x at which each thing of the car's paint is drawn. */
    const drawnAt = (drawn: Object3D[]) =>
      drawn
        .filter((object) => (object as Mesh).material === paint)
        .map((object) => {
          const { geometry, matrixWorld } = object as Mesh
          geometry.computeBoundingBox()
          const { min, max } = geometry.boundingBox!.clone().applyMatrix4(matrixWorld)
          return (min.x + max.x) / 2
        })

    test('is drawn once its model comes, also when the bake was made before it', () => {
      const car = new Group()
      const t = park(car)
      for (let i = 0; i < FRAMES; i++) t.frame()
      car.add(box(paint))
      carryNode('item_car', car)
      for (let i = 0; i < FRAMES; i++) t.frame()
      car.position.x = 7
      expect(drawnAt(t.frame())).toEqual([7])
    })

    test('leaves nothing where it stood, and is baked again only once', () => {
      const car = new Group().add(box(paint, 3))
      const t = park(car)
      for (let i = 0; i < FRAMES; i++) t.frame()
      expect(drawnAt(t.frame())).toEqual([3])
      carryNode('item_car', car)
      for (let i = 0; i < FRAMES; i++) t.frame()
      const { bakes, levelRebakes } = t.baked.getStats()
      expect(bakes + levelRebakes).toBe(2)
      for (let i = 1; i <= FRAMES; i++) {
        car.position.x = i
        expect(drawnAt(t.frame())).toEqual([3 + i])
      }
      expect(t.baked.getStats()).toMatchObject({ bakes, levelRebakes })
    })
  })
}
