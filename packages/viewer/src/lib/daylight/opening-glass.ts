import {
  type AnyNode,
  exteriorGlazingKinds,
  exteriorGlazingOf,
  isNativeDoor,
  isNativeWindow,
  queryNodes,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { Material, Mesh, Object3D } from 'three'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import { CompilerStandIn } from '../../engine/compiler/stand-in'
import { materialsMatch } from './lamp-emitters'
import type { RoomOpeningRoot } from './rooms'

type OpeningGlassEntry = {
  original: Material | Material[]
  installed: Material | Material[]
  envelope: boolean
}
const openingGlassMeshes = new Map<Mesh, OpeningGlassEntry>()
const openingGlassClones = new Map<Material, Material>()
const fritGlassClones = new Map<Material, Material>()
let clonesMade = 0

/** Grows with each pane that gets a material of its own: no geometry is published with it. */
export const openingGlassRevision = () => clonesMade

// A material override can replace the GLB name while retaining the facade slot.
const FRIT = /(?:^|[ _-])frit(?:ted)?(?:$|[ _-])/i

function isFrit(material: Material, slot: unknown) {
  return FRIT.test(material.name) || (typeof slot === 'string' && FRIT.test(slot))
}

function getOpeningGlassClone(source: Material, frit: boolean): Material {
  if (source.userData.isOpeningGlass === true) return source
  const clones = frit ? fritGlassClones : openingGlassClones
  const existing = clones.get(source)
  if (existing) return existing
  const clone = source.clone()
  clone.userData = { ...source.userData, isOpeningGlass: true }
  // Some translucent ceramic frit bakes the sky into its emission. Replace
  // that simulation only on the daylight clone. Retain non-emissive tints.
  const pane = clone as MeshStandardNodeMaterial
  if (frit && pane.emissive && pane.emissiveIntensity > 0 && pane.emissive.getHex() !== 0) {
    pane.userData.daylightFrit = true
    pane.emissive.set(0)
    pane.roughness = 0.1
  }
  clone.needsUpdate = true
  clones.set(source, clone)
  clonesMade++
  return clone
}

function qualifiesAsOpeningGlass(material: Material | undefined, slot: unknown, envelope: boolean) {
  if (
    !material?.transparent ||
    material.userData.isWaterReflector ||
    'isMeshPhysicalMaterial' in material ||
    'isMeshPhysicalNodeMaterial' in material
  )
    return false
  return (
    material.userData.isGlass === true ||
    material.userData.isOpeningGlass === true ||
    slot === 'glass' ||
    isFrit(material, slot) ||
    /glass/i.test(material.name) ||
    // Scripted curtain panels can carry only an authored tint, with an arbitrary part name.
    (envelope &&
      (/glazing/i.test(material.name) ||
        (typeof slot === 'string' && /glass|glazing/i.test(slot)) ||
        (material.opacity < 1 && (material as MeshStandardNodeMaterial).roughness <= 0.25)))
  )
}

/** Collect mounted live door/window roots by node id without triggering lazy document geometry. */
export function liveOpeningGlassRoots(): RoomOpeningRoot[] {
  const { nodes } = useScene.document.retainedView()
  const openings: RoomOpeningRoot[] = []
  for (const node of queryNodes(nodes, { type: ['door', 'window'] })) {
    if (!isNativeDoor(node) && !isNativeWindow(node)) continue
    const object = sceneRegistry.nodes.get(node.id)
    if (object) openings.push({ id: node.id, kind: node.type, object })
  }
  return openings
}

/** Keep envelope panels out of the room aperture list. Only rendered panes get the clone,
 * so a shared preset on a vitrine or lift keeps its original shader. */
export function syncOpeningGlassMaterials(openings: readonly RoomOpeningRoot[]): void {
  const activeMeshes = new Set<Mesh>()
  const activeClones = new Set<Material>()
  const install = (mesh: Mesh, slots: unknown, envelope: boolean) => {
    if (!mesh.material || activeMeshes.has(mesh)) return
    const prev = openingGlassMeshes.get(mesh)
    const currentMatchesInstalled = Boolean(prev && materialsMatch(mesh.material, prev.installed))
    if (prev && currentMatchesInstalled && prev.envelope === envelope) {
      activeMeshes.add(mesh)
      const current = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const mat of current) activeClones.add(mat)
      return
    }

    const sourceMaterial = currentMatchesInstalled && prev ? prev.original : mesh.material
    const materials = Array.isArray(sourceMaterial) ? sourceMaterial : [sourceMaterial]
    const slot = (i: number) => (Array.isArray(slots) ? slots[i] : slots)
    const pane = (material: Material, i: number) =>
      qualifiesAsOpeningGlass(material, slot(i), envelope)
    if (!materials.some(pane)) return

    activeMeshes.add(mesh)
    const next = materials.map((material, i) =>
      pane(material, i) ? getOpeningGlassClone(material, isFrit(material, slot(i))) : material,
    )
    for (const mat of next) activeClones.add(mat)
    if (next.every((material, i) => material === materials[i])) {
      if (currentMatchesInstalled && prev) {
        mesh.material = prev.original
        openingGlassMeshes.delete(mesh)
      }
      return
    }
    const installed = Array.isArray(sourceMaterial) ? next : next[0]!
    openingGlassMeshes.set(mesh, { original: sourceMaterial, installed, envelope })
    mesh.material = installed
  }
  const visit = (root: Object3D, envelope: boolean) => {
    if (root instanceof CompilerStandIn) {
      // Only walls, doors and windows share a transparent page. Traversing the stand-in would
      // materialize picking proxies, and a proxy material write would split each slot into a draw.
      const { identity, pages } = root.compiler
      for (const key of identity.nodes.get(root.nodeId) ?? []) {
        const slot = identity.slots.get(key)
        if (!slot?.primitive.material.transparent) continue
        const mesh = pages.get(slot.pageId)?.mesh
        const { part } = slot.primitive
        if (mesh) install(mesh, part.metadata?.slotId ?? part.materialSlot, envelope)
      }
      return
    }
    if ((root as Mesh).isMesh) install(root as Mesh, root.userData.slotId, envelope)
    for (const child of root.children) {
      if (child.userData.nodeId && sceneRegistry.nodes.get(child.userData.nodeId) === child)
        continue
      visit(child, envelope)
    }
  }
  for (const opening of openings) {
    if (opening.instance) continue
    // The object of a live opening is a detached copy of its shape, or a getter that builds one.
    // What draws it is registered under its id.
    const root =
      sceneRegistry.nodes.get(opening.id) ??
      (Object.getOwnPropertyDescriptor(opening, 'object')?.get ? undefined : opening.object)
    if (root) visit(root, false)
  }
  const { nodes } = useScene.document.retainedView()
  const glazingKinds = exteriorGlazingKinds()
  if (glazingKinds.length > 0) {
    for (const node of queryNodes(nodes, { type: glazingKinds as AnyNode['type'][] })) {
      const role = exteriorGlazingOf(node, nodes)
      if (!role) continue
      const root = sceneRegistry.nodes.get(node.id)
      if (root) visit(root, role === 'envelope')
    }
  }

  for (const [mesh, entry] of openingGlassMeshes) {
    if (activeMeshes.has(mesh)) continue
    if (materialsMatch(mesh.material, entry.installed)) mesh.material = entry.original
    openingGlassMeshes.delete(mesh)
  }

  for (const clones of [openingGlassClones, fritGlassClones]) {
    for (const [source, clone] of clones) {
      if (activeClones.has(clone)) continue
      clone.dispose()
      clones.delete(source)
    }
  }
}

/** Restore architectural opening panes to their original materials and dispose clones. */
export function restoreOpeningGlassMaterials(): void {
  for (const [mesh, entry] of openingGlassMeshes) {
    if (materialsMatch(mesh.material, entry.installed)) mesh.material = entry.original
  }
  openingGlassMeshes.clear()
  for (const clones of [openingGlassClones, fritGlassClones]) {
    for (const clone of clones.values()) clone.dispose()
    clones.clear()
  }
}
