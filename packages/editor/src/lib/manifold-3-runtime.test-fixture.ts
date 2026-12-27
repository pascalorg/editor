import createManifold from 'manifold-3d'

/** A runtime module as a host still serving manifold-3d 3.x has it: without `removeDegenerates`. */
export default async function createManifold3() {
  const module = await createManifold()
  const setup = module.setup
  module.setup = () => {
    setup()
    const solid = module.Manifold.cube()
    Reflect.deleteProperty(Object.getPrototypeOf(solid), 'removeDegenerates')
    solid.delete()
  }
  return module
}
