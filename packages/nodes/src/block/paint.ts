import {
  type AnyNode,
  type AnyNodeId,
  BLOCK_BODY_SLOT_ID,
  type BlockNode,
  blockMaterialSlotIds,
  type MaterialRef,
  type PaintCapability,
  type PaintPatchArgs,
  type PaintPreviewArgs,
  type PaintResolveArgs,
  type SceneMaterialId,
  slotPaintMaterial,
  useScene,
} from '@pascal-app/core'
import { setSurfaceRaycastLayers } from '@pascal-app/viewer'
import { type Mesh, Raycaster } from 'three'
import {
  createSlotPaintCapability,
  declaredSlotLook,
  previewGeometrySlot,
  resolveSlotPaintMaterialRef,
} from '../shared/slot-paint'
import { setBlockMaterialSlot } from './material-slots'

const blockPaintRaycaster = new Raycaster()
setSurfaceRaycastLayers(blockPaintRaycaster.layers)

type BlockFaceRange = { faceId: string; start: number; count: number }

function blockFaceRanges(mesh: Mesh): BlockFaceRange[] {
  const ranges = mesh.geometry.userData.blockFaces
  return Array.isArray(ranges) ? ranges : []
}

function resolveBlockPaintRole(args: PaintResolveArgs): string | null {
  const mesh = args.hitObject as Mesh | undefined
  if (!(mesh?.isMesh && args.ray)) return null
  mesh.updateWorldMatrix(true, false)
  blockPaintRaycaster.ray.copy(args.ray)
  const hit = blockPaintRaycaster.intersectObject(mesh, false)[0]
  if (hit?.faceIndex == null) return null
  const triangleStart = hit.faceIndex * 3
  const range = blockFaceRanges(mesh).find(
    (candidate) =>
      triangleStart >= candidate.start && triangleStart < candidate.start + candidate.count,
  )
  return range
    ? ((args.node as BlockNode).topology.faces.find((face) => face.id === range.faceId)
        ?.materialSlot ?? null)
    : null
}

function paintBlockSlot(node: BlockNode, slotId: string, materialRef: MaterialRef | undefined) {
  if (!blockMaterialSlotIds(node.topology, node.slots, node.slotNames).includes(slotId)) {
    return null
  }
  return setBlockMaterialSlot(node.slots, slotId, materialRef)
}

function buildBlockFacePaintPatch(args: PaintPatchArgs): Partial<AnyNode> {
  const node = args.node as BlockNode
  if (args.material && !args.materialPreset) return {}
  const result = paintBlockSlot(node, args.role, args.materialPreset)
  return result?.changed ? { slots: result.slots } : {}
}

function commitBlockFacePaint(args: PaintPatchArgs): void {
  const nodeId = args.node.id as AnyNodeId
  const state = useScene.getState()
  const current = state.nodes[nodeId]
  if (current?.type !== 'block') return
  const resolution = resolveSlotPaintMaterialRef(
    state.materials,
    args.material,
    args.materialPreset,
  )
  if (!resolution) return
  const result = paintBlockSlot(current, args.role, resolution.ref)
  if (!result?.changed) return
  let committed = false
  useScene.setState((scene) => {
    if (scene.readOnly || scene.nodes[nodeId]?.type !== 'block') return scene
    committed = true
    return {
      materials: resolution.newSceneMaterial
        ? {
            ...scene.materials,
            [resolution.newSceneMaterial.id as SceneMaterialId]: resolution.newSceneMaterial,
          }
        : scene.materials,
      nodes: {
        ...scene.nodes,
        [nodeId]: {
          ...scene.nodes[nodeId],
          slots: result.slots,
        } as AnyNode,
      },
    }
  })
  if (committed) useScene.getState().markDirty(nodeId)
}

function previewBlockSlot(args: PaintPreviewArgs): (() => void) | null {
  const node = args.node as BlockNode
  return previewGeometrySlot(args, (meshRole, mesh) => {
    if (meshRole === args.role) return true
    if (args.role !== BLOCK_BODY_SLOT_ID) return false
    const fallbackIds = mesh.userData.bodyFallbackSlotIds
    if (Array.isArray(fallbackIds) && fallbackIds.includes(meshRole)) return true
    return !node.slots?.[meshRole]
  })
}

const base = createSlotPaintCapability({
  resolveRole: resolveBlockPaintRole,
  applyPreview: previewBlockSlot,
  erasedLook: ({ node, role, materials }) => {
    if (node.type !== 'block') return declaredSlotLook(node, role)
    if (role !== BLOCK_BODY_SLOT_ID) {
      const bodyLook = slotPaintMaterial(
        node.slots?.[BLOCK_BODY_SLOT_ID],
        materials ?? {},
      )
      if (bodyLook) return bodyLook
    }
    return declaredSlotLook(node, BLOCK_BODY_SLOT_ID)
  },
})

export const blockPaint: PaintCapability = {
  ...base,
  buildPatch: buildBlockFacePaintPatch,
  commit: commitBlockFacePaint,
  getEffectiveMaterial: ({ node, role, materials = {} }) => {
    if (node.type !== 'block') return null
    const ref = node.slots?.[role] ?? node.slots?.[BLOCK_BODY_SLOT_ID]
    return slotPaintMaterial(ref, materials)
  },
}
