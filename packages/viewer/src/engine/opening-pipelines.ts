import {
  BufferAttribute,
  BufferGeometry,
  type Camera,
  Group,
  InstancedMesh,
  type Matrix4,
  type Mesh,
  type Scene,
  Vector3,
} from 'three'
import { buildPipelinesAhead } from '../lib/background-pipelines'
import {
  createProxy,
  type DrawSource,
  drawSignature,
  isSupported,
} from '../lib/daylight/prewarm-proxy'
import { bindSurfaceDepth } from '../lib/surface-depth'
import type { RenderCompiler } from './compiler/render-compiler'
import type { CompilerPrimitive } from './compiler/types'
import type { SceneOpenings } from './types'

const _camera = new Vector3()
const _part = new Vector3()

type Compiler = Pick<RenderCompiler, 'identity' | 'pages' | 'shown' | 'pageGeneration'>

/** What `SlotDraws` draws a part with once it leaves its page, for its layout alone. */
function splitPart({ part }: CompilerPrimitive, page: Mesh): InstancedMesh {
  const geometry = new BufferGeometry()
  const add = (name: string, array: BufferAttribute['array'] | undefined, itemSize: number) => {
    if (array) geometry.setAttribute(name, new BufferAttribute(array, itemSize))
  }
  add('position', part.positions, 3)
  add('normal', part.normals, 3)
  add('uv', part.uvs, 2)
  add('uv2', part.uvs2, 2)
  add('color', part.colors, 3)
  const mesh = new InstancedMesh(geometry, page.material, 1)
  mesh.castShadow = page.castShadow
  mesh.receiveShadow = page.receiveShadow
  mesh.userData = { compilerPage: true, pascalExport: 'strip', shadowNeutral: true }
  return mesh
}

/**
 * A door or a window that moves is drawn by meshes the view had no use for until then: each part
 * by one of its own while it swings, and the page they come from, published anew at the landing, by
 * itself until the next bake. Built by the frames that need them, their pipelines held the queue
 * for 90 to 700 ms, in the middle of the swing and on the threshold after it. This has them built
 * in the background while the view rests, by submitting one small mesh of each kind that is never
 * drawn.
 */
export class OpeningPipelines {
  /** Kept: a pipeline is released with the last mesh that used it. */
  private readonly proxies = new Map<string, Mesh>()
  /** Where the parts stand that each is for. */
  private readonly places = new Map<Mesh, Matrix4[]>()
  /** The next to submit first, over and over: a view that changed asks for other pipelines. */
  private turn: Mesh[] = []
  /** Those no frame has submitted since the pages changed, or since the view last moved. */
  private readonly fresh = new Set<Mesh>()
  private pageGeneration = -1
  private viewMoved = false
  private readonly group = new Group()

  constructor(private readonly requestFrame: () => void) {
    this.group.matrixAutoUpdate = false
    this.group.matrixWorldAutoUpdate = false
    // The frame submits it last, so that its own draws wait for nothing prepared here.
    this.group.renderOrder = Number.MAX_SAFE_INTEGER
  }

  /** For a frame of a view at rest. One mesh a frame: each has a shader to build first. */
  atRest(compiler: Compiler, camera: Camera, { ids, swinging }: SceneOpenings): this | null {
    if (swinging) return null
    if (this.pageGeneration !== compiler.pageGeneration) this.collect(compiler, camera, ids)
    else if (this.viewMoved) this.goOver(camera)
    this.viewMoved = false
    if (this.fresh.size) this.requestFrame()
    const [next] = this.turn
    if (!next) return null
    // Far from the camera it would be given the plain finish of far parallax.
    next.matrixWorld.copyPosition(camera.matrixWorld)
    return this
  }

  /** Glass indoors has another shader than from the garden: each new view is gone over again. */
  moved(): void {
    this.viewMoved = true
  }

  /** Runs `render`, one synchronous frame of `scene`. */
  render<T>(renderer: unknown, scene: Scene, render: () => T): T {
    const mesh = this.turn.shift()
    if (!mesh) return render()
    this.turn.push(mesh)
    this.fresh.delete(mesh)
    return buildPipelinesAhead(renderer, new Set([mesh]), render, () => {
      this.group.children = [mesh]
      scene.children.push(this.group)
      return () => {
        const at = scene.children.lastIndexOf(this.group)
        if (at >= 0) scene.children.splice(at, 1)
      }
    })
  }

  dispose(): void {
    this.places.clear()
    this.keep(new Set())
    this.pageGeneration = -1
  }

  /** From the nearest: whoever stops at a door opens it before all the others had their turn. */
  private goOver(camera: Camera): void {
    _camera.setFromMatrixPosition(camera.matrixWorld)
    const distance = new Map<Mesh, number>()
    for (const [mesh, places] of this.places) {
      let nearest = Infinity
      for (const place of places)
        nearest = Math.min(nearest, _part.setFromMatrixPosition(place).distanceToSquared(_camera))
      distance.set(mesh, nearest)
      this.fresh.add(mesh)
    }
    this.turn = [...distance.keys()].sort((a, b) => distance.get(a)! - distance.get(b)!)
  }

  private keep(wanted: ReadonlySet<string>): void {
    for (const [key, mesh] of this.proxies) {
      if (wanted.has(key)) continue
      this.proxies.delete(key)
      mesh.geometry.dispose()
      ;(mesh as Partial<InstancedMesh>).dispose?.()
    }
    this.fresh.clear()
    this.turn = []
  }

  private collect(compiler: Compiler, camera: Camera, openingIds: Iterable<string>): void {
    this.pageGeneration = compiler.pageGeneration
    this.places.clear()
    const { identity, pages, shown } = compiler
    const wanted = new Set<string>()
    const want = (source: DrawSource, place: Matrix4) => {
      if (!isSupported(source)) return
      const key = drawSignature(source)
      wanted.add(key)
      let mesh = this.proxies.get(key)
      if (!mesh) {
        mesh = createProxy(source)
        mesh.frustumCulled = false
        bindSurfaceDepth(mesh, source.material)
        this.proxies.set(key, mesh)
      }
      const places = this.places.get(mesh)
      if (places) places.push(place)
      else this.places.set(mesh, [place])
    }
    for (const nodeId of openingIds)
      for (const key of identity.nodes.get(nodeId) ?? []) {
        const slot = identity.slots.get(key)
        const page = slot && pages.get(slot.pageId)?.mesh
        if (!page || slot.primitive.part.visible === false) continue
        const { primitive } = slot
        const material = shown.resolveSlotMaterial(key, primitive.material)
        const mask = shown.mask(primitive)
        want({ object: page, geometry: page.geometry, material, mask }, primitive.matrix)
        // Only the parts of a group move. The frame stays in its page.
        if (!primitive.part.parentId) continue
        const object = splitPart(primitive, page)
        want({ object, geometry: object.geometry, material, mask }, primitive.matrix)
      }
    this.keep(wanted)
    this.goOver(camera)
  }
}
