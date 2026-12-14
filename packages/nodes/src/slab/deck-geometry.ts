import {
  BEAM_MATERIAL_LIBRARY_REFS,
  type GeometryContext,
  type PlateSurfacePartition,
  type PlateTopCell,
  type SlabNode,
} from '@pascal-app/core'
import {
  type ColorPreset,
  createSurfaceRoleMaterial,
  type RenderShading,
  resolveSlotDefaultMaterial,
} from '@pascal-app/viewer'
import { type BufferGeometry, FrontSide, Group, type Material, Mesh } from 'three'
import { buildDeckMeshParts, deckFramePieces, planDeck } from './deck-parts'

export { deckFramePieces, planDeck }

export type DeckLook = {
  shading: RenderShading
  textures: boolean
  colorPreset: ColorPreset
  sceneTheme?: string
}

export type DeckGeometryOptions = {
  /** The deck's outline: the slab's renderable polygon. */
  polygon: Array<[number, number]>
  /** The plate's top partition: one set of boards per cell. Null for a drawn slab. */
  partition: PlateSurfacePartition | null
  /** A cell's finish as a material; `null` asks for the slab's own surface finish. */
  boardMaterial: (cell: PlateTopCell | null) => Material
  look: DeckLook
}

/** A material's surface: the treated wood of the frame, the piers' concrete. */
function frameMaterial(ref: string, role: 'wall' | 'floor', look: DeckLook): Material {
  return look.textures
    ? resolveSlotDefaultMaterial(ref, look.shading)
    : createSurfaceRoleMaterial(role, look.colorPreset, FrontSide, look.sceneTheme)
}

export function buildDeckGeometry(
  node: SlabNode,
  ctx: GeometryContext | undefined,
  options: DeckGeometryOptions,
): Group {
  const group = new Group()
  const parts = buildDeckMeshParts(node, ctx, {
    polygon: options.polygon,
    partition: options.partition,
  })
  if (!parts) return group

  const addMesh = (geometry: BufferGeometry, material: Material, role?: string) => {
    if (geometry.getAttribute('position').count === 0) {
      geometry.dispose()
      return
    }
    const mesh = new Mesh(geometry, material)
    mesh.castShadow = true
    mesh.receiveShadow = true
    if (role) {
      mesh.userData.slotId = role
      mesh.userData.paintRole = role
    }
    group.add(mesh)
  }

  for (const board of parts.boards) {
    addMesh(board.geometry, options.boardMaterial(board.cell), board.role)
  }
  addMesh(
    parts.frame,
    frameMaterial(BEAM_MATERIAL_LIBRARY_REFS['pressure-treated'], 'wall', options.look),
  )
  addMesh(parts.piers, frameMaterial('library:concrete-raw', 'floor', options.look))
  return group
}
