import {
  type AnyNode,
  type ElementNode,
  overridePlacement,
  type PaintCapability,
  slotDefaultPaintMaterial,
  slotPaintMaterial,
  useScene,
} from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import type { Mesh } from 'three'
import {
  buildSlotPreviewMaterial,
  resolveSlotPaintMaterialRef,
  withSlotPaintPreview,
} from '../shared/slot-paint'
import { swapPreviewMaterial } from '../shared/swap-preview-material'
import { buildPlainElementGeometry } from './plain-geometry'

function target(node: AnyNode, role: string) {
  const [address, slot] = JSON.parse(role) as [string, string]
  const [placementId, partId] = address.slice(node.id.length + 1).split('/')
  return {
    address,
    slot,
    placementId: address.startsWith(`${node.id}#`) ? placementId : undefined,
    partId,
  }
}

function withFinish(node: ElementNode, role: string, ref?: string): ElementNode {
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

function effective(
  node: ElementNode,
  role: string,
  nodes: Record<string, AnyNode>,
  materials: Parameters<typeof slotPaintMaterial>[1],
) {
  const { address, slot, placementId } = target(node, role)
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
  const result = buildPlainElementGeometry({
    node: selected,
    deps: { nodes: nodes as unknown as Record<string, JsonValue> },
    // i18n-ignore: Geometry detail is a builder enum, not UI text.
    detail: 'high',
    depsVersion: '',
  })
  const part = result.parts.find(
    (part) => part.metadata?.slotId === slot && part.instanceKeys?.includes(address),
  )
  const descriptor = result.materialSlots.find((s) => s.slotId === part?.materialSlot)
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

/** A hit addresses one placement/part and its authored material slot, never a compiler bucket. */
export const elementPaint: PaintCapability = {
  resolveRole: ({ node, hitObject }) => {
    const slot = hitObject?.userData.slotId
    const address = hitObject?.userData.subId ?? node.id
    return typeof slot === 'string' ? JSON.stringify([address, slot]) : null
  },
  roleLabel: (node, role) => target(node, role).slot,
  buildPatch: ({ node, role, materialPreset }) => {
    const next = withFinish(node as ElementNode, role, materialPreset)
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
            nodeId: node.id as ElementNode['id'],
            placementId,
            partId,
          },
          { slotOverrides: { [slot]: resolution.ref ?? null } },
        )
      else {
        const current = useScene.document.get(node.id) as ElementNode
        useScene
          .getState()
          .updateNode(node.id, { slots: withFinish(current, role, resolution.ref).slots })
      }
    })
  },
  applyPreview: ({ node, role, root, material, materialPreset, nodes, materials }) => {
    const { address, slot } = target(node, role)
    const look =
      material || materialPreset
        ? { material, materialPreset }
        : effective(
            withFinish(node as ElementNode, role),
            role,
            nodes ?? useScene.getState().nodes,
            materials ?? useScene.getState().materials,
          )
    const preview = look && buildSlotPreviewMaterial(look.material, look.materialPreset, materials)
    if (!preview) return null
    return withSlotPaintPreview(node.id, () => {
      const restores: (() => void)[] = []
      root.traverse((object) => {
        const mesh = object as Mesh
        if (!mesh.isMesh || mesh.userData.slotId !== slot) return
        if ((mesh.userData.subId ?? node.id) !== address) return
        restores.push(swapPreviewMaterial(mesh, preview))
      })
      return restores.length
        ? () => {
            for (const restore of restores) restore()
          }
        : null
    })
  },
  getEffectiveMaterial: ({ node, role, nodes, materials = {} }) =>
    effective(node as ElementNode, role, nodes, materials),
}
