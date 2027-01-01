import { spyOn } from 'bun:test'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BatchedMesh,
  BoxGeometry,
  type BufferGeometry,
  type Camera,
  DirectionalLight,
  ExtrudeGeometry,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  MeshStandardMaterial,
  type Object3D,
  OrthographicCamera,
  Path,
  Plane,
  Scene,
  Shape,
  Vector3,
} from 'three'
import { ClippingGroup } from 'three/webgpu'
import { LayerPassIndex } from '../../lib/layer-pass'
import { OVERLAY_LAYER, SCENE_LAYER, SHADOW_ONLY_LAYER, ZONE_LAYER } from '../../lib/layers'
import { materialCastsShadow } from '../../lib/material-shadow'
import { markSurfaceFinish } from '../../lib/surface-depth'
import { pageContents } from '../compiler/page-contents'
import { RenderCompiler } from '../compiler/render-compiler'
import type { CompilerPrimitive } from '../compiler/types'
import { StaticRenderScene } from '../static-render-scene'
import type { StaticSceneGuard } from '../types'
import { open } from './transversal-world'

const STOREY_M = 3
const FRAME_MS = 40
const revision = { epoch: 'test', sequence: 1 }

function wallWithOpening(length: number): BufferGeometry {
  const shape = new Shape()
  shape.moveTo(0, 0).lineTo(length, 0).lineTo(length, 2.7).lineTo(0, 2.7).closePath()
  const hole = new Path()
  hole.moveTo(1, 0.1).lineTo(1, 2.1).lineTo(2, 2.1).lineTo(2, 0.1).closePath()
  shape.holes.push(hole)
  return new ExtrudeGeometry(shape, { depth: 0.2, bevelEnabled: false })
}

function plainPart(
  geometry: BufferGeometry,
  partId: string,
  materialSlot: string,
  more: Partial<PlainMeshPart> = {},
): PlainMeshPart {
  geometry.computeBoundingBox()
  const { min, max } = geometry.boundingBox!
  return {
    partId,
    materialSlot,
    positions: geometry.attributes.position!.array as Float32Array,
    normals: geometry.attributes.normal!.array as Float32Array,
    uvs: geometry.attributes.uv!.array as Float32Array,
    indices: geometry.index ? (geometry.index.array as Uint16Array) : undefined,
    bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
    castShadow: true,
    ...more,
  }
}

const materials = () => ({
  face: new MeshStandardMaterial({ name: 'face' }),
  core: new MeshStandardMaterial({ name: 'core' }),
  leaf: new MeshStandardMaterial({ name: 'leaf' }),
  frame: new MeshStandardMaterial({ name: 'frame' }),
  pane: new MeshStandardMaterial({ name: 'pane', transparent: true, opacity: 0.3 }),
  film: new MeshStandardMaterial({ name: 'film', transparent: true, opacity: 0.1 }),
})

const skirting = new BoxGeometry(0.9, 0.1, 0.01).translate(0.5, 0.05, -0.02)
/** The parts of a door: what they are made of, their slot, and whether they hang on its leaf. */
const DOOR_PARTS = {
  frame: { geometry: new BoxGeometry(1.1, 0.05, 0.3).translate(0.5, 2.05, 0.1), slot: 'frame' },
  leaf: { geometry: new BoxGeometry(0.98, 1.9, 0.05).translate(0.5, 1, 0.1), slot: 'leaf' },
  handle: { geometry: new BoxGeometry(0.1, 0.05, 0.3).translate(0.1, 1, 0.1), slot: 'leaf' },
  pane: { geometry: new BoxGeometry(0.6, 0.8, 0.02).translate(0.5, 1.4, 0.1), slot: 'glass' },
} as const

/** How often a triangle is drawn, by a hash of its corners in order and of what it wears. */
type Triangles = Map<number, { times: number; what: string }>

const _corner = new Vector3()
const _hashes = [0, 0, 0]

const mix = (hash: number, value: number) => {
  const mixed = Math.imul(hash ^ value, 0x9e3779b1)
  return mixed ^ (mixed >>> 15)
}
const millimetres = (value: number) => Math.round(value * 1000)

