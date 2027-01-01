import { sceneRegistry, useScene } from '@pascal-app/core'
import * as THREE from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import { heldReasons } from '../../../lib/scene-visibility'
import { isKindInstalled, viewerContributionOfKind } from '../../../lib/viewer-contribution'
import { readSource, type Solid, type Source, sourceOf } from './drive-solids'
import { isLeftBehind, nodeOfRootObject } from './registered-roots'

/** Whether a car drives through the nodes of a kind: lawns, and what is left of a plugin. */
export const isSoft = (kind = '') =>
  !isKindInstalled(kind) || viewerContributionOfKind(kind)?.drivenThrough === true

/** Metres around the car that its rays are tested in, and that it drives before they are listed anew. */
const [NEARBY, DRIFT] = [40, 10]
/** Milliseconds a list of the scene's meshes is good for while nothing of the scene is seen to change. */
const STALE = 4000

/** What a batch draws in its place is hidden, and as solid as before. */
const isShown = (object: THREE.Object3D) =>
  object.visible || heldReasons(object)?.has('batched') === true

/** What was made of an object: nothing, whatever it shows; nothing while it is hidden; or all of it. */
type Taken = 'never' | 'hidden' | 'shown'

/** The solids of a scene about a place, as they are at each look. */
export function createSolidsAround(
  scene: THREE.Scene,
  own: readonly THREE.Object3D[],
  carId: () => string | undefined,
) {
  const sources = new WeakMap<THREE.Mesh, Source>()
  const middle = new THREE.Vector3()
  /** The objects of the scene in the order they were walked through, their parents, and what was made of each. */
  let walked: THREE.Object3D[] = []
  let parents: (THREE.Object3D | null)[] = []
  let taken: Taken[] = []
  let all: Source[] = []
  let near: Solid[] = []
  let around = -1
  let [refreshed, revision] = [Number.NEGATIVE_INFINITY, -1]
  let plugins: unknown
  let car: THREE.Object3D | undefined
  let [depth, isCurrent] = [0, false]

  const carObject = () => sceneRegistry.nodes.get(carId() ?? '')

  function refresh() {
    refreshed = performance.now()
    revision = sceneRegistry.revision
    plugins = useScene.getState().installedPlugins
    car = carObject()
    around = -1
    ;[walked, parents, taken, all] = [[], [], [], []]
    const skip = new Set<THREE.Object3D | undefined>([...own, car])
    for (const kind of Object.keys(sceneRegistry.byType)) {
      if (!isSoft(kind)) continue
      for (const id of sceneRegistry.byType[kind]!) skip.add(sceneRegistry.nodes.get(id))
    }
    const walk = (object: THREE.Object3D, above?: string, aboveIsGone = false) => {
      const { compilerPage, compilerProxy } = object.userData
      const never =
        skip.has(object) || compilerPage || compilerProxy || object instanceof CompilerStandIn
      const shown = !never && isShown(object)
      walked.push(object)
      parents.push(object.parent)
      taken.push(never ? 'never' : shown ? 'shown' : 'hidden')
      if (!shown) return
      const id = nodeOfRootObject(object)
      const owner = id ?? above
      const gone = id === undefined ? aboveIsGone : isLeftBehind(object)
      const mesh = object as THREE.SkinnedMesh
      if (!gone && mesh.isMesh && !mesh.isSkinnedMesh) {
        const source = sources.get(mesh) ?? sourceOf(mesh)
        sources.set(mesh, source)
        source.owner = owner
        all.push(source)
      }
      for (const child of object.children) walk(child, owner, gone)
    }
    walk(scene)
  }

  /** Whether the same objects are in the scene, under the same parents and visibility, as when it was walked through. */
  function isSameScene() {
    let at = 0
    const isSame = (object: THREE.Object3D): boolean => {
      const before = taken[at]
      if (walked[at] !== object || parents[at] !== object.parent) return false
      at++
      if (before === 'never') return true
      if (isShown(object) !== (before === 'shown')) return false
      if (before === 'hidden') return true
      for (const child of object.children) if (!isSame(child)) return false
      return true
    }
    return isSame(scene) && at === walked.length
  }

  /** Brings the list up to date with the scene: what came, went, moved, was shown, hidden or edited. */
  function update() {
    if (depth && isCurrent) return
    isCurrent = depth > 0
    if (
      revision !== sceneRegistry.revision ||
      plugins !== useScene.getState().installedPlugins ||
      car !== carObject() ||
      performance.now() - refreshed > STALE ||
      !isSameScene()
    )
      refresh()
    for (const source of all) if (readSource(source)) around = -1
  }

  return {
    /**
     * Runs looks at a scene that stays as it is meanwhile: it is gone through once for all of them,
     * and not for each ray.
     */
    batch<T>(looks: () => T): T {
      if (!depth) isCurrent = false
      depth++
      try {
        return looks()
      } finally {
        depth--
      }
    },

    /** The solids between two corners and about them, however high or low they are. */
    nearby(a: THREE.Vector3, b: THREE.Vector3): readonly Solid[] {
      update()
      const reach = Math.hypot(
        Math.max(Math.abs(a.x - middle.x), Math.abs(b.x - middle.x)),
        Math.max(Math.abs(a.z - middle.z), Math.abs(b.z - middle.z)),
      )
      if (reach <= around) return near
      middle.set((a.x + b.x) / 2, 0, (a.z + b.z) / 2)
      around = Math.max(NEARBY, Math.hypot(b.x - a.x, b.z - a.z) / 2 + DRIFT)
      near = []
      for (const { solids } of all)
        for (const solid of solids) {
          const { min, max } = solid.box
          const across = Math.max(min.x - middle.x, middle.x - max.x, 0)
          const along = Math.max(min.z - middle.z, middle.z - max.z, 0)
          if (Math.hypot(across, along) <= around) near.push(solid)
        }
      return near
    },

    ownerOf: ({ mesh }: Solid) => sources.get(mesh)?.owner,
  }
}

export type SolidsAround = ReturnType<typeof createSolidsAround>
