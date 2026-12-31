import { type encodeVisualLods, tierCaps } from './visual-lod-encode'

type OverCap = { measured: number; limit: number }
type LodCaps = { triangles?: OverCap; bytes?: OverCap }

/** A tier the script's own `buildLod` made and the pipeline did not keep. */
export type LodRejectedDiagnostic = LodCaps & {
  severity: 'warning'
  code: 'lod_proxy_rejected'
  tier: 1 | 2
  message: string
}

/** Why an authored tier is not kept: the caps it is over, or what else is wrong with it. */
export class LodRejection extends Error {
  readonly caps: LodCaps
  constructor(why: string | LodCaps) {
    const caps = typeof why === 'string' ? {} : why
    const over = Object.entries(caps).map(
      ([unit, { measured, limit }]) => `${measured} ${unit}, over the ${limit} allowed`,
    )
    super(typeof why === 'string' ? why : `it has ${over.join(' and ')}`)
    this.caps = caps
  }
}

export type EncodedLods = Awaited<ReturnType<typeof encodeVisualLods>>

/** What the encoder found wrong with an authored tier, which it tries before any automatic one. */
export function encoderRejection(tier: 1 | 2, { lods: { lod0 }, rejections }: EncodedLods) {
  const level = tier === 1 ? 'mid' : 'far'
  const mine = rejections.filter((entry) => entry.level === level)
  const [first] = mine
  if (!first) return
  if (first.reason === 'ineligible')
    return new LodRejection(
      `LOD0 draws only ${lod0.drawnTriangles} triangles and needs no mid tier`,
    )
  const { cost } = first
  if (!cost) return new LodRejection(`it could not be encoded (${first.reason})`)
  const reasons = new Set(mine.filter((entry) => entry.cost === cost).map(({ reason }) => reason))
  const limits = tierCaps(level, lod0)
  const caps: LodCaps = {
    ...(reasons.has('triangle') && {
      triangles: { measured: cost.drawnTriangles, limit: Math.floor(limits.triangles) },
    }),
    ...(reasons.has('byte') && {
      bytes: { measured: cost.storedBytes, limit: Math.floor(limits.bytes) },
    }),
  }
  if (caps.triangles || caps.bytes) return new LodRejection(caps)
  return new LodRejection(
    reasons.has('group')
      ? `it takes ${cost.drawGroups} draw groups, over the ${tier === 1 ? lod0.drawGroups : 1} allowed`
      : 'it draws nothing',
  )
}
