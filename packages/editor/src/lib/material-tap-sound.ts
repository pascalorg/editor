import type { MaterialCategory } from '@pascal-app/core'
import { playSFX, type SFXName } from './sfx-player'

/**
 * The sound of tapping a material in the preview: one recorded voice per kind
 * of material, picked by category, so materials added to a category sound like
 * their neighbours. Played through the shared SFX player, so it follows the
 * editor's volume and mute settings like every other effect.
 */
const CATEGORY_TAP: Record<MaterialCategory, SFXName> = {
  wood: 'materialTapKnock',
  siding: 'materialTapKnock',
  colors: 'materialTapDrywall',
  wallpaper: 'materialTapDrywall',
  plastic: 'materialTapDrywall',
  other: 'materialTapDrywall',
  tile: 'materialTapClick',
  roofing: 'materialTapClick',
  stone: 'materialTapStone',
  brick: 'materialTapStone',
  concrete: 'materialTapStone',
  metal: 'materialTapRing',
  glass: 'materialTapPing',
  fabric: 'materialTapThud',
  carpet: 'materialTapThud',
  ground: 'materialTapThud',
  leather: 'materialTapScuff',
}

/** Plays the tap for a material of `category`. */
export function playMaterialTap(category: MaterialCategory) {
  playSFX(CATEGORY_TAP[category] ?? 'materialTapDrywall')
}
