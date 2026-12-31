import { hardClassOnSoftSlot, libraryEntryOfCopy } from '../lib/material-class'
import type { MaterialClass, SceneMaterial } from '../schema'
import { pieceSlots } from './material-guards'
import { collectReferencedSceneMaterials } from './room-pbr-checks'
import { scalarsOverMaps } from './scene-materials'
import type { SceneNodes } from './types'
import { registerSceneCheck } from './verify-scene'

/** The findings of this module, for the hosts that sort findings by code. */
export const MATERIAL_CHECK_CODES = ['material_scalar_over_map', 'material_class_mismatch'] as const

type Materials = Readonly<Record<string, SceneMaterial>>

export type MaterialCheckIssue = {
  type: (typeof MATERIAL_CHECK_CODES)[number]
  severity: 'warning'
  message: string
  nodeIds: string[]
  details: Record<string, unknown>
}

/** Ids named on one finding; its details count them all. */
const NODES_SHOWN = 40

/**
 * Whether the scalars are the library's own: a tinted copy keeps the ones its material was
 * calibrated with, and the library shows the same.
 */
function calibratedByLibrary(
  material: SceneMaterial,
  scaled: { roughness?: number; metalness?: number },
): boolean {
  const preset = libraryEntryOfCopy(material)?.preset
  if (!preset) return false
  const { texture } = material.material
  return (
    (scaled.roughness === undefined ||
      (preset.maps.roughnessMap === texture?.roughnessMap &&
        preset.mapProperties.roughness === scaled.roughness)) &&
    (scaled.metalness === undefined ||
      (preset.maps.metalnessMap === texture?.metalnessMap &&
        preset.mapProperties.metalness === scaled.metalness))
  )
}

/** Scene materials in use whose scalar scales down the map beside it, one finding each. */
export function scalarOverMapIssues(nodes: SceneNodes, materials: Materials): MaterialCheckIssue[] {
  return [...collectReferencedSceneMaterials(nodes)].flatMap(([id, users]) => {
    const material = materials[id]
    if (!material) return []
    const scaled = scalarsOverMaps(material.material)
    const names = Object.entries(scaled)
    if (!names.length || calibratedByLibrary(material, scaled)) return []
    return [
      {
        type: 'material_scalar_over_map' as const,
        severity: 'warning' as const,
        message: `Material "${material.name}" (scene:${id}, on ${users.size} ${users.size === 1 ? 'node' : 'nodes'}) scales its own maps: ${names.map(([name, value]) => `${name} ${value} over its ${name} map`).join(', ')}. The surface shows ${names.map(([name, value]) => `${Math.round(value * 100)}% of the ${name}`).join(' and ')} the map was authored with. Paint those surfaces again with the same maps and ${names.map(([name]) => name).join(' and ')} left out.`,
        nodeIds: [...users].slice(0, NODES_SHOWN),
        details: { materialId: id, ...scaled, nodes: users.size },
      },
    ]
  })
}

/** Hard finishes on cloth or padded slots, one finding per material. */
export function classMismatchIssues(
  nodes: SceneNodes,
  materials?: Materials,
): MaterialCheckIssue[] {
  const found = new Map<string, { class: MaterialClass; nodeIds: Set<string>; slots: string[] }>()
  // biome-ignore lint/plugin: any kind of node can hold named slots
  for (const node of Object.values(nodes)) {
    if (!node || node.visible === false) continue
    const { piece, slots } = pieceSlots(node)
    for (const [slot, ref] of Object.entries(slots)) {
      if (typeof ref !== 'string') continue
      const hard = hardClassOnSoftSlot(slot, piece, ref, materials)
      if (!hard) continue
      const entry = found.get(ref) ?? { class: hard, nodeIds: new Set(), slots: [] }
      entry.nodeIds.add(node.id)
      entry.slots.push(slot)
      found.set(ref, entry)
    }
  }
  return [...found].map(([ref, entry]) => ({
    type: 'material_class_mismatch' as const,
    severity: 'warning' as const,
    message: `${ref} is of class ${entry.class} and covers ${entry.slots.length} cloth or padded ${entry.slots.length === 1 ? 'slot' : 'slots'} (${[...new Set(entry.slots)].slice(0, 6).join(', ')}) on ${entry.nodeIds.size} ${entry.nodeIds.size === 1 ? 'piece' : 'pieces'}. Paint them with a fabric or a leather.`,
    nodeIds: [...entry.nodeIds].slice(0, NODES_SHOWN),
    details: { material: ref, class: entry.class, slots: entry.slots.length },
  }))
}

registerSceneCheck({
  name: 'material checks',
  order: 76,
  // A host that does not lend its materials hears of the library's only.
  run: (nodes, _input, context) => [
    ...(context?.materials ? scalarOverMapIssues(nodes, context.materials) : []),
    ...classMismatchIssues(nodes, context?.materials),
  ],
})
