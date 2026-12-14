import type { ElementLike } from '@pascal-app/core'
import {
  type AnyNode,
  overridePlacement,
  type PaintCapability,
  slotDefaultPaintMaterial,
  slotPaintMaterial,
  useScene,
} from '@pascal-app/core'
import type { JsonValue, MaterialSlotDescriptor } from '@pascal-app/core/geometry'
import type { CompilerStandIn } from '@pascal-app/viewer/engine'
import { InstancedMesh, type Material, Matrix4, Mesh } from 'three'
import {
  beginSlotPaintPreview,
  buildSlotPreviewMaterial,
  resolveSlotPaintMaterialRef,
} from '../shared/slot-paint'
import { swapPreviewMaterial } from '../shared/swap-preview-material'
import { buildPlainElementGeometry } from './plain-geometry'

function target(node: AnyNode, role: string) {
  // Object scope supplies authored slot ids; hit scope carries a semantic address.
  const [address, slot] = role.startsWith('[')
    ? (JSON.parse(role) as [string, string])
    : [node.id, role]
  const [placementId, partId] = address.slice(node.id.length + 1).split('/')
  return {
    address,
    slot,
    placementId: address.startsWith(`${node.id}#`) ? placementId : undefined,
    partId,
  }
}

function withFinish(node: ElementLike, role: string, ref?: string): ElementLike {
  const { slot, placementId, partId } = target(node, role)
  const slots = (previous?: Record<string, string>) => {
    const next = { ...previous }
    if (ref) next[slot] = ref
    else delete next[slot]
    return next
  }
  if (!placementId || !node.placements) return { ...node, slots: slots(node.slots) }
  return {
    ...node,
    placements: {
      ...node.placements,
      rows: node.placements.rows.map((row) => {
        if (row.placementId !== placementId) return row
        return partId
          ? {
              ...row,
              partOverrides: {
                ...row.partOverrides,
                [partId]: {
                  ...row.partOverrides?.[partId],
                  slotOverrides: slots(row.partOverrides?.[partId]?.slotOverrides),
                },
              },
            }
          : { ...row, slotOverrides: slots(row.slotOverrides) }
      }),
    },
  }
}

function geometryForTarget(node: ElementLike, role: string, nodes: Record<string, AnyNode>) {
  const { placementId } = target(node, role)
  const selected =
    placementId && node.placements
      ? {
          ...node,
          placements: {
            ...node.placements,
            rows: node.placements.rows.filter((row) => row.placementId === placementId),
          },
        }
      : node
  return buildPlainElementGeometry({
    node: selected,
    deps: { nodes: nodes as unknown as Record<string, JsonValue> },
    // i18n-ignore: Geometry detail is a builder enum, not UI text.
    detail: 'high',
    depsVersion: '',
  })
}

function descriptorLook(
  descriptor: MaterialSlotDescriptor | undefined,
  materials: Parameters<typeof slotPaintMaterial>[1],
) {
  const look =
    slotPaintMaterial(descriptor?.materialRef, materials) ??
    slotPaintMaterial(descriptor?.fallbackRef, materials) ??
    (descriptor?.material ? { material: descriptor.material, materialPreset: undefined } : null) ??
    slotDefaultPaintMaterial(descriptor?.defaultRef) ??
    (descriptor?.default
      ? {
          material: {
            properties: {
              ...descriptor.default,
              opacity: descriptor.default.opacity ?? 1,
              transparent: descriptor.default.transparent ?? false,
              side: 'front' as const,
            },
          },
          materialPreset: undefined,
        }
      : null)
  return look ? { material: look.material, materialPreset: look.materialPreset } : null
}

function effective(
  node: ElementLike,
  role: string,
  nodes: Record<string, AnyNode>,
  materials: Parameters<typeof slotPaintMaterial>[1],
) {
  const { address, slot } = target(node, role)
  const result = geometryForTarget(node, role, nodes)
  const part = result.parts.find(
    (part) =>
      part.metadata?.slotId === slot &&
      (address === node.id || part.instanceKeys?.includes(address)),
  )
  return descriptorLook(
    result.materialSlots.find((s) => s.slotId === part?.materialSlot),
    materials,
  )
}

