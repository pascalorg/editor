'use client'

import {
  type AnyNodeId,
  COLUMN_BASE_DEFAULT,
  COLUMN_CAPITAL_DEFAULT,
  COLUMN_FRAME_DEFAULT,
  COLUMN_SHAFT_DEFAULT,
  type ColumnNode,
  type ColumnSlotId,
  collectDescendants,
  createSceneApi,
  useLiveNodeOverrides,
  useLiveTransforms,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import type { MaterialSlotDescriptor, PlainMeshPart } from '@pascal-app/core/geometry'
import {
  baseMaterial,
  type ColorPreset,
  createMaterial,
  createMaterialFromPresetRef,
  createSurfaceRoleMaterial,
  NodeRenderer,
  type RenderShading,
  resolveMaterialRef,
  resolveSlotDefaultMaterial,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { useEffect, useMemo, useRef } from 'react'
import type { Group, Material } from 'three'
import { ScriptedOpeningModel } from '../shared/scripted-opening'
import {
  useNotifyBatchOnChange,
  usePlainPartBuffer,
  usePlainSlotMaterials,
} from '../shared/use-plain-geometry-render'
import { ColumnInspectorOverlay } from './inspector-highlight'
import { buildPlainColumnGeometry, columnMaterialSlots } from './plain-geometry'

type SceneMaterials = ReturnType<typeof useScene.getState>['materials']

const NO_RAYCAST = () => {}

function createLegacyColumnMaterial({
  material,
  materialPreset,
  shading,
  textures,
  colorPreset,
  sceneTheme,
}: Pick<ColumnNode, 'material' | 'materialPreset'> & {
  shading: RenderShading
  textures: boolean
  colorPreset: ColorPreset
  sceneTheme?: string
}) {
  if (!textures) return createSurfaceRoleMaterial('wall', colorPreset, undefined, sceneTheme)

  const presetMaterial = createMaterialFromPresetRef(materialPreset, shading)
  if (presetMaterial) return presetMaterial
  if (material) return createMaterial(material, shading)
  return baseMaterial(shading)
}

export function resolveColumnSlotMaterial({
  colorPreset,
  legacyMaterial,
  node,
  sceneMaterials,
  shading,
  slotId,
  textures,
}: {
  colorPreset: ColorPreset
  legacyMaterial: Material | null
  node: ColumnNode
  sceneMaterials: SceneMaterials
  shading: RenderShading
  slotId: ColumnSlotId
  textures: boolean
}): Material {
  if (!textures) return createSurfaceRoleMaterial('wall', colorPreset)

  const slotRef = node.slots?.[slotId]
  if (slotRef) {
    const resolved = resolveMaterialRef(slotRef, sceneMaterials, shading)
    if (resolved) return resolved
  }

  if (legacyMaterial) return legacyMaterial

  if (slotId === 'frame') return resolveSlotDefaultMaterial(COLUMN_FRAME_DEFAULT, shading)
  if (slotId === 'base') return resolveSlotDefaultMaterial(COLUMN_BASE_DEFAULT, shading)
  if (slotId === 'capital') return resolveSlotDefaultMaterial(COLUMN_CAPITAL_DEFAULT, shading)
  return resolveSlotDefaultMaterial(COLUMN_SHAFT_DEFAULT, shading)
}

function columnShapeSignature(node: ColumnNode): string {
  const {
    id: _id,
    name: _name,
    parentId: _parentId,
    children: _children,
    visible: _visible,
    position: _position,
    planBinding: _planBinding,
    rotation: _rotation,
    metadata: _metadata,
    slots: _slots,
    material: _material,
    materialPreset: _materialPreset,
    source: _source,
    ...shapeFields
  } = node
  return JSON.stringify(shapeFields)
}

function ColumnPartMesh({
  part,
  material,
  disableRaycast = false,
}: {
  part: PlainMeshPart
  material: Material
  disableRaycast?: boolean
}) {
  const geometry = usePlainPartBuffer(part)
  const userData = useMemo(() => ({ slotId: part.materialSlot }), [part.materialSlot])

  if (!geometry) return null

  return (
    <mesh
      castShadow={part.castShadow ?? true}
      dispose={null}
      geometry={geometry}
      material={material}
      raycast={disableRaycast ? NO_RAYCAST : undefined}
      receiveShadow={part.receiveShadow ?? true}
      userData={userData}
    />
  )
}

/**
 * Translucent, non-interactive ghost of a column — the placement tool's
 * cursor preview, mirroring `ShelfPreview`. Builds the same merged plain
 * geometry as `ColumnRenderer` with a single translucent non-raycast ghost
 * material.
 */
export const ColumnPreview = ({ node }: { node: ColumnNode }) => {
  const shading = useViewer((state) => state.shading)
  const textures = useViewer((state) => state.textures)
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneTheme = useViewer((state) => state.sceneTheme)

  const ghostMaterial = useMemo(() => {
    const ghost = createLegacyColumnMaterial({
      material: node.material,
      materialPreset: node.materialPreset,
      shading,
      textures,
      colorPreset,
      sceneTheme,
    }).clone()
    ghost.transparent = true
    ghost.opacity = 0.5
    ghost.depthWrite = false
    return ghost
  }, [shading, textures, colorPreset, sceneTheme, node.material, node.materialPreset])

  useEffect(() => () => ghostMaterial.dispose(), [ghostMaterial])

  const shapeKey = node.source ? null : columnShapeSignature(node)
  const nodeRef = useRef(node)
  nodeRef.current = node
  const plainResult = useMemo(
    () =>
      shapeKey === null
        ? null
        : buildPlainColumnGeometry({
            node: nodeRef.current,
            deps: {},
            // i18n-ignore: geometry detail level, not display copy
            detail: 'high',
            depsVersion: 'preview',
          }),
    [shapeKey],
  )

  return (
    <group>
      {node.source ? (
        <ScriptedOpeningModel node={node} />
      ) : (
        plainResult?.parts.map((part) => (
          <ColumnPartMesh disableRaycast key={part.partId} material={ghostMaterial} part={part} />
        ))
      )}
    </group>
  )
}

export const ColumnRenderer = ({ node: rawNode }: { node: ColumnNode }) => {
  const ref = useRef<Group>(null!)
  const bodyRef = useRef<Group>(null)
  // Merge any live drag override so width / depth / radius / height
  // arrows update the mesh on every pointer move, with zustand only
  // hearing the commit on release. Subscribes narrowly to this node's
  // override entry; unrelated writes don't re-render.
  const liveOverride = useLiveNodeOverrides((s) => s.overrides.get(rawNode.id))
  const node = useMemo<ColumnNode>(
    () => (liveOverride ? ({ ...rawNode, ...liveOverride } as ColumnNode) : rawNode),
    [rawNode, liveOverride],
  )
  const scriptedColumn = Boolean(node.source)
  const modelData = useMemo(() => ({ scriptedColumn }), [scriptedColumn])
  const handlers = useNodeEvents(node, 'column')
  const liveTransform = useLiveTransforms((state) => state.get(node.id))
  const shading = useViewer((state) => state.shading)
  const textures = useViewer((state) => state.textures)
  const colorPreset = useViewer((state) => state.colorPreset)
  const sceneTheme = useViewer((state) => state.sceneTheme)
  const sceneMaterials = useScene((state) => state.materials)

  const shapeKey = scriptedColumn ? null : columnShapeSignature(node)
  const nodeRef = useRef(node)
  nodeRef.current = node
  const plainResult = useMemo(
    () =>
      shapeKey === null
        ? null
        : buildPlainColumnGeometry({
            node: nodeRef.current,
            deps: {},
            // i18n-ignore: geometry detail level, not display copy
            detail: 'high',
            depsVersion: 'live',
          }),
    [shapeKey],
  )

  const slotDescriptors = useMemo<MaterialSlotDescriptor[]>(() => {
    if (!plainResult || plainResult.parts.length === 0) return []
    const catalog = columnMaterialSlots(node)
    return plainResult.parts.map((part) => catalog.get(part.materialSlot)!)
  }, [plainResult, node])

  const partMaterials = usePlainSlotMaterials(slotDescriptors, {
    materials: sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })

  useNotifyBatchOnChange(node.id, Boolean(plainResult?.parts.length), [
    plainResult?.geometryHash,
    partMaterials,
  ])

  useRegistry(node.id, node.type, ref)
  // This renderer bypasses GeometrySystem, which normally invalidates hosted descendants.
  useEffect(() => {
    const dirtySubtree = () => {
      const scene = createSceneApi(useScene)
      for (const id of collectDescendants(node.id, { scene })) {
        scene.markDirty(id)
      }
    }
    dirtySubtree()
    return useLiveTransforms.subscribe((state, previous) => {
      if (state.transforms.get(node.id) !== previous.transforms.get(node.id)) dirtySubtree()
    })
  }, [node])

  return (
    <>
      <group
        position={liveTransform?.position ?? node.position}
        ref={ref}
        rotation={[0, liveTransform?.rotation ?? node.rotation, 0]}
        userData={modelData}
        visible={node.visible}
        {...handlers}
      >
        <group name="column-body" ref={bodyRef}>
          {node.source ? (
            <ScriptedOpeningModel host={ref} node={node} />
          ) : (
            plainResult?.parts.map((part, index) => {
              const material = partMaterials[index]
              if (!material) return null
              return <ColumnPartMesh key={part.partId} material={material} part={part} />
            })
          )}
        </group>
        {node.children.map((id) => (
          <NodeRenderer key={id} nodeId={id as AnyNodeId} />
        ))}
      </group>
      <ColumnInspectorOverlay
        body={bodyRef}
        node={node}
        nodeId={node.id}
        position={liveTransform?.position ?? node.position}
        rotation={liveTransform?.rotation ?? node.rotation}
      />
    </>
  )
}

export default ColumnRenderer
