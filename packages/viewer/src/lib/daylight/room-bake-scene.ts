import type { Light, Object3D, Scene } from 'three'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import { sceneContents } from '../../engine/visibility-plan'
import { getLayoutRevision, isLayoutObserved } from '../layer-pass'

const sceneLights = new WeakMap<Scene, { revision: number; lights: Light[] }>()

function lightsIn(scene: Scene) {
  const known = sceneLights.get(scene)
  const observed = isLayoutObserved(scene)
  if (observed && known?.revision === getLayoutRevision()) return known.lights
  const lights: Light[] = []
  traverseCompiled(
    scene,
    (object) => {
      if ((object as Light).isLight) lights.push(object as Light)
    },
    () => {},
  )
  if (observed) sceneLights.set(scene, { revision: getLayoutRevision(), lights })
  return lights
}

/**
 * The view of the scene that `LightProbeGrid.bake` works on, once per slice. The addon expects one
 * bake per room and prepares it by walking the whole scene three times: a forced matrix update,
 * then two searches for lights, which also build a proxy per compiled part. The matrices are
 * already synchronized around each draw, and only lights matter to the searches.
 */
function bakeView(scene: Scene): Scene {
  const lights = lightsIn(scene)
  // A SunLight needs its casters fitted, so the addon must see the meshes too.
  const whole = lights.some((light) => 'isSunLight' in light && light.isSunLight)
  const traverse = (visit: (object: Object3D) => void) => {
    if (whole) traverseCompiled(scene, visit, () => {})
    else for (const light of lights) visit(light)
  }
  return new Proxy(scene, {
    get(target, key) {
      if (key === 'matrixWorldAutoUpdate') return false
      if (key === 'traverse') return traverse
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
    set(target, key, value) {
      return key === 'matrixWorldAutoUpdate' || Reflect.set(target, key, value, target)
    },
  })
}

/**
 * Runs one bake. The addon adds its bounce light to the scene root and removes it again on every
 * call. Left as they are, those two changes tell every reader of the scene's contents that it was
 * rebuilt: the next capture would index the whole scene again. Take them back when they cancel out.
 */
export function withBakeScene(scene: Scene, bake: (view: Scene) => void) {
  const contents = isLayoutObserved(scene) ? sceneContents(scene) : undefined
  if (!contents) return bake(bakeView(scene))
  const { revision } = contents
  const changed = contents.changed.get(scene)
  const members = contents.children.get(scene)
  const children = [...scene.children]
  let events = 0
  const count = () => {
    events++
  }
  scene.addEventListener('childadded', count)
  scene.addEventListener('childremoved', count)
  try {
    bake(bakeView(scene))
  } finally {
    scene.removeEventListener('childadded', count)
    scene.removeEventListener('childremoved', count)
    // Any other change, or one that stays, keeps its revision.
    if (
      events &&
      contents.revision === revision + events &&
      children.length === scene.children.length &&
      children.every((child, i) => child === scene.children[i])
    ) {
      contents.revision = revision
      if (changed === undefined) contents.changed.delete(scene)
      else contents.changed.set(scene, changed)
      if (members === undefined) contents.children.delete(scene)
      else contents.children.set(scene, members)
    }
  }
}
