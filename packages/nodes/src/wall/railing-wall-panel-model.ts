import {
  getEffectiveNode,
  getRailingWallConfig,
  RAILING_GUARD_HEIGHT,
  RAILING_GUARD_HEIGHT_TALL,
  RAILING_STYLE_DEFAULTS,
  type RailingWallConfig,
  type RailingWallStyle,
  railingWallDefaults,
  type WallNode,
} from '@pascal-app/core'

/** The styles a 2x6 cap is laid over. */
export const RAILING_CAPPED_STYLES: ReadonlySet<RailingWallStyle> = new Set([
  'post-and-rail',
  'boards',
])

/** The guard heights offered at a click: 36 in (IRC R312.1.2) and 42 in (IBC 1015.3). */
export function railingHeightPreset(height: number): '36' | '42' | null {
  if (Math.abs(height - RAILING_GUARD_HEIGHT) < 1e-4) return '36'
  if (Math.abs(height - RAILING_GUARD_HEIGHT_TALL) < 1e-4) return '42'
  return null
}

/**
 * A wall turned into a railing: the railing it had, else the default one, as thick as its posts
 * and 36 in tall unless it already stands no taller than a 42 in guard, with no assembly.
 */
export function railingWallTypePatch(wall: WallNode): Partial<WallNode> {
  const defaults = railingWallDefaults()
  const railing = wall.railing ? getRailingWallConfig(wall) : defaults.railing
  return {
    ...defaults,
    railing,
    thickness: railing.postSize,
    height:
      wall.height !== undefined && wall.height <= RAILING_GUARD_HEIGHT_TALL + 1e-6
        ? wall.height
        : RAILING_GUARD_HEIGHT,
  }
}

/** A railing edit: its config with `patch` over it, and its thickness its posts'. */
export function getRailingWallUpdate(
  node: WallNode,
  patch: Partial<RailingWallConfig>,
): Pick<WallNode, 'railing' | 'thickness'> {
  const railing = { ...getRailingWallConfig(getEffectiveNode(node)), ...patch }
  return { railing, thickness: railing.postSize }
}

/** A style's members, picked with it (`RAILING_STYLE_DEFAULTS`). */
export function railingStylePatch(style: RailingWallStyle): Partial<RailingWallConfig> {
  return { ...RAILING_STYLE_DEFAULTS[style], style }
}
