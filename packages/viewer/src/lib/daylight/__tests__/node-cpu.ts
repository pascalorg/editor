import {
  Color,
  DataTexture,
  Matrix4,
  OrthographicCamera,
  RGFormat,
  Scene,
  type Texture,
  UnsignedByteType,
  Vector2,
  Vector3,
  Vector4,
} from 'three'
import { Fn, float, vec3, vec4 } from 'three/tsl'
import { type Node, NodeMaterial, QuadMesh, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu'
import { type CpuTexture, compileWgsl } from './wgsl-cpu'

type Input = 'float' | 'vec3'
type Builder = WGSLNodeBuilder & {
  scene: Scene
  camera: OrthographicCamera
  build(): void
  fragmentShader: string
  uniforms: { fragment: { name: string; node: { value: unknown; nodeType?: string | null } }[] }
}

/** Fragment stage of `node` as three.js emits it. */
export function buildFragment(node: Node<'vec4'>, reversedDepthBuffer = false): Builder {
  const canvas = { width: 8, height: 8, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas, reversedDepthBuffer })
  renderer.hasFeature = () => false
  renderer.hasCompatibility = () => true
  Object.assign(renderer.backend, { renderer })
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const material = new NodeMaterial()
  material.fragmentNode = node
  const builder = new WGSLNodeBuilder(new QuadMesh(material), renderer) as Builder
  builder.scene = new Scene()
  builder.camera = new OrthographicCamera()
  builder.build()
  // Three shares it between all shaders, and it is still that of the last picture any test drew.
  for (const { name, node } of builder.uniforms.fragment)
    if (name === 'cameraViewMatrix') node.value = builder.camera.matrixWorldInverse
  return builder
}

const shortTypes = (source: string) => source.replace(/(vec[234]|mat[34]x[34])<([fi])32>/g, '$1$2')

/** Writes the values the uniforms hold now into the source. */
function bindUniforms(source: string, uniforms: Builder['uniforms']) {
  return source.replace(/\b(?:object|render)\.(\w+)/g, (_, name) => {
    const { value, nodeType } =
      uniforms.fragment.find((uniform) => uniform.name === name)?.node ?? {}
    if (typeof value === 'number')
      return nodeType === 'float' && Number.isInteger(value) ? `(${value}.0)` : `(${value})`
    if (typeof value === 'boolean') return String(value)
    if (value instanceof Color) return `vec3f(${value.toArray()})`
    if (value instanceof Vector2) return `vec2f(${value.toArray()})`
    if (value instanceof Vector3) return `vec3f(${value.toArray()})`
    if (value instanceof Vector4) return `vec4f(${value.toArray()})`
    if (value instanceof Matrix4) {
      const column = (i: number) => `vec4f(${value.elements.slice(i * 4, i * 4 + 4)})`
      return `mat4x4f(${[0, 1, 2, 3].map(column)})`
    }
    throw new Error(`No CPU value for uniform ${name} (${value?.constructor.name})`)
  })
}

/** What `textureLoad` reads of a table: four floats a texel, or two bytes, which are normalized. */
function texels({ image, format, type }: DataTexture) {
  const { data, width } = image as { data: ArrayLike<number>; width: number }
  const channels = format === RGFormat ? 2 : 4
  const unit = type === UnsignedByteType ? 255 : 1
  return ([x, y]: number[]) =>
    [0, 1, 2, 3].map((i) => {
      if (i < channels) return data[(y! * width + x!) * channels + i]! / unit
      return i === 3 ? 1 : 0
    })
}

/**
 * Runs `body` on the CPU from the WGSL three.js emits for it, with the values its uniforms hold at
 * each call. Of textures it may only load texels of a `DataTexture`, and it may not read what only a
 * fragment has (screen, varyings). What it leaves out behind a condition may do all of that.
 */
export function cpuNode<const I extends Record<string, Input>>(
  inputs: I,
  body: (args: { [K in keyof I]: Node<I[K]> }) => Node<'vec3'>,
): (args: { [K in keyof I]: I[K] extends 'float' ? number : number[] }) => number[] {
  const names = Object.keys(inputs)
  const probe = Fn((args: unknown) => body(args as never)).setLayout({
    name: 'probe',
    type: 'vec3',
    inputs: names.map((name) => ({ name, type: inputs[name]! })),
  }) as unknown as (...args: Node[]) => Node<'vec3'>
  const sample = names.map((name) => (inputs[name] === 'float' ? float(0) : vec3(0)))
  const { fragmentShader, uniforms } = buildFragment(vec4(probe(...sample), 1))
  const source = shortTypes(
    fragmentShader.slice(fragmentShader.indexOf('// codes'), fragmentShader.indexOf('@fragment')),
  )
  return (args) => {
    const textures: Record<string, CpuTexture> = {}
    for (const { name, node } of uniforms.fragment) {
      if (!(node.value instanceof DataTexture)) continue
      textures[name] = { load: texels(node.value) }
    }
    const bound = bindUniforms(source, uniforms)
    // A helper the CPU runner cannot read is left out: only calling it would fail.
    const functions = bound.split(/^(?=fn )/m).filter((code) => code.startsWith('fn '))
    const readable = functions.filter((code) => {
      try {
        return Boolean(compileWgsl(code, textures))
      } catch (error) {
        if (code.startsWith('fn probe')) throw error
        return false
      }
    })
    return compileWgsl(readable.join('\n'), textures).probe!(...names.map((name) => args[name]))
  }
}