function addTriangles(
  out: Triangles,
  geometry: BufferGeometry,
  matrix: Matrix4,
  { id, name }: Material,
  mirrored: boolean,
  start = 0,
  count = Number.POSITIVE_INFINITY,
) {
  const position = geometry.attributes.position!
  const { index } = geometry
  const end = Math.min(start + count, index?.count ?? position.count)
  for (let i = start; i < end; i += 3) {
    for (let corner = 0; corner < 3; corner++) {
      _corner.fromBufferAttribute(position, index ? index.getX(i + corner) : i + corner)
      _corner.applyMatrix4(matrix)
      const { x, y, z } = _corner
      _hashes[corner] = mix(mix(mix(id, millimetres(x)), millimetres(y)), millimetres(z))
    }
    const [a, b, c] = mirrored
      ? [_hashes[2]!, _hashes[1]!, _hashes[0]!]
      : (_hashes as [number, number, number])
    // A deleted vertex range is drawn as triangles without area.
    if (a === b || b === c || c === a) continue
    const first = Math.min(a, b, c)
    const [second, third] = first === a ? [b, c] : first === b ? [c, a] : [a, b]
    const low = mix(mix(first, second), third) >>> 0
    const key = (mix(mix(third, first), second) & 0xfffff) * 2 ** 32 + low
    const seen = out.get(key)
    if (seen) seen.times++
    else out.set(key, { times: 1, what: `${name} near ${_corner.toArray().map(millimetres)}` })
  }
}

const _matrix = new Matrix4()

function addDrawn(out: Triangles, mesh: Mesh) {
  const turned = mesh.matrixWorld.determinant() < 0
  if (mesh instanceof BatchedMesh) {
    for (let id = 0; id < mesh.instanceCount; id++) {
      if (!mesh.getVisibleAt(id)) continue
      const { start, count } = mesh.getGeometryRangeAt(mesh.getGeometryIdAt(id))!
      mesh.getMatrixAt(id, _matrix).premultiply(mesh.matrixWorld)
      addTriangles(out, mesh.geometry, _matrix, mesh.material as Material, turned, start, count)
    }
  } else if (mesh instanceof InstancedMesh) {
    for (let id = 0; id < mesh.count; id++) {
      mesh.getMatrixAt(id, _matrix)
      _matrix.premultiply(mesh.matrixWorld)
      addTriangles(out, mesh.geometry, _matrix, mesh.material as Material, turned)
    }
  } else if (Array.isArray(mesh.material)) {
    for (const { start, count, materialIndex } of mesh.geometry.groups) {
      const material = mesh.material[materialIndex!]!
      addTriangles(out, mesh.geometry, mesh.matrixWorld, material, turned, start, count)
    }
  } else addTriangles(out, mesh.geometry, mesh.matrixWorld, mesh.material, turned)
}

/**
 * Storeys of walls with a door each, drawn by a real compiler next to a static scene, on a clock
 * that only frames move. Every frame compares what is drawn with what the compiler says there is.
 */
