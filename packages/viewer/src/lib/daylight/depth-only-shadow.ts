import { type LightShadow, RenderTarget, Texture } from 'three'
import type { NodeBuilder, ShadowNode } from 'three/webgpu'

/** A shadow map with a depth texture and no colour attachment. */
export class DepthOnlyShadowMap extends RenderTarget {
  /**
   * Not in `textures`, so it is neither attached nor allocated. three and our own passes tell
   * render targets apart by the name and kind of this texture.
   */
  private readonly label = new Texture()

  constructor(width?: number, height?: number) {
    super(width, height, { count: 0 })
  }

  override get texture() {
    return this.label
  }

  override set texture(_: Texture) {}

  override setSize(width: number, height: number, depth?: number) {
    // Without a colour texture r187 allocates by the size of the depth texture, which its own
    // setSize leaves as it was.
    if (this.depthTexture) Object.assign(this.depthTexture.image, { width, height })
    super.setSize(width, height, depth)
  }
}

// Present at runtime but absent from @types/three.
type TargetBuilder = NodeBuilder & {
  renderer: { shadowMap: { transmitted?: boolean } }
  createRenderTarget(width: number, height: number): RenderTarget
}
type TargetNode = {
  setupRenderTarget(shadow: LightShadow, builder: TargetBuilder): object
}

/**
 * Makes a shadow node draw into a {@link DepthOnlyShadowMap}. three's filters read the depth of a
 * shadow map. Only `renderer.shadowMap.transmitted` samples its colour, four bytes for each texel.
 */
export function drawDepthOnly(node: ShadowNode) {
  const target = node as unknown as TargetNode
  const setup = target.setupRenderTarget
  target.setupRenderTarget = function (shadow, builder) {
    if (builder.renderer.shadowMap.transmitted) return setup.call(this, shadow, builder)
    const createRenderTarget = (width: number, height: number) =>
      new DepthOnlyShadowMap(width, height)
    return setup.call(this, shadow, Object.assign(Object.create(builder), { createRenderTarget }))
  }
}
