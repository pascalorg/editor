/** Serializable facts shared by the compiler and mounted part providers. */
export type PartRange = Readonly<{ start: number; count: number; materialIndex?: number }>
export type StaticPartDescriptor = Readonly<{
  elements: number
  drawRange?: PartRange
  /** Omit for a single material. Three ignores groups in that case. */
  groups?: readonly PartRange[]
  materials: readonly (
    | Readonly<{
        key: string
        visible?: boolean
        transparent?: boolean
        backdrop?: boolean
        unsupported?: boolean
      }>
    | undefined
  )[]
  /** A linked copy can keep sorted groups on its own physical mesh. Whole-mesh callers cannot. */
  splitSorted?: boolean
  animated?: boolean
  deforming?: boolean
  clipped?: boolean
  callbacks?: boolean
  interactive?: boolean
  castShadow?: boolean
  room?: string
}>

export type Admission =
  | {
      owner: 'live'
      reason: 'motion' | 'clip' | 'callbacks' | 'interaction' | 'range' | 'material' | 'sorted'
    }
  | {
      owner: 'static'
      passMask: number
      ranges: readonly Required<PartRange>[]
      residual?: readonly Required<PartRange>[]
    }

export const BEAUTY_PASS = 1
export const SHADOW_PASS = 2

/** All drawn triangles must have exactly one owner before an entire source can be hidden. */
export function classifyStaticPart(part: StaticPartDescriptor): Admission {
  if (part.animated || part.deforming) return { owner: 'live', reason: 'motion' }
  if (part.clipped) return { owner: 'live', reason: 'clip' }
  if (part.callbacks) return { owner: 'live', reason: 'callbacks' }
  if (part.interactive) return { owner: 'live', reason: 'interaction' }
  const invalid = { owner: 'live', reason: 'range' } as const
  const { elements, drawRange = { start: 0, count: elements } } = part
  if (!Number.isSafeInteger(elements) || elements < 3 || !validRange(drawRange, true))
    return invalid
  const end = Math.min(elements, drawRange.start + drawRange.count)
  const ranges: Required<PartRange>[] = []
  for (const group of part.groups ?? [{ start: 0, count: elements }]) {
    if (!validRange(group, false) || group.start + group.count > elements) return invalid
    const start = Math.max(group.start, drawRange.start)
    const count = Math.min(group.start + group.count, end) - start
    if (count <= 0) continue
    const materialIndex = group.materialIndex ?? 0
    const material = part.materials[materialIndex]
    if (!material?.key || material.visible === false || material.unsupported)
      return { owner: 'live', reason: 'material' }
    if (!part.splitSorted && (material.transparent || material.backdrop))
      return { owner: 'live', reason: 'sorted' }
    ranges.push({ start, count, materialIndex })
  }
  if (!ranges.length) return invalid
  ranges.sort((a, b) => a.start - b.start)
  let previousEnd = 0
  for (const range of ranges) {
    if (range.start < previousEnd || range.count % 3) return invalid
    previousEnd = range.start + range.count
  }
  const passMask = BEAUTY_PASS | (part.castShadow ? SHADOW_PASS : 0)
  if (part.splitSorted) {
    // Validate the entire partition before removing any ranges, including overlaps with glass.
    const opaque: typeof ranges = []
    const residual: typeof ranges = []
    for (const range of ranges) {
      const material = part.materials[range.materialIndex]!
      if (material.transparent || material.backdrop) residual.push(range)
      else opaque.push(range)
    }
    if (!opaque.length) return { owner: 'live', reason: 'sorted' }
    if (residual.length) return { owner: 'static', passMask, ranges: opaque, residual }
  }
  return { owner: 'static', passMask, ranges }
}

function validRange({ start, count }: PartRange, open: boolean) {
  return (
    Number.isSafeInteger(start) &&
    start >= 0 &&
    start % 3 === 0 &&
    ((open && count === Infinity) || (Number.isSafeInteger(count) && count >= 0 && count % 3 === 0))
  )
}