export function compiledWorld(storeys = 4, doors = 3) {
  let now = 1000
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const look = materials()
  // Lies on the face, so both its page and its copies have to bias their depth.
  markSurfaceFinish(look.core, 1)
  const scene = new Scene()
  const sun = new DirectionalLight(0xffffff, 2)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  const clip = () => Object.assign(new ClippingGroup(), { enabled: false, clippingPlanes: [] })
  const section = Object.assign(clip(), { name: 'scene-renderer' })
  const model = Object.assign(clip(), { name: 'compiled-model' })
  const compiled = new Group()
  compiled.name = 'compiled-root'
  model.add(compiled)
  const ids = Array.from({ length: storeys }, (_, i) => `level_${i}`)
  const authored = new MeshStandardMaterial({ name: 'authored' })
  const levels = ids.map((id, i) => {
    const level = new Group()
    Object.assign(level.userData, { kind: 'level', pascalId: id })
    level.position.y = i * STOREY_M
    level.add(Object.assign(new Group(), { name: 'authored' }))
    section.add(level)
    return level
  })
  scene.add(sun, section, model)
  const compiler = new RenderCompiler(compiled)
  compiler.expectRevision(revision)

  const place = (storey: number, slot: number, mirrored: boolean) =>
    new Matrix4()
      .makeTranslation(slot * 5, storey * STOREY_M, slot)
      .multiply(new Matrix4().makeRotationY(slot * 0.3))
      .multiply(new Matrix4().makeScale(mirrored ? -1 : 1, 1, 1))

  const part = (
    nodeId: string,
    nodeType: string,
    storeyId: string,
    plain: PlainMeshPart,
    material: Material,
    matrix: Matrix4,
    hash: string,
    more: Partial<CompilerPrimitive> = {},
  ): CompilerPrimitive => ({
    key: `${nodeId}/${plain.partId}`,
    address: nodeId,
    nodeId,
    nodeType,
    storeyId,
    part: plain,
    geometryHash: hash,
    material,
    matrix: matrix.clone(),
    frame: matrix.clone(),
    ...more,
  })

  /** A wall of `length` metres as the bridge publishes one: its palette goes to batched pages. */
  const wall = (storey: number, slot: number, length = 4, mirrored = slot === 2) => {
    const id = `wall_${storey}_${slot}`
    const matrix = place(storey, slot, mirrored)
    const palette = { repeated: true, alternateMaterial: look.film }
    const level = ids[storey]!
    const face = plainPart(wallWithOpening(length), 'face', 'face')
    const base = plainPart(skirting, 'base', 'core')
    return [
      part(id, 'wall', level, face, look.face, matrix, `wall:${length}`, palette),
      part(id, 'wall', level, base, look.core, matrix, 'skirting', palette),
    ]
  }
  const door = (storey: number, slot: number) => {
    const id = `door_${storey}_${slot}`
    const matrix = place(storey, slot, slot === 2).multiply(new Matrix4().makeTranslation(1, 0, 0))
    const level = ids[storey]!
    return Object.entries(DOOR_PARTS).map(([name, { geometry, slot: materialSlot }]) => {
      const hinged = name !== 'frame'
      const plain = plainPart(geometry, name, materialSlot, hinged ? { parentId: 'leaf' } : {})
      const material = look[materialSlot === 'glass' ? 'pane' : materialSlot]
      return part(id, 'door', level, plain, material, matrix, name, { repeated: hinged })
    })
  }
  const slots = Array.from({ length: doors }, (_, slot) => slot)
  const publish = (upsert: CompilerPrimitive[], remove: string[] = []) =>
    compiler.apply({ revision, upsert, remove })
  publish(
    ids.flatMap((_, storey) => slots.flatMap((s) => [...wall(storey, s), ...door(storey, s)])),
  )

  const guard: StaticSceneGuard = {
    nodesRef: {},
    geometryRevision: 1,
    hasNodes: true,
    hasDirtyNodes: false,
    interactiveBypass: false,
    sectionActive: false,
    walkthroughMode: true,
    shadowOnlyLevels: new Set<Object3D>(),
  }
  const baked = StaticRenderScene.create(true)!
  const hidden = new Set<string>()
  /** Shows or hides a storey the way the frame sync hands its level to the compiler. */
  const showStorey = (storey: number, visible: boolean) => {
    levels[storey]!.visible = visible
    compiler.setVisibility('storey', ids[storey]!, { visible })
  }
  /** Leaves only the shadow of a storey, or gives the storey back. */
  const castOnly = (storey: number, on: boolean) => {
    const levelObjs = new Set(guard.shadowOnlyLevels)
    if (on) levelObjs.add(levels[storey]!)
    else levelObjs.delete(levels[storey]!)
    guard.shadowOnlyLevels = levelObjs
    const mask = 1 << (on ? SHADOW_ONLY_LAYER : SCENE_LAYER)
    compiler.setVisibility('storey', ids[storey]!, { mask })
  }
  /** What a part wears in place of its own material, by its key. */
  const worn = new Map<string, Material>()

  /** What a view has to draw, or with `cast` what a light has to see. */
  const expected = (cast = false): Triangles => {
    const out: Triangles = new Map()
    for (const id of compiler.identity.nodes.keys()) {
      if (hidden.has(id)) continue
      const level = levels[Number(id.split('_')[1])]!
      if (!cast && guard.shadowOnlyLevels!.has(level)) continue
      compiler.forEachGeometry(id, (geometry, matrix, { partId, castShadow }, material) => {
        const shown = worn.get(`${id}/${partId}`) ?? material
        if (cast && !(castShadow && materialCastsShadow(shown))) return
        addTriangles(out, geometry, matrix, shown, matrix.determinant() < 0)
      })
    }
    return out
  }

  const camera: Camera = new OrthographicCamera(-200, 200, 200, -200, 0.1, 500)
  camera.position.set(0, 0, 200)
  camera.updateMatrixWorld(true)
  const light = camera.clone()
  light.layers.enable(SHADOW_ONLY_LAYER)
  light.updateMatrixWorld(true)

  /** The meshes `camera` is shown, once each part was found to be drawn exactly once. */
  const view = (camera: Camera, cast = false) => {
    const args = [null, scene, camera, null, null, null] as unknown as Parameters<
      Scene['onBeforeRender']
    >
    scene.onBeforeRender(...args)
    const drawn: Mesh[] = []
    const cut: Mesh[] = []
    const triangles: Triangles = new Map()
    const visit = (object: Object3D, clipped: boolean) => {
      if (!object.visible) return
      const { enabled, clippingPlanes } = object as Partial<ClippingGroup>
      const inside = clipped || Boolean(enabled && clippingPlanes?.length)
      if ('isMesh' in object && object.layers.test(camera.layers) && (!cast || object.castShadow)) {
        const mesh = object as Mesh
        drawn.push(mesh)
        if (inside) cut.push(mesh)
        addDrawn(triangles, mesh)
      }
      for (const child of object.children) visit(child, inside)
    }
    for (const child of scene.children) visit(child, false)
    scene.onAfterRender(...args)
    const want = expected(cast)
    const wrong: string[] = []
    for (const key of new Set([...want.keys(), ...triangles.keys()])) {
      const [is, should] = [triangles.get(key), want.get(key)]
      if (is?.times === should?.times) continue
      wrong.push(`${is?.times ?? 0} of ${should?.times ?? 0}: ${(is ?? should)!.what}`)
    }
    if (wrong.length) {
      const some = wrong.slice(0, 5).join('\n')
      throw new Error(`${wrong.length} wrong triangles${cast ? ' cast' : ''}, among them\n${some}`)
    }
    return { drawn, cut }
  }

  /**
   * The meshes one frame submits, from the bake or on `bypass` from the scene as it is. With
   * `shadows`, it also draws the map of the light.
   */
  const frame = ({
    ms = FRAME_MS,
    shadows = false,
    moving = false,
    walkActive = true,
    bypass = false,
  } = {}) => {
    now += ms
    // The renderer clears the flag once a map is drawn.
    sun.shadow.needsUpdate = shadows
    const ready = baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass,
      moving,
      walkActive,
      shadowsEnabled: true,
      compilerGeneration: compiler.pageGeneration,
      guard,
    })
    if (ready === bypass) throw new Error(`Bake or not: ${baked.getStats().lastFallbackReason}`)
    const draw = () => {
      const casters = shadows ? view(light, true).drawn : []
      const { drawn, cut } = view(camera)
      const pages = drawn.filter((mesh) => pageContents(mesh)) as BatchedMesh[]
      const copies = drawn.filter((mesh) => mesh.userData.crossStorey === true)
      const opaque = pages.filter(({ material }) => material !== look.pane)
      return { drawn, casters, cut, pages, copies, opaque }
    }
    return ready ? baked.render(scene, draw, true) : draw()
  }
  const frames = (count: number, options?: Parameters<typeof frame>[0]) => {
    let last = frame(options)
    for (let i = 1; i < count; i++) last = frame(options)
    return last
  }
  open.push(new LayerPassIndex(scene, [ZONE_LAYER, OVERLAY_LAYER]), baked, {
    dispose: () => {
      compiler.clear()
      clock.mockRestore()
    },
  })
  return {
    authored,
    baked,
    camera,
    castOnly,
    compiled,
    compiler,
    door,
    expected,
    frame,
    frames,
    guard,
    hidden,
    ids,
    levels,
    look,
    model,
    place,
    publish,
    revision,
    scene,
    section,
    showStorey,
    wall,
    worn,
    /** Long enough for a page to settle and for a round of copies, at rest. */
    settle: () => frames(50),
    cutAt: (constant: number | null) => {
      for (const group of [section, model]) {
        group.enabled = constant !== null
        group.clippingPlanes = constant === null ? [] : [new Plane(new Vector3(0, -1, 0), constant)]
      }
      guard.sectionActive = constant !== null
    },
  }
}