/**
 * Runs a full-screen pass of `size` pixels on the CPU: the whole fragment stage three.js emits for
 * `node`, at the pixel asked for. It may load texels of the `textures` given, and sample those that
 * have a `sample`.
 */
export function cpuPass(
  node: Node<'vec4'>,
  size: [number, number],
  textures: Map<Texture, CpuTexture>,
  reversedDepthBuffer = false,
): (x: number, y: number) => number[] {
  const { fragmentShader, uniforms } = buildFragment(node, reversedDepthBuffer)
  const [header, main] = fragmentShader.split('@fragment') as [string, string]
  const locals = [...header.matchAll(/^var<private> (nodeVar\d+ : .+;)$/gm)].map(
    ([, declaration]) => `var ${declaration}`,
  )
  const entry = main
    .replace(/fn main\([\s\S]*?\) -> OutputStruct \{/, (signature) => {
      if (/varying/.test(signature)) throw new Error('cpuPass: the fragment reads a varying')
      return `fn main(fragCoord : vec4<f32>) -> vec4<f32> { ${locals.join(' ')}`
    })
    .replace(/output\.color = ([^;]+);\s*return output;/, 'return $1;')
  // The screen size is the only `render` uniform a pass like this reads. The renderer sets it.
  for (const { node } of uniforms.fragment)
    if (node.value instanceof Vector2) node.value.set(...size)
  const source = bindUniforms(
    shortTypes(header.slice(header.indexOf('// codes')) + entry),
    uniforms,
  )
  const bound: Record<string, CpuTexture> = {}
  for (const { name, node } of uniforms.fragment) {
    const texture = textures.get(node.value as Texture)
    if (texture) Object.assign(bound, { [name]: texture, [`${name}_sampler`]: {} })
  }
  const run = compileWgsl(source, bound).main!
  return (x, y) => run([x + 0.5, y + 0.5, 0, 1])
}

/**
 * Runs the whole fragment stage of `node` on the CPU for a surface at a world position, facing a
 * world normal. Of textures it may load texels of a `DataTexture`; any other samples as `probe`.
 * It reads the room tables as they are now, as a frame does: run it again after they change. A
 * texture in `bound` reads as that says.
 */
export function cpuSurface(
  node: Node<'vec4'>,
  probe: number[] = [0, 0, 0, 0],
  bound?: Map<unknown, CpuTexture>,
): (position: number[], normal: number[]) => number[] {
  const { fragmentShader, uniforms } = buildFragment(node)
  const [header, main] = fragmentShader.split('@fragment') as [string, string]
  const locals = [...header.matchAll(/^var<private> (\w+ : .+;)$/gm)].map(([, v]) => `var ${v}`)
  const entry = main
    .replace(/fn main\([\s\S]*?\) -> OutputStruct \{/, () => {
      const inputs = 'v_positionWorld : vec3<f32>, facing : vec3<f32>'
      return `fn main(${inputs}) -> vec4<f32> { ${locals.join(' ')}`
    })
    .replace(/normalFlat = [^;]+;/, 'normalFlat = facing;')
    .replace(/normalWorld = [^;]+;/, 'normalWorld = facing;')
    .replace(/array<[^(]+>\(/g, 'array(')
    .replace(/output\.color = ([^;]+);\s*return output;/, 'return $1;')
  const source = shortTypes(header.slice(header.indexOf('// codes')) + entry)
  return (position, normal) => {
    const textures: Record<string, CpuTexture> = {}
    for (const { name, node } of uniforms.fragment) {
      textures[name] = {
        ...(node.value instanceof DataTexture && { load: texels(node.value) }),
        sample: () => probe,
        ...bound?.get(node.value),
      }
      textures[`${name}_sampler`] = {}
    }
    return compileWgsl(bindUniforms(source, uniforms), textures).main!(position, normal)
  }
}