/** A hit addresses one placement/part and its authored material slot, never a compiler bucket. */
export const elementPaint: PaintCapability = {
  resolveRole: ({ node, hitObject, instanceId }) => {
    const slot = hitObject?.userData.slotId
    const hitAddress =
      hitObject?.userData.subId ??
      (instanceId === undefined ? undefined : hitObject?.userData.instanceKeys?.[instanceId])
    // Without placement rows the persisted finish belongs to the whole element.
    const address = (node as ElementLike).placements ? (hitAddress ?? node.id) : node.id
    return typeof slot === 'string' ? JSON.stringify([address, slot]) : null
  },
  roleLabel: (node, role) => target(node, role).slot,
  buildPatch: ({ node, role, materialPreset }) => {
    const next = withFinish(node as ElementLike, role, materialPreset)
    return { slots: next.slots, placements: next.placements }
  },
  commit: ({ node, role, material, materialPreset }) => {
    if (useScene.getState().readOnly) return
    const resolution = resolveSlotPaintMaterialRef(
      useScene.getState().materials,
      material,
      materialPreset,
    )
    if (!resolution) return
    const { slot, placementId, partId } = target(node, role)
    useScene.transaction(() => {
      if (resolution.newSceneMaterial)
        useScene.getState().addSceneMaterial(resolution.newSceneMaterial)
      if (placementId)
        overridePlacement(
          useScene.document,
          {
            nodeId: node.id as ElementLike['id'],
            placementId,
            partId,
          },
          { slotOverrides: { [slot]: resolution.ref ?? null } },
        )
      else {
        const current = useScene.document.get(node.id) as ElementLike
        useScene
          .getState()
          .updateNode(node.id, { slots: withFinish(current, role, resolution.ref).slots })
      }
    })
  },
  applyPreview: ({ node, role, root, material, materialPreset, nodes, materials }) => {
    const { address, slot } = target(node, role)
    const palette = materials ?? useScene.getState().materials
    const resolution = resolveSlotPaintMaterialRef(palette, material, materialPreset)
    if (!resolution) return null
    const previewPalette = resolution.newSceneMaterial
      ? { ...palette, [resolution.newSceneMaterial.id]: resolution.newSceneMaterial }
      : palette
    const result = geometryForTarget(
      withFinish(node as ElementLike, role, resolution.ref),
      role,
      nodes ?? useScene.getState().nodes,
    )
    const previews = new Map<string, Material>()
    for (const part of result.parts) {
      if (part.metadata?.slotId !== slot) continue
      const look = descriptorLook(
        result.materialSlots.find((s) => s.slotId === part.materialSlot),
        previewPalette,
      )
      const preview =
        look && buildSlotPreviewMaterial(look.material, look.materialPreset, previewPalette)
      if (preview) for (const key of part.instanceKeys ?? []) previews.set(key, preview)
    }
    const restores: (() => void)[] = []
    const matches = (subId: string) => address === node.id || subId === address
    const end = root.userData.compilerStandIn ? () => {} : beginSlotPaintPreview(node.id)
    let restored = false
    const restore = () => {
      if (restored) return
      restored = true
      try {
        for (const reset of restores) reset()
      } finally {
        end()
      }
    }
    try {
      if (root.userData.compilerStandIn) {
        const { compiler } = root as CompilerStandIn
        const keys =
          compiler.identity.addresses.get(address) ?? compiler.identity.nodes.get(address) ?? []
        for (const key of keys) {
          const entry = compiler.identity.slots.get(key)!
          if (entry.primitive.part.metadata?.slotId !== slot) continue
          const preview = previews.get(entry.primitive.address)
          if (preview) restores.push(swapPreviewMaterial(compiler.proxy(entry), preview))
        }
      } else {
        root.traverse((object) => {
          const mesh = object as Mesh
          if (!mesh.isMesh || mesh.userData.slotId !== slot) return
          if (mesh instanceof InstancedMesh) {
            const keys = mesh.userData.instanceKeys as string[] | undefined
            if (!keys) return
            const selected = keys.flatMap((key, index) => {
              const preview = matches(key) ? previews.get(key) : undefined
              return preview ? [{ index, preview }] : []
            })
            if (
              selected.length === mesh.count &&
              selected.every((s) => s.preview === selected[0]!.preview)
            ) {
              restores.push(swapPreviewMaterial(mesh, selected[0]!.preview))
              return
            }
            for (const { index, preview } of selected) {
              const matrix = new Matrix4()
              mesh.getMatrixAt(index, matrix)
              const overlay = new Mesh(mesh.geometry, preview)
              overlay.matrixAutoUpdate = false
              overlay.matrix.copy(matrix)
              overlay.castShadow = mesh.castShadow
              overlay.receiveShadow = mesh.receiveShadow
              overlay.layers.mask = mesh.layers.mask
              mesh.add(overlay)
              mesh.setMatrixAt(index, new Matrix4().makeScale(0, 0, 0))
              mesh.instanceMatrix.needsUpdate = true
              restores.push(() => {
                mesh.setMatrixAt(index, matrix)
                mesh.instanceMatrix.needsUpdate = true
                overlay.removeFromParent()
              })
            }
          } else {
            const key = mesh.userData.subId ?? node.id
            const preview = matches(key) ? previews.get(key) : undefined
            if (preview) restores.push(swapPreviewMaterial(mesh, preview))
          }
        })
      }
    } catch (error) {
      restore()
      throw error
    }
    if (!restores.length) {
      restore()
      return null
    }
    return Object.assign(restore, { commit: restore })
  },
  getEffectiveMaterial: ({ node, role, nodes, materials = {} }) =>
    effective(node as ElementLike, role, nodes, materials),
}
