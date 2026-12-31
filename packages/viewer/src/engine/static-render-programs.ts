import type {
  Color,
  InstancedMesh,
  Material,
  Object3D,
  RenderTarget,
  Texture,
  Vector4,
} from 'three'
import { modelNormalMatrix, modelWorldMatrixInverse, objectGroup, velocity } from 'three/tsl'
import type { Node, NodeFrame } from 'three/webgpu'
import { resolveTextureMatrixUniform } from '../lib/three-internals'

// Three's internals are untyped here: every node class keeps its inputs under another name.
export type Loose = { [key: string]: any }
type AnyNode = Node & Loose
export type BuilderState = {
  bindings: { bindings: Loose[] }[]
  updateNodes: AnyNode[]
  updateBeforeNodes: AnyNode[]
  updateAfterNodes: AnyNode[]
  nodeAttributes: { node?: Loose | null }[]
}
export type Draw = Loose & {
  object: Object3D
  material: Material
  context: { renderTarget: RenderTarget | null; width: number; height: number }
  getNodeBuilderState(): BuilderState
}
export type NodeManager = Loose & {
  nodeFrame: { renderId: number }
  needsRefresh(draw: Draw): number
  getNodeFrameForRender(draw: Draw): NodeFrame & Loose
}
/** Three's render counter. It moves with every render, so also with one nested in another. */
export type RenderCounter = { calls: number }

const READS_MATERIAL = 1
export const READS_OBJECT = 2
export const READS_VIEW = 4
const TRACED: Record<string, number> = { material: READS_MATERIAL, object: READS_OBJECT }
for (const key of ['camera', 'time', 'deltaTime', 'frameId', 'renderId']) TRACED[key] = READS_VIEW
// Known, and the same for every draw.
for (const key of ['scene', 'renderer']) TRACED[key] = READS_MATERIAL

/** A node frame that records which inputs an anonymous update callback reads. */
export class TracedFrame {
  frame!: NodeFrame
  reads = 0
}
for (const [key, bit] of Object.entries(TRACED))
  Object.defineProperty(TracedFrame.prototype, key, {
    get(this: TracedFrame) {
      this.reads |= bit
      return this.frame[key as keyof NodeFrame]
    },
  })

const disposals = new WeakMap<object, { count: number }>()

/** A resized render target keeps its texture object and version: only the event tells. */
function disposalsOf(texture: Texture): number {
  const source = texture.renderTarget ?? texture
  const known = disposals.get(source)
  if (known) return known.count
  const counter = { count: 0 }
  disposals.set(source, counter)
  source.addEventListener('dispose', () => void counter.count++)
  return 0
}

/**
 * The inputs being read, until a `Snapshot` takes or compares them, thousands of times per frame.
 * V8 would allocate each number of a mixed list, and all of a list that is emptied by its length.
 */
const inputs = { values: [] as unknown[], count: 0, numbers: [] as number[], numberCount: 0 }

export function pushValue(value: unknown): void {
  inputs.values[inputs.count++] = value
}

/** An absent number is read as `NaN`. */
function pushNumber(value: number | undefined): void {
  inputs.numbers[inputs.numberCount++] = Number(value)
}

export function dropInputs(): void {
  inputs.count = inputs.numberCount = 0
}

function push(value: unknown): void {
  if (typeof value === 'number') pushNumber(value)
  else if (value === null || typeof value !== 'object') pushValue(value)
  else if ('isTexture' in value) {
    const texture = value as Texture
    pushValue(texture.id)
    pushValue(texture.version)
    pushValue(disposalsOf(texture))
  } else if ('elements' in value || ArrayBuffer.isView(value)) {
    const words = ('elements' in value ? value.elements : value) as ArrayLike<number>
    for (let i = 0; i < words.length; i++) pushNumber(words[i])
  } else if ('isColor' in value) {
    const { r, g, b } = value as Color
    pushNumber(r)
    pushNumber(g)
    pushNumber(b)
  } else if ('x' in value) {
    const { x, y, z, w } = value as Partial<Vector4>
    pushNumber(x)
    pushNumber(y)
    pushNumber(z)
    pushNumber(w)
  } else {
    pushValue(value)
    pushValue((value as { version?: number }).version)
  }
}

