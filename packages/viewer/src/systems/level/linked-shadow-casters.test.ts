import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import {
  BoxGeometry,
  type BufferGeometry,
  DirectionalLight,
  Group,
  type InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Plane,
  Scene,
  Vector3,
} from 'three'
import { ClippingGroup } from 'three/webgpu'
import { StaticRenderScene } from '../../engine/static-render-scene'
import type { StaticSceneGuard } from '../../engine/types'
import { syncCompiledFrames } from '../../lib/compiled-frame-sync'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import { renderWithSceneMatrices } from '../../lib/scene-matrices'
import { temporarilyHideFromScene, temporarilyShowShadowOnly } from '../../lib/scene-visibility'
import { applyShadowOnly, clearShadowOnly } from '../../lib/shadow-only'
import { snapLevelsToTruePositions } from './level-utils'
import { createLinkedLevelSyncState, syncLinkedLevels } from './linked-level-system'
import { shadowOnlyLevels } from './shadow-only-levels'

const STOREYS = 20
const HEIGHT = 4
/** Enough triangles for each part to keep a pool of its own. */
const SEGMENTS = 24

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

type Draw = { mesh: Mesh; matrices: Matrix4[] }

/** Every draw the sun's shadow pass would issue below `roots`, by three's own caster rules. */
function shadowDraws(roots: readonly Object3D[]): Draw[] {
  const draws: Draw[] = []
  const visit = (object: Object3D) => {
    if (!object.visible) return
    const mesh = object as InstancedMesh
    const seen = object.layers.isEnabled(SCENE_LAYER) || object.layers.isEnabled(SHADOW_ONLY_LAYER)
    if (mesh.isMesh && mesh.castShadow && seen) {
      const matrices = mesh.isInstancedMesh
        ? Array.from({ length: mesh.count }, (_, slot) => {
            const matrix = new Matrix4()
            mesh.getMatrixAt(slot, matrix)
            return matrix.premultiply(mesh.matrixWorld)
          })
        : [mesh.matrixWorld.clone()]
      if (matrices.length) draws.push({ mesh, matrices })
    }
    object.children.forEach(visit)
  }
  roots.forEach(visit)
  return draws
}

/** Where a caster puts its corners, which tells a mirrored copy from a turned one. */
function placed(geometry: BufferGeometry, matrix: Matrix4): string {
  const point = new Vector3()
  const position = geometry.getAttribute('position')
  return [0, 1, SEGMENTS, position.count - 1]
    .flatMap((i) => point.fromBufferAttribute(position, i).applyMatrix4(matrix).toArray())
    .map((value) => (Math.round(value * 1000) / 1000 + 0).toFixed(3))
    .join()
}

function part(size: [number, number, number], at: [number, number, number], color: number) {
  const mesh = new Mesh(
    new BoxGeometry(...size, SEGMENTS, SEGMENTS, SEGMENTS),
    new MeshStandardMaterial({ color }),
  )
  mesh.position.set(...at)
  mesh.castShadow = true
  return mesh
}

