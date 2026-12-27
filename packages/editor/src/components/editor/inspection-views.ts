import { Vector3 } from 'three'

// Keep the shell for orientation until drilling into a specific system member.
export function inspectedService<T extends string>(
  mode: string,
  members: readonly T[] | undefined,
  selection: readonly T[] | null,
): T | undefined {
  const id = selection?.length === 1 ? selection[0] : undefined
  return mode === 'X-ray' && id && members?.includes(id) ? id : undefined
}

type HorizontalBounds = { left: number; right: number }

/** Fit a part inside the wider free side of the movable inspector. */
export function inspectionFraming(
  diagonal: number,
  stage?: HorizontalBounds,
  panel?: HorizontalBounds,
) {
  const width = Math.max(1.3, diagonal * 1.8)
  const full = { width, offset: 0 }
  if (!panel || !stage || panel.right <= panel.left || stage.right <= stage.left) return full
  const span = stage.right - stage.left
  const before = (panel.left - stage.left) / span
  const after = (stage.right - panel.right) / span
  const free = Math.max(before, after)
  // No usable side in a mobile sheet or overlaid dialog.
  if (free < 0.45 || free >= 1) return full
  const fit = Math.max(width, (diagonal * 1.22) / free)
  return { width: fit, offset: ((before >= after ? 1 : -1) * (1 - free) * fit) / 2 }
}

// Wall devices mount along local +Y. The item adapter instead turns +Z
// outwards, then applies a catalog yaw which must be undone to face the wall.
export function inspectionWallDirection(catalogYaw?: number) {
  if (catalogYaw === undefined) return new Vector3(0.23, 1, 0)
  const yaw = 0.23 - catalogYaw
  return new Vector3(Math.sin(yaw), 0, Math.cos(yaw))
}

export function inspectionMask<T>(search: T[] | null, focus: T[] | undefined, preset: T[]) {
  if (search !== null) return search
  if (focus?.length) return focus
  return preset.length ? preset : null
}
