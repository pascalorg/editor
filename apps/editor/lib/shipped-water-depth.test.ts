import { expect, test } from 'bun:test'
import { viewportDepthTexture } from 'three/tsl'
import {
  CanvasTarget,
  DepthTexture,
  FloatType,
  type NodeFrame,
  RenderTarget,
  type Texture,
  UnsignedInt248Type,
  UnsignedIntType,
} from 'three/webgpu'

/**
 * Water in the shipped plugins reads the depth of the scene behind it. The viewer draws with a
 * reversed, floating-point depth buffer, and a copy into any other format is refused with an error
 * on every frame, leaving the water without depth. Patched in three and in Landscape (`patches/`).
 */
const pondCapture = () =>
  import(
    new URL('pond/scene-capture.ts', import.meta.resolve('@pascal-app/plugin-landscape')).href
  ) as Promise<{ pondDepthTexture: () => ReturnType<typeof viewportDepthTexture> }>

const captures = [
  ['pools', async () => viewportDepthTexture()],
  ['ponds', async () => (await pondCapture()).pondDepthTexture()],
] as const

const canvas = () => new CanvasTarget({ width: 64, height: 32 } as HTMLCanvasElement)

for (const [name, capture] of captures) {
  test(`${name} copy depth in the format the viewer draws it in`, async () => {
    const node = await capture()
    const copyFrom = (renderer: Record<string, unknown>, target: RenderTarget | null = null) => {
      let copied: Texture | undefined
      const canvasTarget = canvas()
      node.updateBefore({
        renderer: {
          getRenderTarget: () => target,
          getCanvasTarget: () => canvasTarget,
          copyFramebufferToTexture: (texture: Texture) => {
            copied = texture
          },
          ...renderer,
        },
      } as unknown as NodeFrame)
      return copied!.type
    }
    expect(copyFrom({ reversedDepthBuffer: true })).toBe(FloatType)
    expect(copyFrom({ reversedDepthBuffer: false })).toBe(UnsignedIntType)
    expect(copyFrom({ stencil: true })).toBe(UnsignedInt248Type)
    // A pass with a depth texture of its own decides the format itself.
    const pass = new RenderTarget(64, 32, { depthTexture: new DepthTexture(64, 32, FloatType) })
    expect(copyFrom({ reversedDepthBuffer: false }, pass)).toBe(FloatType)
  })
}