/** One drawn storey under `STOREYS` linked ones: every second is mirrored, and all are turned. */
function tower() {
  const ids = Array.from({ length: STOREYS }, (_, i) => `level_copy${i}`)
  const building = BuildingNode.parse({ id: 'building_casters', children: ['level_first', ...ids] })
  const first = LevelNode.parse({
    id: 'level_first',
    parentId: building.id,
    level: 0,
    height: HEIGHT,
    children: [],
  })
  const copies = ids.map((id, i) =>
    LevelNode.parse({
      id,
      parentId: building.id,
      level: i + 1,
      height: HEIGHT,
      children: [],
      instanceOf: {
        prototypeLevelId: first.id,
        rotationDeg: (i % 4) * 90,
        ...(i % 2 ? { mirrorAxis: 'x' } : {}),
      },
    }),
  )
  useScene.setState({
    nodes: Object.fromEntries([building, first, ...copies].map((n) => [n.id, n])) as Record<
      AnyNodeId,
      AnyNode
    >,
  })
  const parts = [
    part([10, 3, 0.2], [5, 1.5, 1], 0xcccccc),
    part([10, 0.3, 8], [5, 0, 4], 0x888888),
    part([0.4, 3, 0.6], [9, 1.5, 7], 0x444444),
  ]
  const prototype = new Group().add(...parts)
  const levels = ids.map(() => new Group())
  const root = new Group().add(prototype, ...levels)
  root.userData.kind = 'building'
  for (const [i, level] of [prototype, ...levels].entries()) {
    level.position.y = i * HEIGHT
    level.userData.kind = 'level'
    level.userData.pascalId = [first.id, ...ids][i]
    sceneRegistry.nodes.set([first.id, ...ids][i]!, level)
    sceneRegistry.byType.level!.add([first.id, ...ids][i]!)
  }
  const scene = new Scene().add(root)
  scene.updateMatrixWorld(true)

  const state = createLinkedLevelSyncState(true)
  const sync = () => {
    syncLinkedLevels(state)
    scene.updateMatrixWorld(true)
  }
  const cut = (hidden: readonly Group[]) => {
    for (const level of levels) {
      if (hidden.includes(level)) {
        applyShadowOnly(level)
        shadowOnlyLevels.add(level)
      } else {
        clearShadowOnly(level)
        shadowOnlyLevels.delete(level)
      }
    }
    sync()
  }
  const casters = () =>
    (root.children.find((child) => child.userData.linkedShadowCasters)?.children ??
      []) as InstancedMesh[]
  const expected = (hidden: readonly Group[]) =>
    hidden.flatMap((level) => {
      const i = levels.indexOf(level)
      const copy = new Matrix4()
        .makeTranslation(0, (i + 1) * HEIGHT, 0)
        .multiply(new Matrix4().makeRotationY(((i % 4) * Math.PI) / 2))
        .multiply(new Matrix4().makeScale(i % 2 ? -1 : 1, 1, 1))
      return parts.map((source) => placed(source.geometry, copy.clone().multiply(source.matrix)))
    })
  const end = () => {
    sceneRegistry.clear()
    syncLinkedLevels(state)
  }
  cleanups.push(() => {
    for (const level of levels) shadowOnlyLevels.delete(level)
    end()
    useScene.setState({ nodes: {} as Record<AnyNodeId, AnyNode> })
    for (const { geometry, material } of parts) {
      geometry.dispose()
      material.dispose()
    }
  })
  return { scene, root, parts, prototype, levels, state, sync, cut, casters, expected, end }
}

const placements = (draws: readonly Draw[]) =>
  draws.flatMap(({ mesh, matrices }) => matrices.map((m) => placed(mesh.geometry, m))).sort()

const isCaster = (object: Object3D) => object.parent?.userData.linkedShadowCasters === true

