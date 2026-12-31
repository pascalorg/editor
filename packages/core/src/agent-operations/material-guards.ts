import type { Guard } from '../agent-tools/acknowledge'
import { refuse } from '../agent-tools/refusal'
import { hardClassOnSoftSlot } from '../lib/material-class'
import { MATERIAL_CATALOG } from '../material-library'
import type { AnyNode, MaterialClass, SceneMaterial } from '../schema'
import { type NativeMaterialInput, scalarsOverMaps } from './scene-materials'
import { labelOf } from './site-places'

type Materials = Readonly<Record<string, SceneMaterial>>

const CLASS_WORDS: Record<MaterialClass, string> = {
  textile: 'a fabric',
  leather: 'a leather',
  wood: 'a wood',
  stone: 'a stone',
  ceramic: 'a tile',
  masonry: 'a masonry finish',
  metal: 'a metal',
  glass: 'a glass',
  ceiling: 'a ceiling finish',
  cladding: 'a cladding',
  roofing: 'a roofing',
  ground: 'a ground cover',
  paint: 'a paint',
}

/** A piece's name and slots, as the class guard and the scene check read them. */
export function pieceSlots(node: AnyNode): { piece: string; slots: Record<string, string> } {
  const { name, asset, slots } = node as {
    name?: string
    asset?: { name?: string }
    slots?: Record<string, string>
  }
  return { piece: [name, asset?.name].filter(Boolean).join(' '), slots: slots ?? {} }
}

/**
 * Refuses a hard finish written on a cloth or padded slot (a ceiling coffer on a cushion). Only
 * what this edit changes is held to it, so an older scene's slot never blocks another edit.
 */
export function guardSoftSlots(
  before: AnyNode,
  slots: Readonly<Record<string, unknown>>,
  { materials, acknowledge }: { materials?: Materials; acknowledge?: readonly Guard[] } = {},
): void {
  if (acknowledge?.includes('material_class_mismatch')) return
  const { piece, slots: held } = pieceSlots(before)
  for (const [slot, ref] of Object.entries(slots)) {
    if (typeof ref !== 'string' || held[slot] === ref) continue
    const found = hardClassOnSoftSlot(slot, piece, ref, materials)
    if (!found) continue
    const fabrics = MATERIAL_CATALOG.filter((entry) => entry.category === 'fabric')
      .slice(0, 3)
      .map((entry) => `library:${entry.id} (${entry.label})`)
    refuse(
      'material_class_mismatch',
      `${labelOf(before, before.id)}: ${slot} is cloth or padding and ${ref} is ${CLASS_WORDS[found]}. Give a fabric or a leather, such as ${fabrics.join(', ')}. If the material is one and its name misleads, paint it as a native material with materialClass; if this is meant, repeat with acknowledge: ["material_class_mismatch"]. Nothing was changed.`,
      { target: before.id, slot, material: ref, class: found },
    )
  }
}

/** Refuses a native material that scales its own roughness or metalness map down. */
export function guardMapScalars(
  material: NativeMaterialInput,
  acknowledge?: readonly Guard[],
): void {
  if (acknowledge?.includes('material_scalar_over_map')) return
  const scaled = Object.entries(scalarsOverMaps(material))
  if (!scaled.length) return
  refuse(
    'material_scalar_over_map',
    `${scaled.map(([name, value]) => `${name} ${value} multiplies the ${name} map`).join(' and ')}, so the surface shows ${scaled.map(([name, value]) => `${Math.round(value * 100)}% of the ${name}`).join(' and ')} its map was authored with. Leave ${scaled.map(([name]) => name).join(' and ')} out (1), or repeat with acknowledge: ["material_scalar_over_map"] to scale it on purpose. Nothing was painted.`,
    { scalars: Object.fromEntries(scaled) },
  )
}
