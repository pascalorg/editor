import { dot, Fn, float, If, int, mix, screenUV, smoothstep, texture, vec2, vec3 } from 'three/tsl'
import type { Node, TextureNode } from 'three/webgpu'

type Rgb = Node<'vec3'>

/** Five-tap RCAS on the presentation quad. The centre has already been resolved
 * and converted to display space. Offset taps share its texture and sampler. */
export function rcasSharpen(
  center: Rgb,
  source: TextureNode,
  texelSize: Node<'vec2'>,
  strength: Node<'float'>,
  toDisplay: (rgb: Rgb) => Rgb = (rgb) => rgb,
  edgeStrength?: Node<'float'>,
) {
  return Fn(() => {
    const result = center.toVar()
    // Exact bypass, including out-of-range values. Explicit LOD is safe inside
    // the non-uniform geometry mask and never needs derivatives or extra mips.
    const enabled = strength.greaterThan(0)
    If(edgeStrength ? enabled.or(edgeStrength.greaterThan(0)) : enabled, () => {
      // PassTextureNode.clone() in r187 drops UVs. Supply UV and LOD together.
      const tap = (delta: Node<'vec2'>) =>
        toDisplay(texture(source, screenUV.add(delta), int(0)).rgb).toVar()
      const a = tap(vec2(0, texelSize.y))
      const b = tap(vec2(0, texelSize.y.negate()))
      const c = tap(vec2(texelSize.x, 0))
      const d = tap(vec2(texelSize.x.negate(), 0))
      const min4 = a.min(b).min(c.min(d))
      const max4 = a.max(b).max(c.max(d))

      const luma = (rgb: Rgb) => dot(rgb, vec3(0.2126, 0.7152, 0.0722))
      const mid = luma(result).toVar()
      const up = luma(a)
      const down = luma(b)
      const right = luma(c)
      const left = luma(d)
      const hi = mid.max(up.max(down)).max(right.max(left))
      const lo = mid.min(up.min(down)).min(right.min(left))
      const range = hi.sub(lo).toVar()
      const detail = smoothstep(float(0.08), float(0.2), range).oneMinus()

      // Largest safe negative lobe for all three channels. Keep a single weight
      // for hue stability and bound its magnitude so the divisor stays positive.
      const black = min4.div(max4.max(1e-5))
      const white = max4.oneMinus().div(min4.oneMinus().max(1e-5))
      const limit = black.min(white)
      const lobe = limit.r
        .min(limit.g)
        .min(limit.b)
        .clamp(0, 0.75)
        .mul(-0.25)
        .mul(strength.saturate())
        .mul(detail)
      const sum = a.add(b).add(c.add(d))
      const sharp = result.add(sum.mul(lobe)).div(lobe.mul(4).add(1))
      // Include the centre so an isolated specular highlight can never be dimmed.
      const bounded = sharp.clamp(min4.min(result), max4.max(result))
      if (edgeStrength) {
        // At a stair corner the centre disagrees with neighbours on BOTH axes.
        // Leave straight edges, linear ramps, low contrast grain and flat sky alone.
        const vertical = up.sub(mid).abs().max(down.sub(mid).abs())
        const horizontal = right.sub(mid).abs().max(left.sub(mid).abs())
        const corner = vertical.min(horizontal).div(range.max(1e-5))
        const residual = luma(sum.mul(0.25)).sub(mid).abs().div(range.max(1e-5))
        const coverage = smoothstep(float(0.19), float(0.48), range)
          .mul(smoothstep(float(0.08), float(0.45), corner))
          .mul(smoothstep(float(0.05), float(0.42), residual))
          .mul(edgeStrength)
        result.assign(mix(bounded, sum.mul(0.25), coverage))
      } else result.assign(bounded)
    })
    return result
  })()
}
