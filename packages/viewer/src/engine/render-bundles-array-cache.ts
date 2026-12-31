import type { WebGPURenderer } from 'three/webgpu'
import { isSupportedThreeRevision } from '../lib/three-internals'
import type { ArrayBinding, Backend, ReplayRenderer } from './render-bundles-types'

export function renderArray(binding: ArrayBinding) {
  return (
    binding.isNodeUniformBuffer &&
    binding.nodeUniform?.isArrayBufferNode &&
    binding.nodeUniform.updateType === 'render' &&
    !binding.updateRanges.length
  )
}

// r187 reports every UniformArray update as dirty. Compare the packed light table
// once per render and remember which GPU buffers received it across passes.
export function installRenderArrayCache(renderer: WebGPURenderer) {
  const backend = renderer.backend as unknown as Backend
  if (!isSupportedThreeRevision('render-array-cache') || !backend?.updateBinding || !backend.get)
    return
  const original = backend.updateBinding
  const owned = Object.hasOwn(backend, 'updateBinding')
  const sources = new WeakMap<
    Float32Array,
    { words: Uint32Array; image: Uint32Array; call: number }
  >()
  const uploads = new WeakMap<object, Uint32Array>()
  const update = function (this: Backend, binding: ArrayBinding) {
    if (!binding.isNodeUniformBuffer) return original.call(this, binding)
    const target = this.get(binding).buffer
    if (!target) return original.call(this, binding)
    const call = renderer.info.calls
    const data = binding.buffer
    if (
      !renderArray(binding) ||
      !(data instanceof Float32Array) ||
      call === undefined ||
      (renderer as unknown as ReplayRenderer)._nodes?.nodeFrame?.renderId !== call
    ) {
      if (data instanceof Float32Array) sources.delete(data)
      uploads.delete(target)
      return original.call(this, binding)
    }
    let source = sources.get(data)
    if (!source) {
      const words = new Uint32Array(data.buffer, data.byteOffset, data.length)
      source = { words, image: words.slice(), call }
      sources.set(data, source)
    } else if (source.call !== call) {
      source.call = call
      const { words, image } = source
      for (let i = 0; i < words.length; i++) {
        if (words[i] === image[i]) continue
        source.image = words.slice()
        break
      }
    }
    if (uploads.get(target) === source.image) return
    original.call(this, binding)
    uploads.set(target, source.image)
  }
  backend.updateBinding = update
  return () => {
    if (backend.updateBinding !== update) return
    if (owned) backend.updateBinding = original
    else delete (backend as Partial<Backend>).updateBinding
  }
}
