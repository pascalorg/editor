import {
  type BufferAttribute,
  type BufferGeometry,
  DynamicDrawUsage,
  type InstancedMesh,
  type InterleavedBuffer,
  Material,
  type Object3D,
  type RenderTarget,
} from 'three'
import { EMITTER_ATTRIBUTE } from '../lib/daylight/emitter-table'
import { runsForeignCallback } from '../lib/surface-depth'
import { holdsBuffers } from './static-render-buffer-disposal'
import { DrawCommands } from './static-render-draw-commands'
import {
  type BuilderState,
  type Draw,
  type Loose,
  type Pair,
  type Program,
  pushValue,
  Snapshot,
} from './static-render-programs'

const instancesOf = (object: Object3D): number =>
  (object as InstancedMesh).isInstancedMesh ? (object as InstancedMesh).instanceMatrix.version : -1

/** One switch per lamp of the draw, written in place when a lamp goes on or off. */
const lampsOf = ({ geometry }: Draw): BufferAttribute | undefined =>
  geometry.attributes[EMITTER_ATTRIBUTE]

/** Vertex, instance, index and indirect buffers. The draw range is read at the draw itself. */
function pushBuffers(draw: Draw): void {
  for (const buffer of [...draw.getVertexBuffers(), draw.getIndex(), draw.geometry.indirect]) {
    if (!buffer) continue
    pushValue(buffer)
    pushValue(buffer.version)
  }
}

function hasDynamicInstances({ instanceMatrix, instanceColor }: InstancedMesh): boolean {
  return instanceMatrix?.usage === DynamicDrawUsage || instanceColor?.usage === DynamicDrawUsage
}

/** Not cached: a callback, a usage or morph targets can be set at any time. */
export function ineligibleDraw({ object, material }: Draw): string {
  const mesh = object as InstancedMesh & Record<string, unknown>
  if (mesh.isSkinnedMesh) return 'skinned mesh'
  if (mesh.isBatchedMesh) return 'batched mesh'
  if (mesh.morphTargetInfluences) return 'morph targets'
  if (hasDynamicInstances(mesh)) return 'dynamic instances'
  if (runsForeignCallback(object) || material.onBeforeRender !== Material.prototype.onBeforeRender)
    return 'onBeforeRender'
  return ''
}

/** The inputs of a draw by which `RetainedDraws` submits it again, beside those of its record. */
export class KeptInputs {
  readonly commands: DrawCommands
  readonly receivesShadows: boolean
  private readonly geometry: BufferGeometry
  private readonly names: string[]
  private readonly attributes: unknown[]
  private readonly buffers: (BufferAttribute | InterleavedBuffer)[]
  private readonly versions: number[]
  private readonly instanced: boolean
  private readonly instanceMatrix: unknown
  private readonly instanceColor: unknown
  /** Buffers that nodes take from the object: Three asks each node for its own. */
  private readonly nodeBuffers: boolean

  constructor(
    private readonly draw: Draw,
    backend: Loose,
  ) {
    const mesh = draw.object as InstancedMesh
    const { geometry } = mesh
    this.commands = new DrawCommands(draw, backend)
    this.receivesShadows = mesh.receiveShadow
    this.geometry = geometry
    // Without a position, the geometry is empty for the backend.
    this.names = Object.keys({ position: 0, ...draw.attributesId })
    this.attributes = this.names.map((name) => geometry.attributes[name])
    this.buffers = draw.getVertexBuffers()
    this.versions = this.buffers.map((buffer) => buffer.version)
    this.instanced = mesh.isInstancedMesh === true
    this.instanceMatrix = mesh.instanceMatrix
    this.instanceColor = mesh.instanceColor
    this.nodeBuffers = draw.getNodeBuilderState().nodeAttributes.some(({ node }) => node?.attribute)
  }

  /** Whether the object still has the buffers of the draw. */
  same(): boolean {
    const { geometry, names, attributes } = this
    const mesh = this.draw.object as InstancedMesh
    if (mesh.geometry !== geometry || geometry.indirect !== null) return false
    const bound = geometry.attributes
    for (let i = 0; i < names.length; i++) if (bound[names[i]!] !== attributes[i]) return false
    if (!this.instanced) return true
    return mesh.instanceMatrix === this.instanceMatrix && mesh.instanceColor === this.instanceColor
  }

  /** What can change in a draw without the promise of a builder, besides its transform. */
  differs(): string {
    const { draw, buffers, versions } = this
    const mesh = draw.object as InstancedMesh
    if (this.instanced && hasDynamicInstances(mesh)) return 'dynamic instances'
    for (let i = 0; i < buffers.length; i++)
      if (buffers[i]!.version !== versions[i]) return 'geometry'
    return this.nodeBuffers && draw.needsGeometryUpdate ? 'geometry' : ''
  }
}