describe('shared casters of linked storeys', () => {
  test('20 cut-away storeys cast through one draw per part and handedness, exactly where they stand', () => {
    const { root, parts, levels, cut, casters, expected } = tower()
    cut(levels)
    expect(casters()).toHaveLength(parts.length * 2)
    for (const source of parts) {
      const shared = casters().filter((mesh) => mesh.material === source.material)
      expect(shared.map((mesh) => mesh.count)).toEqual([STOREYS / 2, STOREYS / 2])
      expect(shared.map((mesh) => mesh.matrixWorld.determinant() < 0).sort()).toEqual([false, true])
      for (const mesh of shared) expect(mesh.geometry).toBe(source.geometry)
    }
    for (const mesh of casters()) {
      expect(mesh.layers.mask).toBe(1 << SHADOW_ONLY_LAYER)
      expect([mesh.castShadow, mesh.receiveShadow, mesh.frustumCulled]).toEqual([
        true,
        false,
        false,
      ])
    }
    // The storeys hold no meshes, and nothing else casts for them.
    const draws = shadowDraws(root.children.slice(1))
    expect(draws.every(({ mesh }) => isCaster(mesh))).toBe(true)
    expect(placements(draws)).toEqual(expected(levels).sort())
  })

  test('hiding only the storeys above casts for those alone, and the others cast once as drawn', () => {
    const { root, levels, cut, expected } = tower()
    const above = levels.slice(12)
    cut(above)
    const draws = shadowDraws(root.children.slice(1))
    expect(placements(draws.filter(({ mesh }) => isCaster(mesh)))).toEqual(expected(above).sort())
    expect(placements(draws)).toEqual(expected(levels).sort())
  })

  test('a storey that is not visible stops casting', () => {
    const { root, levels, cut, sync, expected } = tower()
    cut(levels)
    levels[3]!.visible = false
    sync()
    const rest = levels.filter((_, i) => i !== 3)
    expect(placements(shadowDraws(root.children.slice(1)))).toEqual(expected(rest).sort())
  })

  test('switching levels keeps the same casters, buffers and shapes', () => {
    const { scene, levels, cut, sync, casters } = tower()
    cut(levels)
    const count = () => {
      let meshes = 0
      const visit = (object: Object3D) => {
        meshes += Number((object as Mesh).isMesh === true)
        object.children.forEach(visit)
      }
      visit(scene)
      return meshes
    }
    const meshes = casters().slice()
    const buffers = meshes.map((mesh) => mesh.instanceMatrix)
    const geometries = meshes.map((mesh) => mesh.geometry)
    const total = count()
    let disposals = 0
    for (const target of [...meshes, ...geometries])
      (target as Mesh).addEventListener('dispose' as never, () => disposals++)
    for (let i = 0; i < 6; i++) {
      cut([])
      expect(casters().every((mesh) => !mesh.visible)).toBe(true)
      expect(count()).toBe(total)
      cut(levels.slice(i))
      cut(levels)
      expect(count()).toBe(total)
      expect(casters()).toEqual(meshes)
      expect(casters().every((mesh, k) => mesh.instanceMatrix === buffers[k])).toBe(true)
      expect(casters().every((mesh, k) => mesh.geometry === geometries[k])).toBe(true)
    }
    expect(disposals).toBe(0)
    // A sync that changes nothing uploads nothing.
    const versions = buffers.map(({ version }) => version)
    sync()
    expect(buffers.map(({ version }) => version)).toEqual(versions)
    // Showing a mirrored storey leaves the instances of the others alone.
    cut(levels.filter((_, i) => i !== 1))
    for (const [k, mesh] of meshes.entries()) {
      const mirrored = mesh.matrixWorld.determinant() < 0
      expect(buffers[k]!.version > versions[k]!).toBe(mirrored)
    }
  })

  test('captures that lift a storey draw it in full each time, without a second shadow', () => {
    const { root, scene, parts, levels, cut, expected } = tower()
    cut(levels)
    const level = levels[5]!
    let first: Object3D[] | undefined
    // The app composes matrices with its own walk, which passes over branches that draw nothing.
    for (let capture = 0; capture < 3; capture++) {
      const restore = temporarilyShowShadowOnly(level)
      const drawn: Mesh[] = []
      renderWithSceneMatrices(scene, () => {
        level.traverseVisible((object) => {
          if (object instanceof Mesh && object.layers.isEnabled(SCENE_LAYER)) drawn.push(object)
        })
      })
      expect(placements(shadowDraws(root.children.slice(1)))).toEqual(expected(levels).sort())
      expect(drawn).toHaveLength(parts.length)
      expect(drawn.map((mesh) => placed(mesh.geometry, mesh.matrixWorld)).sort()).toEqual(
        expected([level]).sort(),
      )
      first ??= drawn
      expect(drawn).toEqual(first)
      restore()
      for (const mesh of drawn) expect(mesh.layers.mask).toBe(1 << SHADOW_ONLY_LAYER)
      expect(shadowDraws([level])).toEqual([])
    }
    cut([])
    expect(first!.every((mesh) => !mesh.parent)).toBe(true)
  })

  test('a snapshot or an export of the whole building gets the cut-away storeys too', () => {
    const { root, scene, parts, levels, cut, casters, expected } = tower()
    cut(levels)
    for (let capture = 0; capture < 2; capture++) {
      const restore = snapLevelsToTruePositions()
      const drawn: string[] = []
      renderWithSceneMatrices(scene, () => {
        for (const level of levels)
          level.traverseVisible((object) => {
            if (object instanceof Mesh && object.layers.isEnabled(SCENE_LAYER))
              drawn.push(placed(object.geometry, object.matrixWorld))
          })
      })
      expect(drawn.sort()).toEqual(expected(levels).sort())
      const copy = levels[4]!.clone()
      let copied = 0
      copy.traverse((object) => {
        copied += Number(object instanceof Mesh)
      })
      expect(copied).toBe(parts.length)
      // The export copies each object alone, then walks its own copy.
      const source = levels[4]!.getObjectByName('linked-shadow-source')!
      const alone: Object3D[] = []
      source.clone(false).traverse((object) => alone.push(object))
      expect(alone).toHaveLength(1)
      expect(placements(shadowDraws(root.children.slice(1)))).toEqual(expected(levels).sort())
      restore()
      expect(shadowDraws(levels)).toEqual([])
      expect(casters().every((mesh) => mesh.count === STOREYS / 2)).toBe(true)
    }
  })

  test('showing the storeys again builds nothing', () => {
    const { levels, cut } = tower()
    cut(levels)
    let added = 0
    const sources = levels.map((level) => level.getObjectByName('linked-shadow-source')!)
    for (const source of sources) source.addEventListener('childadded', () => added++)
    // Another system may sync the compiled frames before the linked storeys do.
    for (const level of levels) {
      clearShadowOnly(level)
      shadowOnlyLevels.delete(level)
    }
    syncCompiledFrames()
    cut([])
    expect(sources).toHaveLength(STOREYS)
    expect(added).toBe(0)
  })

  test('a capture that hides a storey takes its shadow too, and gives it back', () => {
    const { root, levels, cut, expected } = tower()
    cut(levels)
    const restore = temporarilyHideFromScene(levels[5]!, 'capture-hidden')
    const rest = levels.filter((_, i) => i !== 5)
    expect(placements(shadowDraws(root.children.slice(1)))).toEqual(expected(rest).sort())
    restore()
    expect(placements(shadowDraws(root.children.slice(1)))).toEqual(expected(levels).sort())
  })

  test('an edited template replaces only the casters of the edited part', () => {
    const { root, parts, levels, cut, sync, casters, expected } = tower()
    cut(levels)
    const edited = parts[2]!
    const stale = casters().filter((mesh) => mesh.material === edited.material)
    const kept = casters().filter((mesh) => mesh.material !== edited.material)
    const disposed = new Set<Object3D>()
    for (const mesh of casters()) mesh.addEventListener('dispose', () => disposed.add(mesh))
    const old = edited.geometry
    edited.geometry = new BoxGeometry(0.8, 2, 0.3, SEGMENTS, SEGMENTS, SEGMENTS)
    sync()
    old.dispose()
    expect(stale.every((mesh) => disposed.has(mesh) && !mesh.parent)).toBe(true)
    expect(kept.every((mesh) => !disposed.has(mesh) && casters().includes(mesh))).toBe(true)
    expect(casters()).toHaveLength(parts.length * 2)
    expect(placements(shadowDraws(root.children.slice(1)))).toEqual(expected(levels).sort())
  })

  test('unmounting disposes the casters and leaves the shapes to their owner', () => {
    const { root, parts, levels, cut, casters, end } = tower()
    cut(levels)
    const meshes = casters().slice()
    let casterDisposals = 0
    let shapeDisposals = 0
    for (const mesh of meshes) mesh.addEventListener('dispose', () => casterDisposals++)
    for (const { geometry } of parts) geometry.addEventListener('dispose', () => shapeDisposals++)
    end()
    expect(casterDisposals).toBe(meshes.length)
    expect(shapeDisposals).toBe(0)
    expect(root.children.some((child) => child.userData.linkedShadowCasters)).toBe(false)
  })
})