/** The last values of a list of inputs. Both methods compare them with those read, and drop these. */
export class Snapshot {
  private readonly values: unknown[] = []
  private readonly numbers: number[] = []

  /** Keeps the new values. Returns whether they differ. */
  take(): boolean {
    const { count, numberCount } = inputs
    if (this.matches()) return false
    const { values, numbers } = this
    for (let i = 0; i < count; i++) values[i] = inputs.values[i]
    for (let i = 0; i < numberCount; i++) numbers[i] = inputs.numbers[i]!
    values.length = count
    numbers.length = numberCount
    return true
  }

  matches(): boolean {
    const { values, numbers } = this
    const { count, numberCount } = inputs
    let same = values.length === count && numbers.length === numberCount
    for (let i = 0; same && i < count; i++) same = values[i] === inputs.values[i]
    for (let i = 0; same && i < numberCount; i++) {
      const last = numbers[i]!
      const next = inputs.numbers[i]!
      same = last === next || (Number.isNaN(last) && Number.isNaN(next))
    }
    dropInputs()
    return same
  }
}

const MATERIAL_TEXTURES =
  'envMap map normalMap roughnessMap metalnessMap emissiveMap aoMap alphaMap'.split(' ')
/** The values that `pushMaterial` reads, and Three through a reference in almost every program. */
const MATERIAL_VALUES = new Set(
  'color emissive emissiveIntensity roughness metalness opacity alphaTest'.split(' '),
)

/**
 * The inputs Three monitors on a material, then the state it compares to keep a pipeline: none of
 * that state bumps `material.version`. Read by name, once per render for every material in view.
 */
function pushMaterial(m: Loose): void {
  pushNumber(m.emissiveIntensity)
  pushNumber(m.roughness)
  pushNumber(m.metalness)
  pushNumber(m.opacity)
  pushNumber(m.alphaTest)
  pushNumber(m.envMapIntensity)
  pushNumber(m.polygonOffsetFactor)
  pushNumber(m.polygonOffsetUnits)
  pushValue(m.version)
  pushValue(m.onBeforeRender)
  pushValue(m.side)
  pushValue(m.wireframe)
  pushValue(m.colorWrite)
  pushValue(m.alphaToCoverage)
  pushValue(m.transparent)
  pushValue(m.blending)
  pushValue(m.premultipliedAlpha)
  pushValue(m.blendSrc)
  pushValue(m.blendDst)
  pushValue(m.blendEquation)
  pushValue(m.blendSrcAlpha)
  pushValue(m.blendDstAlpha)
  pushValue(m.blendEquationAlpha)
  pushValue(m.depthWrite)
  pushValue(m.depthTest)
  pushValue(m.depthFunc)
  pushValue(m.stencilWrite)
  pushValue(m.stencilFunc)
  pushValue(m.stencilFuncMask)
  pushValue(m.stencilWriteMask)
  pushValue(m.stencilFail)
  pushValue(m.stencilZFail)
  pushValue(m.stencilZPass)
  pushValue(m.polygonOffset)
  push(m.color)
  push(m.emissive)
  push(m.envMap)
  push(m.map)
  push(m.normalMap)
  push(m.roughnessMap)
  push(m.metalnessMap)
  push(m.emissiveMap)
  push(m.aoMap)
  push(m.alphaMap)
}

/** Refreshed or replaced by their own draw, so a skipped draw would keep a stale one. */
function liveTexture(value: any): boolean {
  return !!(
    value?.isVideoTexture ||
    value?.isExternalTexture ||
    value?.isStorageTexture ||
    value?.isFramebufferTexture
  )
}

type Updates = { run: AnyNode[]; read: AnyNode[] }

