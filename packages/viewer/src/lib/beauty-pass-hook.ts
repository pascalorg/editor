// One record per pass. Nested renders swap the active reference and restore it in finally.
export type BeautyRenderHook<Hook extends object = object> = {
  hook: Hook | null
  scene: object
  camera: object
  target: object
  previous: Hook | null
  trackProjected?: (mesh: object) => void
}

let active: BeautyRenderHook | null = null

export function setActiveBeautyRenderHook(next: BeautyRenderHook | null) {
  const outer = active
  active = next
  return outer
}

export function projectedBeautyTracker() {
  return active?.trackProjected
}

export function isActiveBeautyRenderHook(
  hook: object | null,
  scene: object,
  camera: object,
  target: object | null,
  drawGuard: object | null,
) {
  return (
    active !== null &&
    active.hook === hook &&
    active.scene === scene &&
    active.camera === camera &&
    active.target === target &&
    // Three's RTTNode resets the hook to null before drawing its nested producers.
    (active.previous === null || active.previous === drawGuard)
  )
}