/** What the GPU holds for one render object. */
export class DrawRecord {
  /** Not empty once the record is of no more use. */
  lost = ''
  settle = false
  /**
   * The last draw needed nothing, and only the inputs of `changed` can alter the next one.
   * `userData.staticBakedMesh` is the promise of its builder: a fixed `matrixWorld`, vertex buffers
   * that nobody rewrites but those of the lamps, and none of what `ineligibleDraw` looks for.
   */
  fast = false
  state!: BuilderState
  program!: Program
  pair!: Pair
  readonly inputs = new Snapshot()
  /** What `RetainedDraws` submits it again with, until the next full refresh. */
  kept: KeptInputs | null = null
  /** The pass it was last submitted in, as they tell them apart. */
  pass: readonly unknown[] = []
  private readonly buffers = new Snapshot()
  private readonly matrix = new Float64Array(16)
  private epoch = -1
  private programVersion = -1
  private pairVersion = -1
  private target: RenderTarget | null = null
  private width = 0
  private height = 0
  private disposeVersion = -1
  private instances = -1
  private index: BufferAttribute | null = null
  private indexVersion = -1
  private lamps: BufferAttribute | undefined
  private lampsVersion = -1

  constructor(readonly draw: Draw) {}

  /** The first input that changed since `store`, or empty. Runs for every draw of every frame. */
  changed(epoch: number, program: Program, pair: Pair): string {
    const { draw } = this
    if (this.epoch !== epoch) return 'epoch'
    if (this.program !== program) return 'program'
    if (this.programVersion !== program.version) return 'program inputs'
    if (this.pair !== pair || this.pairVersion !== pair.version) return 'material'
    if (this.instances !== instancesOf(draw.object)) return 'geometry'
    const { index } = draw.geometry
    if (this.index !== index) return 'geometry'
    // The compiler blanks the triangles of a hidden part in the index of a page.
    if (index !== null && this.indexVersion !== index.version) return 'geometry'
    const lamps = lampsOf(draw)
    if (this.lamps !== lamps || (lamps && this.lampsVersion !== lamps.version)) return 'geometry'
    const { renderTarget, width, height } = draw.context
    if (this.target !== renderTarget || this.width !== width || this.height !== height)
      return 'output target'
    // A disposal takes the list of attributes from the draw, like another geometry, and only a
    // refresh makes a new one. Until then Three does not see that an attribute has changed.
    if (draw.attributes === null) return 'disposed attributes'
    const { disposeVersion } = draw._geometries.attributes
    if (this.disposeVersion === disposeVersion) return ''
    if (!holdsBuffers(draw)) return 'disposed attributes'
    // One that another draw has uploaded again is a new buffer for the commands kept here.
    if (this.kept && !this.kept.commands.current()) return 'disposed attributes'
    this.disposeVersion = disposeVersion
    return ''
  }

  store(epoch: number, state: BuilderState, program: Program, pair: Pair): void {
    const { draw } = this
    this.epoch = epoch
    this.state = state
    this.program = program
    this.programVersion = program.version
    this.pair = pair
    this.pairVersion = pair.version
    this.instances = instancesOf(draw.object)
    this.index = draw.geometry.index
    this.indexVersion = this.index?.version ?? -1
    this.lamps = lampsOf(draw)
    this.lampsVersion = this.lamps?.version ?? -1
    this.target = draw.context.renderTarget
    this.width = draw.context.width
    this.height = draw.context.height
    this.disposeVersion = draw._geometries.attributes.disposeVersion
  }

  /** Whether the content of the vertex or instance buffers has changed. Stores it. */
  takeBuffers(): boolean {
    pushBuffers(this.draw)
    return this.buffers.take()
  }

  takeMatrix(elements: ArrayLike<number>): boolean {
    let moved = false
    for (let i = 0; i < 16; i++) {
      if (this.matrix[i] === elements[i]) continue
      this.matrix[i] = elements[i]!
      moved = true
    }
    return moved
  }

  /** For a draw that Three has just made in `pass`, and that nothing else than its record drives. */
  keep(pass: readonly unknown[], backend: Loose): void {
    this.pass = pass
    this.kept = new KeptInputs(this.draw, backend)
  }

  /**
   * What `changed` leaves out for a kept draw, or empty. Stores nothing: Three's path, which
   * follows a change, has to find it too.
   */
  differs(kept: KeptInputs): string {
    const { draw, matrix, program } = this
    if (draw.object.receiveShadow !== kept.receivesShadows) return 'lighting'
    if (!kept.same()) return 'geometry'
    if (this.fast) return ''
    if (this.settle) return 'settle'
    const change = kept.differs()
    if (change) return change
    const { elements } = draw.object.matrixWorld
    for (let i = 0; i < 16; i++) if (matrix[i] !== elements[i]) return 'moved'
    this.fast = draw.object.userData.staticBakedMesh === true && !program.byObject.run.length
    return ''
  }
}