export function runUpdates({ run, read }: Updates, frame: TracedFrame): number {
  frame.reads = 0
  for (const node of run) {
    node.updateReference(frame.frame)
    node.update(frame as unknown as NodeFrame)
  }
  for (const node of read) push(node.value)
  return frame.reads
}

/** An update that Three runs once per frame or render, whatever the number of programs with it. */
type Once = { node: AnyNode; call: number }
type RanAt = WeakMap<object, { frameId: number; renderId: number }> | undefined

/** Whether Three took note of the update. It asks again after one that returned `false`. */
function recorded(map: RanAt, node: AnyNode, type: string, frame: Loose): boolean {
  if (type === 'object') return true
  const last = map?.get(node)
  if (!last) return false
  return type === 'frame' ? last.frameId === frame.frameId : last.renderId === frame.renderId
}

/** True for Three's per-object InstancedMesh matrix uniform buffers (tracked by DrawRecord). */
function isInstancedMatrixBuffer(
  node: AnyNode,
  object: Object3D,
  hasInstanceAfterUpdate: boolean,
): boolean {
  const mesh = object as InstancedMesh
  if (!mesh.isInstancedMesh || !mesh.instanceMatrix) return false
  if (node.value === mesh.instanceMatrix.array) return true
  return (
    hasInstanceAfterUpdate &&
    node.bufferType === 'mat4' &&
    node.bufferCount === Math.max(mesh.instanceMatrix.count, 1)
  )
}

/** What Three compiled for a set of draws: which inputs it uploads, and what drives each one. */
export class Program {
  /** Not empty: these draws always refresh in full. */
  ineligible = ''
  renderId = -1
  version = 0
  /**
   * A shared uniform or a trailing update may depend on the draw that runs it, so each material
   * runs them as Three would.
   */
  private sharesPerMaterial = false
  /**
   * In this render, whatever its draws can still do to the shared uniforms, any of them does. Those
   * of one program have the same shared groups, and `prepare` has run the updates.
   */
  alike = false
  /** The render in which these uniforms were last seen to, while `alike`. */
  sharedId = -1
  /** Same value for every draw of the program. */
  private readonly globals: AnyNode[] = []
  private readonly timed: Once[] = []
  private readonly before: Once[] = []
  private readonly snapshot = new Snapshot()
  /** Driven by the material: evaluated once per render for each material. */
  readonly byMaterial: Updates = { run: [], read: [] }
  /** Driven by the object: evaluated for each draw. */
  readonly byObject: Updates = { run: [], read: [] }
  readonly pairs = new WeakMap<Material, Pair>()

  constructor(
    state: BuilderState,
    draw: Draw,
    frame: TracedFrame,
    private readonly once: (node: AnyNode) => Once,
  ) {
    this.ineligible = this.inspect(state, draw, frame)
  }

