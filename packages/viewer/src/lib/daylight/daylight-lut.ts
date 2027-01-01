import { DataTexture, FloatType, RGBAFormat } from 'three'
import { Fn, int, ivec2, texture, uniform } from 'three/tsl'
import type { Node, NodeBuilder, UniformNode } from 'three/webgpu'
import { disableTextureMatrix } from '../three-internals'

/** Independently versioned CPU table. Staged room builds never touch a live GPU binding. */
export function daylightTable(data: Float32Array, width: number) {
  return { image: { data, width, height: data.length / (4 * width) }, version: 1 }
}

type Table = ReturnType<typeof daylightTable>
type Slice = 'index' | 'levels' | 'rooms' | 'probes'

function slot(width: number) {
  return { value: daylightTable(new Float32Array(width * 4), width) }
}

function packedTexture(width: number, height: number) {
  const map = new DataTexture(
    new Float32Array(width * height * 4),
    width,
    height,
    RGBAFormat,
    FloatType,
  )
  map.name = 'Daylight.LUT'
  return map
}

/** Probe layers belong to one renderer. Its other three slices follow the live room map. */
class DaylightBinding {
  readonly probes = slot(3)
  readonly node = texture(packedTexture(1, 1))
  private readonly width = uniform(1, 'int')
  private readonly offsets = {
    index: uniform(0, 'int'),
    levels: uniform(0, 'int'),
    rooms: uniform(0, 'int'),
    probes: uniform(0, 'int'),
  }
  private readonly slices: {
    source: { value: Table }
    offset: UniformNode<'int', number>
    previous?: Table
    version: number
  }[]

  constructor(lut: DaylightLut) {
    disableTextureMatrix(this.node)
    this.width.onRenderUpdate(() => {
      this.sync()
      return this.width.value
    })
    this.slices = [
      { source: lut.index, offset: this.offsets.index, version: 0 },
      { source: lut.levels, offset: this.offsets.levels, version: 0 },
      { source: lut.rooms, offset: this.offsets.rooms, version: 0 },
      { source: this.probes, offset: this.offsets.probes, version: 0 },
    ]
    this.sync()
  }

  /** Once per render, before bindings upload. Only repack slices that changed or moved. */
  sync() {
    const slices = this.slices
    let size = 0
    for (let i = 0; i < slices.length; i++) size += slices[i]!.source.value.image.data.length
    // A renderer may publish probes before the first room map arrives. Avoid
    // stacking all of those headers under the initial one-texel-wide index.
    const width = Math.max(slices[0]!.source.value.image.width, Math.ceil(Math.sqrt(size / 4)))
    const height = Math.ceil(size / (4 * width))
    let map = this.node.value as DataTexture
    const resize = width !== this.width.value || height !== map.image.height
    if (resize) {
      map.dispose()
      this.width.value = width
      this.node.value = map = packedTexture(width, height)
    }
    let dirty = false
    let base = 0
    for (let i = 0; i < slices.length; i++) {
      const slice = slices[i]!
      const table = slice.source.value
      if (
        resize ||
        table !== slice.previous ||
        table.version !== slice.version ||
        slice.offset.value !== base / 4
      ) {
        map.image.data!.set(table.image.data, base)
        slice.offset.value = base / 4
        slice.previous = table
        slice.version = table.version
        dirty = true
      }
      base += table.image.data.length
    }
    if (dirty) map.needsUpdate = true
  }

  load(slice: Slice, index: Node<'int'>) {
    const k = slice === 'index' ? index : index.add(this.offsets[slice])
    const texel = this.node.load(ivec2(k.mod(this.width), k.div(this.width)))
    disableTextureMatrix(texel)
    return texel
  }
}

export class DaylightLut {
  readonly index = slot(1)
  readonly levels = slot(2)
  readonly rooms = slot(1)
  private bindings = new WeakMap<object, DaylightBinding>()
  private readonly live = new Set<WeakRef<DaylightBinding>>()

  forRenderer(renderer: object) {
    let binding = this.bindings.get(renderer)
    if (!binding) {
      binding = new DaylightBinding(this)
      this.bindings.set(renderer, binding)
      for (const ref of this.live) if (!ref.deref()) this.live.delete(ref)
      this.live.add(new WeakRef(binding))
    }
    return binding
  }

  // Room contexts are built before their renderer is known. Resolve at TSL setup,
  // so every texel fetch (including probes) uses the same base TextureNode.
  private reader(slice: Slice) {
    return Fn(([i]: [Node<'int'>], builder: NodeBuilder) =>
      this.forRenderer(builder.renderer).load(slice, int(i)),
    )
  }

  readonly indexTexel = this.reader('index')
  readonly levelTexel = this.reader('levels')
  readonly roomTexel = this.reader('rooms')

  dispose() {
    for (const ref of this.live) ref.deref()?.node.value.dispose()
    this.live.clear()
    this.bindings = new WeakMap()
  }
}
