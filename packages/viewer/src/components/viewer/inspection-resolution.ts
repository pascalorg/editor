// The post stack allocates multiple targets at this resolution. Keep the normal
// tier on large screens and spend spare pixels on small inspection panes.
export function inspectionDpr(cap: number, width: number, height: number) {
  if (width <= 0 || height <= 0) return cap
  return Math.max(cap, Math.min(2, Math.sqrt(3_000_000 / (width * height))))
}