  /** Sorts the inputs by what drives them. Returns why that is not possible, or nothing. */
  private inspect(state: BuilderState, draw: Draw, frame: TracedFrame): string {
    const owned = new Set<unknown>([velocity, modelNormalMatrix, modelWorldMatrixInverse])
    owned.add(objectGroup).add((velocity as AnyNode).previousModelWorldMatrix)
    const bindings = state.bindings.flatMap((group) => group.bindings)
    // Three's own transform of a sampled texture. Its callback reads that texture, not the frame.
    const transforms = new Set<unknown>()
    for (const { textureNode } of bindings) {
      const base = textureNode?.referenceNode ?? textureNode
      if (!base) continue
      const matrixUniform = resolveTextureMatrixUniform(base)
      if (matrixUniform) transforms.add(matrixUniform)
      if (base._flipYUniform) transforms.add(base._flipYUniform)
    }
    for (const node of state.updateNodes) {
      // `velocity` keeps the last matrices of the camera in shared uniforms: they follow the frame.
      if (node.updateType !== 'object' || node === (velocity as AnyNode))
        this.timed.push(this.once(node))
      else if (owned.has(node)) continue
      // The first draw of each render uploads the shared uniforms.
      else if (node.isUniformNode && !node.isTextureNode && node.groupNode?.shared) {
        owned.add(node)
        this.sharesPerMaterial = true
      } else if (node.uniformNode && node.scope) {
        // Model and object transforms. `matrixWorld` drives all but the view position.
        if (node.scope === 'viewPosition') return 'view position'
        owned.add(node.uniformNode)
        if (node.type !== 'ModelNode') this.add(this.byMaterial, node, node.uniformNode, owned)
      } else if (/Reference(Base)?Node$|^UserDataNode$/.test(node.type) && node.node) {
        const fixed = node.object != null && !node.isMaterialReferenceNode
        if (fixed && !node.node.isTextureNode) {
          // The bias of a shadow, the color of a fog: Three asks for each draw, to the same end.
          owned.add(node)
          this.timed.push(this.once(node))
        } else {
          const perMaterial = fixed || node.isMaterialReferenceNode
          this.add(perMaterial ? this.byMaterial : this.byObject, node, node.node, owned)
        }
      } else if (transforms.has(node)) this.add(this.byMaterial, node, node, owned)
      else if (node.type === 'UniformNode' || node.type === 'TextureNode') {
        const reads = runUpdates({ run: [node], read: [] }, frame)
        if (!reads || reads & READS_VIEW) return 'unknown object update'
        this.add(reads & READS_OBJECT ? this.byObject : this.byMaterial, node, node, owned)
      } else return `object update of ${node.type}`
    }
    // The transform of a texture follows whatever picks the texture.
    if (this.byObject.read.some((node) => node.isTextureNode)) this.demote(READS_OBJECT)
    for (const node of state.updateBeforeNodes) {
      if (node.updateBeforeType === 'object') return 'object update before the draw'
      this.before.push(this.once(node))
    }
    let hasInstanceAfterUpdate = false
    for (const node of state.updateAfterNodes) {
      if (node === (velocity as AnyNode)) continue
      if (node.updateAfterType !== 'object') {
        this.sharesPerMaterial = true
        continue
      }
      // The previous instance matrices, copied after a draw that uploaded new ones.
      if (node.eventType !== 'afterObject' || !(draw.object as InstancedMesh).isInstancedMesh)
        return 'object update after the draw'
      hasInstanceAfterUpdate = true
    }
    for (const binding of bindings) {
      if (binding.store) return 'storage texture'
      // Texture bindings refresh with a FULL draw only, even those of a shared group.
      if (binding.textureNode) this.addGlobal(binding.textureNode, owned)
      else if (binding.groupNode?.shared) continue
      else if (binding.isNodeUniformsGroup)
        for (const { nodeUniform } of binding.uniforms) this.addGlobal(nodeUniform.node, owned)
      else if (binding.nodeUniform) {
        const node = binding.nodeUniform
        // A plain buffer holds up to 64 KB: comparing it costs more than the refresh.
        // InstancedMesh matrix uniform buffers are tracked by DrawRecord's version & count checks.
        if (node.isBufferNode && !node.isArrayBufferNode && ArrayBuffer.isView(node.value)) {
          if (isInstancedMatrixBuffer(node, draw.object, hasInstanceAfterUpdate)) continue
          return 'uniform buffer'
        }
        this.addGlobal(node, owned)
      }
    }
    return ''
  }

  private add(updates: Updates, run: AnyNode, read: AnyNode, owned: Set<unknown>): void {
    owned.add(run).add(read)
    if (read.referenceNode) owned.add(read.referenceNode)
    if (read.groupNode?.shared && !read.isTextureNode) {
      this.sharesPerMaterial = true
      return
    }
    // Compared with the rest of the material. Not so a texture: its transform reads what this picks.
    if (run.isMaterialReferenceNode && !run.material && MATERIAL_VALUES.has(run.property)) return
    updates.run.push(run)
    updates.read.push(read)
  }

  private addGlobal(node: AnyNode, owned: Set<unknown>): void {
    if (owned.has(node) || (node.referenceNode && owned.has(node.referenceNode))) return
    owned.add(node)
    this.globals.push(node)
  }