describe('the static render pass with linked casters', () => {
  function rendered() {
    const built = tower()
    const sun = new DirectionalLight(0xffffff, 2)
    sun.castShadow = true
    sun.shadow.autoUpdate = false
    built.scene.add(sun)
    const guard: StaticSceneGuard = {
      nodesRef: {},
      geometryRevision: 1,
      hasDirtyNodes: false,
      interactiveBypass: false,
      sectionActive: false,
      walkthroughMode: false,
      shadowOnlyLevels,
    }
    const baked = StaticRenderScene.create(true)!
    cleanups.push(() => baked.dispose())
    /** The draws of one frame; `shadows` is whether that frame renders the shadow map. */
    const frame = () => {
      const ready = baked.prepare(built.scene, {
        presented: true,
        hasDirtyHydration: false,
        bypass: false,
        moving: true,
        walkActive: false,
        shadowsEnabled: true,
        guard,
      })
      expect(ready).toBe(true)
      return baked.render(
        built.scene,
        (lights) => {
          const shadows = sun.shadow.needsUpdate
          for (const light of lights) if (light.shadow) light.shadow.needsUpdate = false
          const submitted: Object3D[] = []
          const cutBy = new Map<Object3D, { plane?: Plane; clipShadows: boolean }>()
          built.scene.traverseVisible((object) => submitted.push(object))
          for (const child of built.scene.children) {
            if (!(child instanceof ClippingGroup) || !child.enabled) continue
            const { clippingPlanes, clipShadows } = child
            child.traverse((object) => cutBy.set(object, { plane: clippingPlanes[0], clipShadows }))
          }
          return { shadows, submitted, cutBy, draws: shadowDraws(built.scene.children) }
        },
        true,
      )
    }
    return { ...built, frame, sun, guard }
  }

  test('submits the casters only in frames that render shadows, and never casts a storey twice', () => {
    const { parts, levels, cut, casters, expected, frame, sun } = rendered()
    frame()
    let shadowFrames = 0
    let plainFrames = 0
    for (const hidden of [levels, levels.slice(8), [], levels]) {
      cut(hidden)
      for (let i = 0; i < 4; i++) {
        sun.shadow.needsUpdate = i === 0
        const { shadows, submitted, draws } = frame()
        const shared = submitted.filter(isCaster)
        if (!shadows) {
          plainFrames++
          expect(shared).toEqual([])
          continue
        }
        shadowFrames++
        expect(shared).toHaveLength(hidden.length ? casters().length : 0)
        const linked = draws.filter(({ mesh }) => mesh.userData.linkedTemplate)
        expect(placements(linked)).toEqual(expected(levels).sort())
        expect(draws.length).toBeLessThan(50)
        expect(corners(draws)).toBe(cornersOf(parts, STOREYS + 1))
      }
    }
    expect(shadowFrames).toBeGreaterThanOrEqual(4)
    expect(plainFrames).toBeGreaterThanOrEqual(4)
  })

  test('a storey drawn live while it is edited still casts once', () => {
    const { parts, levels, cut, frame, sun, guard } = rendered()
    frame()
    cut(levels)
    for (const live of [[], ['level_copy4', 'level_copy5']]) {
      guard.liveLevelIds = new Set(live)
      sun.shadow.needsUpdate = true
      const { shadows, submitted, draws } = frame()
      expect(shadows).toBe(true)
      // Only a live storey is submitted as itself.
      expect(levels.filter((level) => submitted.includes(level))).toHaveLength(live.length)
      expect(corners(draws)).toBe(cornersOf(parts, STOREYS + 1))
    }
  })

  test.each([false, true])(
    'a section cuts the casters with the storeys drawn beside them (clipShadows %p)',
    (clipShadows) => {
      const { scene, root, levels, cut, expected, frame, sun, guard } = rendered()
      const section = Object.assign(new ClippingGroup(), { name: 'scene-renderer', clipShadows })
      section.clippingPlanes = [new Plane(new Vector3(-1, 0, 0), 4)]
      scene.add(section.add(root))
      guard.sectionActive = true
      frame()
      cut(levels.slice(8))
      sun.shadow.needsUpdate = true
      const { shadows, submitted, draws, cutBy } = frame()
      expect(shadows).toBe(true)
      const templates = submitted.filter(
        (object) => object.userData.linkedTemplate && 'isMesh' in object,
      )
      expect(templates.some(isCaster) && templates.some((object) => !isCaster(object))).toBe(true)
      const [plane] = section.clippingPlanes
      for (const object of templates) expect(cutBy.get(object)).toEqual({ plane, clipShadows })
      const linked = draws.filter(({ mesh }) => mesh.userData.linkedTemplate)
      expect(placements(linked)).toEqual(expected(levels).sort())
      const still = frame()
      expect(still.shadows).toBe(false)
      expect(still.submitted.filter(isCaster)).toEqual([])
    },
  )
})

/** Index entries drawn, however the bake merged them. */
function corners(draws: readonly Draw[]): number {
  return draws.reduce((sum, { mesh, matrices }) => {
    const { index, attributes } = mesh.geometry
    return sum + (index ?? attributes.position!).count * matrices.length
  }, 0)
}

function cornersOf(parts: readonly Mesh[], copies: number): number {
  return parts.reduce((sum, { geometry }) => sum + geometry.index!.count * copies, 0)
}
