import { type BufferAttribute, CustomBlending, type InterleavedBuffer, type Object3D } from 'three'
import type { Draw, Loose } from './static-render-programs'

type GpuBuffer = BufferAttribute | InterleavedBuffer

/** What the WebGPU backend keeps for a render context while its pass is open. */
export type OpenPass = {
  currentPass: GPURenderPassEncoder
  currentSets: {
    pipeline: GPURenderPipeline | null
    bindingGroups: GPUBindGroup[]
    index: BufferAttribute | null
    attributes: Record<number, GpuBuffer>
  }
}
type Counter = { update(object: Object3D, count: number, instances: number): void }

/** What `draw` asks of the backend beside a pipeline, bindings, buffers and one draw, or nothing. */
export function extraCommands({ material, geometry }: Draw): string {
  if (material.stencilWrite) return 'stencil'
  if (material.blending === CustomBlending) return 'blend constant'
  // Its index is made by Three, which replaces it with the one of the geometry.
  if ((material as Loose).wireframe) return 'wireframe'
  return geometry.indirect ? 'indirect draw' : ''
}

/**
 * The end of `WebGPUBackend.draw` for one render object, with its native objects at hand: Three
 * needs longer to look each of them up than to encode them.
 *
 * It encodes the same commands and keeps the same record of what is bound, by which the backend
 * skips what a pass already has. The draws of both can follow each other in any order.
 */
export class DrawCommands {
  /** The backend's own data: a refresh leaves another group there, and a compilation its failure. */
  private readonly compiled: { pipeline: GPURenderPipeline; error?: boolean }
  private readonly groups: { group: GPUBindGroup }[]
  private readonly index: BufferAttribute | null
  private readonly indexBuffer: GPUBuffer | null = null
  private readonly indexFormat: GPUIndexFormat = 'uint32'
  private readonly vertices: GpuBuffer[]
  private readonly vertexBuffers: GPUBuffer[]

  constructor(
    private readonly draw: Draw,
    private readonly backend: Loose,
  ) {
    this.compiled = backend.get(draw.pipeline)
    this.groups = draw.getBindings().map((group: object) => backend.get(group))
    this.index = draw.getIndex()
    if (this.index) {
      this.indexBuffer = backend.get(this.index).buffer
      if (this.index.array instanceof Uint16Array) this.indexFormat = 'uint16'
    }
    this.vertices = draw.getVertexBuffers()
    this.vertexBuffers = this.vertices.map((buffer) => backend.get(buffer).buffer)
  }

  /** Whether the renderer still has the buffers. One disposed of may have been uploaded again. */
  current(): boolean {
    const { backend, index, vertices, vertexBuffers } = this
    if (index && backend.get(index).buffer !== this.indexBuffer) return false
    for (let i = 0; i < vertices.length; i++)
      if (backend.get(vertices[i]!).buffer !== vertexBuffers[i]) return false
    return true
  }

  encode({ currentPass: pass, currentSets: bound }: OpenPass, info: Counter): void {
    const { draw, groups, index, vertices } = this
    const { pipeline, error } = this.compiled
    if (error === true) return
    const parameters = draw.getDrawParameters()
    if (parameters === null) return
    if (bound.pipeline !== pipeline) {
      pass.setPipeline(pipeline)
      bound.pipeline = pipeline
    }
    for (let i = 0; i < groups.length; i++) {
      const { group } = groups[i]!
      if (bound.bindingGroups[i] === group) continue
      pass.setBindGroup(i, group)
      bound.bindingGroups[i] = group
    }
    if (index !== null && bound.index !== index) {
      pass.setIndexBuffer(this.indexBuffer!, this.indexFormat)
      bound.index = index
    }
    for (let i = 0; i < vertices.length; i++) {
      const buffer = vertices[i]!
      if (bound.attributes[i] === buffer) continue
      pass.setVertexBuffer(i, this.vertexBuffers[i]!)
      bound.attributes[i] = buffer
    }
    const { vertexCount, instanceCount, firstVertex } = parameters
    if (index !== null) pass.drawIndexed(vertexCount, instanceCount, firstVertex, 0, 0)
    else pass.draw(vertexCount, instanceCount, firstVertex, 0)
    info.update(draw.object, vertexCount, instanceCount)
  }
}
