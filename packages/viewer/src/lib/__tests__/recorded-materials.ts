import {
  type BufferGeometry,
  Matrix3,
  Mesh,
  PerspectiveCamera,
  RenderTarget,
  Scene,
  type Texture,
  Vector4,
} from 'three'
import type { MeshStandardNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { createRecordedRenderer } from '../../engine/__tests__/gpu-recorder'

type Any = Record<string, any>
type Size = { width: number; height: number }

// Three looks for one behind each texture that another test file has built for WebGL. Bun has none.
globalThis.ImageBitmap ??= class {} as unknown as typeof ImageBitmap

/** Three records its mipmap passes in bundles, which the recorded device leaves out. */
export function recordMipmaps(device: Any): () => number {
  let levels = 0
  device.createRenderBundleEncoder = () => {
    levels++
    return { setPipeline() {}, setBindGroup() {}, draw() {}, finish: () => ({}) }
  }
  const { createCommandEncoder } = device
  device.createCommandEncoder = () => {
    const encoder = createCommandEncoder()
    const { beginRenderPass } = encoder
    encoder.beginRenderPass = (descriptor: Any) =>
      Object.assign(beginRenderPass(descriptor), { executeBundles() {} })
    return encoder
  }
  return () => levels
}

/**
 * Three's own renderer drawing one mesh per material, on a device that lists the image textures
 * alive on it. `size` tells those from the attachments.
 */
export async function drawMaterials(
  materials: MeshStandardNodeMaterial[],
  geometry: BufferGeometry,
  size: Size,
  prepare?: (renderer: WebGPURenderer) => void,
) {
  const { gpu, renderer } = await createRecordedRenderer()
  prepare?.(renderer)
  const mipLevels = recordMipmaps(gpu.device)
  const live = new Set<Any>()
  let created = 0
  const { createTexture } = gpu.device
  gpu.device.createTexture = (descriptor: Any) => {
    const texture = createTexture(descriptor)
    if (descriptor.size.width !== size.width || descriptor.size.height !== size.height)
      return texture
    created++
    live.add(texture)
    const { destroy } = texture
    texture.destroy = () => {
      live.delete(texture)
      destroy()
    }
    return texture
  }
  const internal = renderer as unknown as Any
  const draws = new Map<object, Any>()
  const { updateForRender } = internal._bindings
  internal._bindings.updateForRender = function (draw: Any) {
    updateForRender.call(this, draw)
    draws.set(draw.object, draw)
  }

  const scene = new Scene()
  const camera = new PerspectiveCamera()
  camera.position.z = 5
  const target = new RenderTarget(16, 16)
  const meshes = materials.map((material) => new Mesh(geometry, material))
  for (const mesh of meshes) scene.add(mesh)
  let copies = 0
  let submitted: string[] = []
  const take = () => {
    const { calls, submissions } = gpu.take()
    copies += calls.copyExternalImageToTexture ?? 0
    return submissions.flat()
  }
  const render = () => {
    renderer.setRenderTarget(target)
    renderer.render(scene, camera)
    submitted = take()
  }
  render()

  /**
   * Read back from the uniform buffer of the mesh. Draws of one program share their uniform nodes,
   * whose value is the one of the last draw.
   */
  const uniforms = (mesh: Mesh, floats: (value: unknown) => number[] | null) =>
    (
      draws
        .get(mesh)!
        .getBindings()
        .flatMap((group: Any) => group.bindings) as Any[]
    ).flatMap((binding) =>
      ((binding.uniforms ?? []) as Any[]).flatMap((entry) => {
        const at = floats(entry.getValue())
        return at ? [at.map((n) => (binding.buffer[entry.offset + n] as number) + 0)] : []
      }),
    )

  return {
    renderer,
    scene,
    meshes,
    render,
    live,
    /** GPU textures created, images copied into them, and mip levels drawn, so far. */
    uploads() {
      take()
      return { created, copies, mipLevels: mipLevels() }
    },
    /** The last frame, with the content of everything that its draws read. */
    submitted: () => submitted.join('\n'),
    gpuTexture: (texture: Texture) => internal.backend.get(texture).texture,
    pipelineOf: (mesh: Mesh) => internal.backend.get(draws.get(mesh)!.pipeline).pipeline,
    fragmentOf: (mesh: Mesh) => draws.get(mesh)!.getNodeBuilderState().fragmentShader as string,
    /** Column-major, without the padding of WGSL. */
    mat3sOf: (mesh: Mesh) =>
      uniforms(mesh, (value) =>
        value instanceof Matrix3 ? [0, 1, 2, 4, 5, 6, 8, 9, 10] : null,
      ).map((elements) => new Matrix3().fromArray(elements)),
    vec4sOf: (mesh: Mesh) =>
      uniforms(mesh, (value) => (value instanceof Vector4 ? [0, 1, 2, 3] : null)),
  }
}
