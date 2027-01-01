import { WebGPURenderer } from 'three/webgpu'

type Any = Record<string, any>

const flags = (names: string) =>
  Object.fromEntries(names.split(' ').map((name, bit) => [name, 1 << bit]))

/** What Three reads from the page. Its own loop never runs: a test counts the frames. */
Object.assign(globalThis, {
  GPUShaderStage: flags('VERTEX FRAGMENT COMPUTE'),
  GPUBufferUsage: flags(
    'MAP_READ MAP_WRITE COPY_SRC COPY_DST INDEX VERTEX UNIFORM STORAGE INDIRECT QUERY_RESOLVE',
  ),
  GPUTextureUsage: flags(
    'COPY_SRC COPY_DST TEXTURE_BINDING STORAGE_BINDING RENDER_ATTACHMENT TRANSIENT_ATTACHMENT',
  ),
  GPUColorWrite: { ...flags('RED GREEN BLUE ALPHA'), ALL: 15 },
  GPUMapMode: flags('READ WRITE'),
  GPURenderBundleEncoder: class {},
  self: globalThis,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
})

const hash = (value: Uint8Array | string): string => Bun.hash(value).toString(36)
const bytesOf = (data: any): Uint8Array =>
  ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data)

/**
 * A GPU device that writes down what it would draw. Everything a draw reads is named by content,
 * with the bytes that its buffers hold at the submission: two renderers that draw the same thing
 * leave the same lines, whatever they skip and whatever order they create their resources in.
 */
export class GpuRecorder {
  /** The passes and draws of each submission. */
  submissions: string[][] = []
  /** The number of commands of the passes and of other calls, by name. */
  commands: Record<string, number> = {}
  calls: Record<string, number> = {}
  private pending: (() => string)[] = []

  /** What has been asked for since the last call. */
  take() {
    const { submissions, commands, calls } = this
    this.submissions = []
    this.commands = {}
    this.calls = {}
    return { submissions, commands, calls }
  }

  private count(name: string, counts = this.calls): void {
    counts[name] = (counts[name] ?? 0) + 1
  }

  private buffer({ size }: Any) {
    const bytes = new Uint8Array(size)
    return {
      bytes,
      name: () => hash(bytes),
      getMappedRange: () => bytes.buffer,
      mapAsync: async () => {},
      unmap() {},
      destroy() {
        bytes.fill(0xde)
      },
    }
  }

  private texture({ format, size, sampleCount = 1, mipLevelCount = 1 }: Any) {
    const shape = [format, size.width, size.height, size.depthOrArrayLayers, sampleCount].join('/')
    const texture = {
      ...size,
      format,
      sampleCount,
      mipLevelCount,
      content: '',
      name: () => `texture ${shape} ${texture.content}`,
      createView: ({ aspect, baseMipLevel, baseArrayLayer, dimension }: Any = {}) => {
        const part = [aspect, baseMipLevel, baseArrayLayer, dimension].join()
        return { name: () => `${texture.name()} view ${part}` }
      },
      destroy() {
        texture.content = 'destroyed'
      },
    }
    return texture
  }

  private pipeline(descriptor: Any) {
    const { label: _label, layout: _layout, ...state } = descriptor
    // The descriptor is emptied once the call returns. Buffer names hold a global counter.
    const text = JSON.stringify(state, (_key, value) => value?.code ?? value)
    const name = `pipeline ${hash(text.replace(/NodeBuffer_\d+/g, 'NodeBuffer'))}`
    return { name: () => name, getBindGroupLayout: () => ({}) }
  }