  /** Once per render, before the program's first draw. */
  prepare(nodes: NodeManager, draw: Draw, renderId: number, counter?: RenderCounter): void {
    this.renderId = renderId
    this.alike = !this.sharesPerMaterial && nodes.groupsData !== undefined
    // Three runs these in the first draw that refreshes, and only once per render. Running them
    // here lets the texture or the array they replace reach this very draw. A render nested in one
    // of them leaves its own values behind and moves the counter: all of them are asked again.
    for (const update of this.before) {
      if (update.call === counter?.calls) continue
      const { node } = update
      const frame = nodes.getNodeFrameForRender(draw)
      frame.updateBeforeNode(node)
      if (recorded(frame.updateBeforeMap, node, node.updateBeforeType, frame))
        update.call = counter?.calls ?? -1
      else this.alike = false
    }
    for (const update of this.timed) {
      if (update.call === counter?.calls) continue
      const { node } = update
      const frame = nodes.getNodeFrameForRender(draw)
      frame.updateNode(node)
      if (recorded(frame.updateMap, node, node.updateType, frame))
        update.call = counter?.calls ?? -1
      else this.alike = false
    }
    for (const node of this.globals) push(node.value)
    if (this.snapshot.take()) this.version++
  }

  /**
   * Whether a SHARED refresh of `draw` has anything left to do in this render, while `alike`.
   *
   * It runs the frame and render updates, which `prepare` has done; uploads each shared group that
   * is behind its version, which is compared here as Three does; and rolls over the transform of an
   * object that has not moved. The first draw of the render with a given group still uploads it.
   */
  sharePending(nodes: NodeManager, draw: Draw): boolean {
    for (const { bindings } of draw.getBindings() as BuilderState['bindings']) {
      for (const binding of bindings) {
        const { groupNode } = binding
        if (!groupNode?.shared || !(binding.isNodeUniformsGroup || binding.isNodeUniformBuffer))
          continue
        groupKeys[0] = groupNode
        groupKeys[1] = binding
        if (nodes.groupsData.get(groupKeys)?.version !== groupNode.version) return true
      }
    }
    return false
  }

  /** A callback can branch: one that turns out to read the object or the view moves over. */
  demote(reads: number): void {
    if (reads & READS_VIEW) this.ineligible = 'unknown object update'
    this.byObject.run.push(...this.byMaterial.run.splice(0))
    this.byObject.read.push(...this.byMaterial.read.splice(0))
    this.version++
  }
}

const groupKeys: object[] = []

/** One material drawn with one program. */
export class Pair {
  renderId = -1
  /** The render in which the shared uniforms of its draws were last seen to, if not by program. */
  sharedId = -1
  version = 0
  live = false
  private readonly snapshot = new Snapshot()

  prepare(program: Program, material: Material, frame: TracedFrame, renderId: number): void {
    this.renderId = renderId
    pushMaterial(material)
    const { byMaterial } = program
    const reads = runUpdates(byMaterial, frame)
    if (this.snapshot.take()) {
      this.version++
      this.live =
        MATERIAL_TEXTURES.some((key) => liveTexture((material as Loose)[key])) ||
        byMaterial.read.some((node) => liveTexture(node.value))
    }
    if (reads & (READS_OBJECT | READS_VIEW)) program.demote(reads)
  }
}

/** The programs of one renderer, with the updates they have in common. */
export class ProgramCache {
  private readonly programs = new WeakMap<BuilderState, Program>()
  private readonly updates = new WeakMap<AnyNode, Once>()

  private readonly once = (node: AnyNode): Once => {
    let update = this.updates.get(node)
    if (!update) {
      update = { node, call: -1 }
      this.updates.set(node, update)
    }
    return update
  }

  of(state: BuilderState, draw: Draw, frame: TracedFrame): Program {
    let program = this.programs.get(state)
    if (!program) {
      program = new Program(state, draw, frame, this.once)
      this.programs.set(state, program)
    }
    return program
  }
}
