import { expect } from 'bun:test'
import {
  BoxGeometry,
  DirectionalLight,
  Group,
  type Material,
  Mesh,
  type Object3D,
  Plane,
  Scene,
  Vector3,
} from 'three'
import { ClippingGroup } from 'three/webgpu'
import { SCENE_LAYER } from '../../lib/layers'
import { StaticRenderScene } from '../static-render-scene'
import type { StaticSceneGuard } from '../types'

export const STOREY_M = 4
export const BOX_TRIANGLES = 12
export const MB = 1024 * 1024

export const open: { dispose(): void }[] = []
export function closeWorlds(): void {
  for (const owner of open.splice(0)) owner.dispose()
}

export function box(material: Material, x = 0): Mesh {
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), material)
  mesh.position.x = x
  mesh.castShadow = true
  return mesh
}

/** An item that crosses storeys, under the clipping group a level switch cuts it with. */
export function transversal(...parts: Object3D[]) {
  const root = new Group()
  const clip = new ClippingGroup()
  clip.enabled = false
  clip.clippingPlanes = [
    new Plane(new Vector3(0, -1, 0), 1e6),
    new Plane(new Vector3(0, 1, 0), 1e6),
  ]
  root.userData.transversalClipGroup = clip
  root.add(clip.add(...parts))
  return { root, clip }
}

export function world(roots: Object3D[], levels: Group[] = [new Group()], shadowsEnabled = true) {
  const scene = new Scene()
  const sun = new DirectionalLight(0xffffff, 2)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  const building = new Group()
  building.add(...levels, ...roots)
  scene.add(sun, building)
  for (const [i, level] of levels.entries()) {
    level.userData.kind = 'level'
    level.userData.pascalId = `L${i}`
    level.position.y = i * STOREY_M
  }
  const guard: StaticSceneGuard = {
    nodesRef: {},
    geometryRevision: 1,
    hasDirtyNodes: false,
    interactiveBypass: false,
    sectionActive: false,
    walkthroughMode: true,
    shadowOnlyLevels: new Set<Object3D>(),
  }
  const baked = StaticRenderScene.create(true)!
  open.push(baked)
  /** Lists every mesh and line one frame draws, through whatever group it was submitted in. */
  const frame = (moving = true): Object3D[] => {
    const ready = baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving,
      walkActive: true,
      shadowsEnabled,
      guard,
    })
    expect(ready).toBe(true)
    return baked.render(
      scene,
      () => {
        const drawn: Object3D[] = []
        const visit = (object: Object3D) => {
          if (!object.visible) return
          const drawable = 'isMesh' in object || 'isLine' in object
          if (drawable && object.layers.isEnabled(SCENE_LAYER)) drawn.push(object)
          object.children.forEach(visit)
        }
        scene.children.forEach(visit)
        return drawn
      },
      shadowsEnabled,
    )
  }
  return { scene, building, levels, guard, baked, frame }
}

export const isMerged = (object: Object3D) => object.userData.crossStorey === true
export const mergedOf = (drawn: Object3D[]) => drawn.filter(isMerged) as Mesh[]
export const nativeOf = (drawn: Object3D[]) => drawn.filter((object) => !isMerged(object))
export const boxesIn = (drawn: Object3D[]) =>
  mergedOf(drawn).reduce(
    (sum, { geometry }) => sum + geometry.groups.reduce((n, { count }) => n + count, 0),
    0,
  ) /
  (BOX_TRIANGLES * 3)
export const versionsOf = ({ geometry: { index, attributes } }: Mesh) => [
  index!.version,
  ...Object.values(attributes).map((attribute) => (attribute as { version: number }).version),
]
