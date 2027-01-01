import { DirectionalLight, Group, type Object3D, Plane, type Scene, Vector3 } from 'three'
import { ClippingGroup } from 'three/webgpu'
import { StaticRenderScene } from '../static-render-scene'
import type { StaticSceneGuard } from '../types'
import { open } from './transversal-world'

type PrepareOptions = Parameters<StaticRenderScene['prepare']>[1]

/** What the viewer hands over while nothing is edited, hovered or cut. */
export function guardOf(overrides: Partial<StaticSceneGuard> = {}): StaticSceneGuard {
  return {
    nodesRef: {},
    geometryRevision: 1,
    hasDirtyNodes: false,
    interactiveBypass: false,
    sectionActive: false,
    walkthroughMode: false,
    ...overrides,
  }
}

export function storey(id: string, y: number, ...parts: Object3D[]): Group {
  const level = new Group()
  level.userData = { kind: 'level', pascalId: id }
  level.position.y = y
  if (parts.length) level.add(...parts)
  return level
}

/** The group the viewer mounts its building in, with a cut that is still off. */
export function sectionOf(...parts: Object3D[]): ClippingGroup {
  const section = new ClippingGroup()
  section.name = 'scene-renderer'
  section.clippingPlanes = [new Plane(new Vector3(0, -1, 0), 5)]
  section.enabled = false
  section.add(...parts)
  return section
}

/** A light whose map is drawn only when the static scene asks for it. */
export function cachedSun(): DirectionalLight {
  const sun = new DirectionalLight(0xffffff, 2)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  return sun
}

/** The static scene over `scene`, armed by a moving view unless a test says otherwise. */
export function staticSceneOf(scene: Scene, guard = guardOf()) {
  const baked = StaticRenderScene.create(true)!
  open.push(baked)
  const prepare = (over: Partial<PrepareOptions> = {}) =>
    baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving: true,
      walkActive: false,
      shadowsEnabled: false,
      guard,
      ...over,
    })
  /** Draws one pass and reads it from inside. Shadow maps count as drawn, as after a render. */
  const during = <T>(read: (children: Object3D[]) => T, shadowsEnabled = false): T =>
    baked.render(
      scene,
      (lights) => {
        for (const light of lights) if (light.shadow) light.shadow.needsUpdate = false
        return read(scene.children)
      },
      shadowsEnabled,
    )
  const submitted = (shadowsEnabled = false) =>
    during((children) => children.slice(), shadowsEnabled)
  return { baked, guard, prepare, during, submitted, stats: () => baked.getStats() }
}
