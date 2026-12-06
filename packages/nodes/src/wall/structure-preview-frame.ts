type WallLine = { start: [number, number]; end: [number, number] }

/** Coalesce surface work, retaining the exact pointer proposal for the eventual commit. */
export function createStructurePreviewFrame<T>(
  initial: WallLine,
  publish: (value: T) => void,
  requestFrame = requestAnimationFrame,
  cancelFrame = cancelAnimationFrame,
) {
  let last = initial
  let pending: { line: WallLine; value: T; step: number; force: boolean } | null = null
  let frame: number | null = null
  return {
    schedule(line: WallLine, value: T, step: number, force = false) {
      pending = { line, value, step, force: force || pending?.force === true }
      if (frame !== null) return
      frame = requestFrame(() => {
        frame = null
        const next = pending
        pending = null
        if (!next) return
        const distance = Math.max(
          Math.hypot(next.line.start[0] - last.start[0], next.line.start[1] - last.start[1]),
          Math.hypot(next.line.end[0] - last.end[0], next.line.end[1] - last.end[1]),
        )
        if (!next.force && distance + 1e-9 < Math.max(next.step, 1e-6)) return
        last = next.line
        publish(next.value)
      })
    },
    cancel() {
      if (frame !== null) cancelFrame(frame)
      frame = null
      pending = null
    },
  }
}
