import { expect } from 'bun:test'
import { DirectionalLight, type Mesh, PerspectiveCamera, Scene } from 'three'
import { LightsNode, WebGPURenderer } from 'three/webgpu'

/** The WGSL fragment shader three builds for a mesh, with no device. */
export function compileFragmentWgsl(mesh: Mesh): string {
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  ;(renderer as unknown as { hasFeature: () => boolean }).hasFeature = () => false
  ;(
    renderer as unknown as { _bindings: { getSharedBindGroup: (g: unknown) => unknown } }
  )._bindings = { getSharedBindGroup: (g) => g }

  const scene = new Scene()
  const light = new DirectionalLight(0xffffff, 1)
  scene.add(light)
  scene.add(mesh)
  const builder = (
    renderer.backend as unknown as { createNodeBuilder: (o: Mesh, r: WebGPURenderer) => any }
  ).createNodeBuilder(mesh, renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = scene
  builder.lightsNode = new LightsNode().setLights([light])
  builder.build()
  return builder.fragmentShader as string
}

/**
 * Brace-stack accurate WGSL uniform-control-flow derivative checker: tracks exact `{` / `}`
 * nesting inside every `if (...)` block so nested loops/blocks never reset `if` depth early.
 */
export function assertNoDerivsInIf(frag: string) {
  let braceDepth = 0
  const ifBraceStack: number[] = []
  let pendingIf = false
  for (const rawLine of frag.split('\n')) {
    const line = rawLine.replace(/\/\/.*$/, '')
    if (/\bif\s*\(/.test(line)) {
      pendingIf = true
    }
    if (ifBraceStack.length > 0) {
      expect(line).not.toMatch(/\b(dpdx|dpdy|fwidth)\b/)
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '{') {
        braceDepth++
        if (pendingIf) {
          ifBraceStack.push(braceDepth)
          pendingIf = false
        }
      } else if (ch === '}') {
        if (ifBraceStack.length > 0 && ifBraceStack[ifBraceStack.length - 1] === braceDepth) {
          ifBraceStack.pop()
        }
        braceDepth = Math.max(0, braceDepth - 1)
      }
    }
  }
}
