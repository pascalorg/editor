import { ItemNode } from '../schema/nodes/item'

const ITEM_TYPE = ItemNode.shape.type.unwrap().value

/**
 * Library items whose ambient clip has always made a sound, from before an animation effect could
 * say so (`AnimationEffect.sound`): the catalog asset id, its clip, and the sound. A placed item
 * keeps the asset it was placed with, so one saved earlier would otherwise stay silent.
 */
const LEGACY_SOUNDS: Record<string, { clip: string; sound: 'hum' }> = {
  'ceiling-fan': { clip: 'On', sound: 'hum' },
}

/**
 * Gives a saved library item the sound its catalog entry now asks for. Only an item none of whose
 * clips names a sound yet, and only the clip the catalog names, so an authored or edited asset is
 * left as it is. Any other node is returned untouched.
 */
export function migrateItemAmbientSound<T>(node: T): T {
  const candidate = node as { type?: unknown; asset?: unknown } | null
  if (candidate?.type !== ITEM_TYPE) return node
  const asset = candidate.asset as
    | { id?: unknown; source?: unknown; interactive?: { effects?: unknown } }
    | undefined
  if (!asset || typeof asset.id !== 'string' || (asset.source ?? 'library') !== 'library') {
    return node
  }
  const legacy = LEGACY_SOUNDS[asset.id]
  const effects = asset.interactive?.effects
  if (!legacy || !Array.isArray(effects)) return node
  const animation = (effect: unknown): effect is Record<string, any> =>
    Boolean(effect) && (effect as { kind?: unknown }).kind === 'animation'
  if (effects.some((effect) => animation(effect) && effect.sound !== undefined)) return node
  let changed = false
  const next = effects.map((effect) => {
    if (!animation(effect) || effect.mode === 'open-close') return effect
    if (effect.clips?.on !== legacy.clip && effect.clips?.loop !== legacy.clip) return effect
    changed = true
    return { ...effect, sound: legacy.sound }
  })
  if (!changed) return node
  return {
    ...(node as object),
    asset: { ...asset, interactive: { ...asset.interactive, effects: next } },
  } as T
}