  private pass(descriptor: Any) {
    const { pending } = this
    const attachments = [...descriptor.colorAttachments, descriptor.depthStencilAttachment]
    const targets = attachments.filter(Boolean).map((attachment: Any) => {
      const { view, resolveTarget, ...operations } = attachment
      const text = JSON.stringify(operations)
      return () => `${view.name()} ${resolveTarget?.name() ?? ''} ${text}`
    })
    pending.push(() => `pass ${targets.map((target) => target()).join(' | ')}`)
    let pipeline: Any
    let index: Any | undefined
    let indexFormat = ''
    const groups: Any[] = []
    const buffers: { buffer: Any; offset: number }[] = []
    const area: Record<string, string> = {}
    const draw =
      (name: string) =>
      (...args: unknown[]) => {
        this.count(name, this.commands)
        const state = {
          pipeline,
          index,
          indexFormat,
          groups: [...groups],
          buffers: [...buffers],
          area: Object.values(area).join(' '),
        }
        pending.push(() => {
          const vertices = state.buffers.map(({ buffer, offset }) => `${buffer.name()}+${offset}`)
          const inputs = state.groups.map((group) => group.name())
          const indices = state.index ? `${state.index.name()} ${state.indexFormat}` : ''
          return [
            name,
            args.join(),
            state.pipeline.name(),
            indices,
            ...vertices,
            ...inputs,
            state.area,
          ].join('\n  ')
        })
      }
    const set =
      (name: string, apply: (...args: any[]) => void = () => {}) =>
      (...args: unknown[]) => {
        this.count(name, this.commands)
        apply(...args)
      }
    return {
      setPipeline: set('setPipeline', (value) => (pipeline = value)),
      setBindGroup: set('setBindGroup', (slot, group) => (groups[slot] = group)),
      setVertexBuffer: set('setVertexBuffer', (slot, buffer, offset = 0) => {
        buffers[slot] = { buffer, offset }
      }),
      setIndexBuffer: set('setIndexBuffer', (buffer, format) => {
        index = buffer
        indexFormat = format
      }),
      setViewport: set('setViewport', (...args) => (area.viewport = args.join())),
      setScissorRect: set('setScissorRect', (...args) => (area.scissor = args.join())),
      setStencilReference: set('setStencilReference', (value) => (area.stencil = String(value))),
      setBlendConstant: set('setBlendConstant', (color) => (area.blend = JSON.stringify(color))),
      beginOcclusionQuery: set('beginOcclusionQuery', (query) => (area.query = String(query))),
      endOcclusionQuery: set('endOcclusionQuery', () => delete area.query),
      draw: draw('draw'),
      drawIndexed: draw('drawIndexed'),
      drawIndexedIndirect: set('drawIndexedIndirect'),
      end() {},
    }
  }

  readonly device: Any = {
    features: new Set(['core-features-and-limits']),
    limits: {
      maxSampledTexturesPerShaderStage: 32,
      maxUniformBufferBindingSize: 65536,
      maxTextureDimension2D: 8192,
      minUniformBufferOffsetAlignment: 256,
      maxBindGroups: 4,
      maxBindingsPerBindGroup: 1000,
      maxStorageBufferBindingSize: 1 << 27,
    },
    lost: new Promise(() => {}),
    queue: {
      writeBuffer: (buffer: Any, offset: number, data: any, from = 0, size?: number) => {
        this.count('writeBuffer')
        const unit = data.BYTES_PER_ELEMENT ?? 1
        const end = size === undefined ? undefined : (from + size) * unit
        buffer.bytes.set(bytesOf(data).subarray(from * unit, end), offset)
      },
      writeTexture: ({ texture, mipLevel = 0, origin = {} }: Any, data: any) => {
        this.count('writeTexture')
        const place = `${mipLevel}/${origin.z ?? 0}`
        texture.content = hash(`${texture.content} ${place} ${hash(bytesOf(data))}`)
      },
      copyExternalImageToTexture: () => this.count('copyExternalImageToTexture'),
      submit: () => {
        this.submissions.push(this.pending.splice(0).map((line) => line()))
      },
      onSubmittedWorkDone: () => Promise.resolve(),
    },
    pushErrorScope() {},
    popErrorScope: () => Promise.resolve(null),
    createBuffer: (descriptor: Any) => this.buffer(descriptor),
    createTexture: (descriptor: Any) => this.texture(descriptor),
    createSampler: (descriptor: Any) => {
      const name = `sampler ${JSON.stringify(descriptor)}`
      return { name: () => name }
    },
    createShaderModule: ({ code }: Any) => ({
      code,
      getCompilationInfo: async () => ({ messages: [] }),
    }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: ({ entries }: Any) => {
      const inputs = [...entries].map(({ binding, resource }: Any) => {
        const { buffer = resource, offset = 0, size = '' } = resource
        return () => `${binding}: ${buffer.name()} ${offset} ${size}`
      })
      return { name: () => inputs.map((input) => input()).join(', ') }
    },
    createRenderPipeline: (descriptor: Any) => {
      this.count('createRenderPipeline')
      return this.pipeline(descriptor)
    },
    createCommandEncoder: () => ({
      beginRenderPass: (descriptor: Any) => this.pass(descriptor),
      copyTextureToTexture() {},
      copyBufferToBuffer() {},
      clearBuffer() {},
      resolveQuerySet() {},
      finish: () => ({}),
    }),
    createQuerySet: () => ({ destroy() {} }),
  }
}

export async function createRecordedRenderer(parameters: Any = {}) {
  const gpu = new GpuRecorder()
  const { device } = gpu
  const size = { width: 16, height: 16, depthOrArrayLayers: 1 }
  const context = {
    configure() {},
    getCurrentTexture: () => device.createTexture({ format: 'bgra8unorm', size }),
  }
  const canvas = {
    width: 16,
    height: 16,
    style: {},
    getContext: () => context,
    addEventListener() {},
    removeEventListener() {},
  }
  const renderer = new WebGPURenderer({ ...parameters, canvas, device } as never)
  await renderer.init()
  return { gpu, renderer }
}
