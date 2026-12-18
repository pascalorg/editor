'use client'

import {
  type AnyNodeId,
  CEILING_DRAW_OFFSET,
  CEILING_SCRIPT_DROP,
  CEILING_SLOT_DEFAULT_COLOR,
  type CeilingNode,
  ceilingOrnaments,
  ceilingPaintRegions,
  ceilingSurfaceScript,
  resolveCeilingHeight,
  resolveMaterial,
  useLiveTransforms,
  useRegistry,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import {
  CEILING_CAP_MESH,
  CEILING_FRAME_MESH,
  CEILING_MEDALLION_MESH,
  CEILING_REGION_MESH,
  type CeilingOrnamentMaterial,
  type CeilingRegionMaterial,
  createSurfaceRoleMaterial,
  NodeRenderer,
  resolveSurfaceColor,
  useLibraryMaterialsVersion,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { BufferGeometry, Mesh } from 'three'
import { BackSide, FrontSide } from 'three/webgpu'
import { FinishScriptModel } from '../shared/finish-script-model'
import { createPlaceholderGeometry } from '../shared/placeholder-geometry'
import {
  CEILING_ORNAMENT_DEFAULT_COLOR,
  ceilingColorFromRef,
  getCeilingCapMaterial,
  getCeilingMaterials,
  resolveCeilingFinish,
  resolveCeilingOrnamentFinish,
} from './materials'

function createEmptyGeometry() {
  return createPlaceholderGeometry()
}

// The cap is only seen: a click from above still reaches what it reached without it.
const noopRaycast = () => {}

export const CeilingRenderer = ({ node }: { node: CeilingNode }) => {
  const ref = useRef<Mesh>(null!)
  const handlers = useNodeEvents(node, 'ceiling')
  const placeholderGeometry = useMemo(createEmptyGeometry, [])

  useRegistry(node.id, 'ceiling', ref)
  // Build the real geometry on mount instead of relying on a child item to
  // mark us dirty (CeilingSystem only rebuilds dirty ceilings).
  useLayoutEffect(() => {
    useScene.getState().markDirty(node.id)
  }, [node.id])
  const textures = useViewer((s) => s.textures)
  const shading = useViewer((s) => s.shading)
  const libraryMaterialsVersion = useLibraryMaterialsVersion()
  const colorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const showTop = useViewer((s) => s.showCeilingTops)
  // Subscribe to the scene-material library so editing a `scene:` material the
  // ceiling slot references re-tints it live.
  const sceneMaterials = useScene((s) => s.materials)
  const liveTransform = useLiveTransforms((s) => s.get(node.id))
  // Resolved height: explicit when stored, else the live level-top bound
  // (primitive selector, so follows-mode ceilings track level-height edits
  // and covering-slab changes without a node write).
  const resolvedHeight = useSceneNodeSelector((nodes) => resolveCeilingHeight(node, nodes))
  const ceilingY = resolvedHeight - CEILING_DRAW_OFFSET + (liveTransform?.position[1] ?? 0)
  const position: [number, number, number] = [
    liveTransform?.position[0] ?? 0,
    ceilingY,
    liveTransform?.position[2] ?? 0,
  ]

  useEffect(
    () => () => {
      const mesh = ref.current
      if (mesh) {
        const fullGeo = mesh.userData.__ceilingFullGeometry as BufferGeometry | undefined
        if (fullGeo && fullGeo !== mesh.geometry && !fullGeo.userData?.shared) {
          fullGeo.dispose()
        }
        delete mesh.userData.__ceilingFullGeometry
        for (const child of [...mesh.children]) {
          if (child.name === CEILING_REGION_MESH) {
            const region = child as Mesh
            if (!region.geometry?.userData?.shared) region.geometry?.dispose()
            mesh.remove(region)
          }
        }
        if (
          mesh.geometry &&
          mesh.geometry !== placeholderGeometry &&
          !mesh.geometry.userData?.shared
        ) {
          mesh.geometry.dispose()
        }
      }
      placeholderGeometry.dispose()
    },
    [placeholderGeometry],
  )

  // When ceiling tops are turned on, mark dirty so CeilingSystem attaches the
  // full ceiling geometry and build-up lift onto the newly mounted cap mesh.
  useLayoutEffect(() => {
    if (showTop) useScene.getState().markDirty(node.id as AnyNodeId)
  }, [node.id, showTop])

  // biome-ignore lint/correctness/useExhaustiveDependencies: dynamic library registration changes finish resolution
  const materials = useMemo(() => {
    if (!textures) {
      const ceilingColor = resolveSurfaceColor('ceiling', colorPreset, sceneTheme)
      return {
        topMaterial: getCeilingMaterials(ceilingColor).topMaterial,
        bottomMaterial: createSurfaceRoleMaterial('ceiling', colorPreset, BackSide, sceneTheme),
        capMaterial: createSurfaceRoleMaterial('ceiling', colorPreset, FrontSide, sceneTheme),
      }
    }

    const gridColor =
      ceilingColorFromRef(node.slots?.surface, sceneMaterials) ??
      ceilingColorFromRef(node.materialPreset, sceneMaterials) ??
      (node.material ? resolveMaterial(node.material).color : CEILING_SLOT_DEFAULT_COLOR)
    const fallback = getCeilingMaterials(gridColor, shading)
    return {
      topMaterial: fallback.topMaterial,
      capMaterial: getCeilingCapMaterial(gridColor, shading),
      bottomMaterial:
        resolveCeilingFinish(node.slots?.surface, sceneMaterials, shading) ??
        resolveCeilingFinish(node.materialPreset, sceneMaterials, shading) ??
        resolveCeilingFinish(node.material, sceneMaterials, shading) ??
        fallback.bottomMaterial,
    }
  }, [
    textures,
    shading,
    libraryMaterialsVersion,
    colorPreset,
    sceneTheme,
    sceneMaterials,
    node.slots,
    node.materialPreset,
    node.material,
    node.material?.preset,
    node.material?.properties,
    node.material?.texture,
  ])

  // Regions use the same finish resolver as the whole surface and paint preview.
  const regionMaterial = useCallback<CeilingRegionMaterial>(
    (finish) => {
      if (!textures) return materials.bottomMaterial
      return resolveCeilingFinish(finish, sceneMaterials, shading) ?? materials.bottomMaterial
    },
    [textures, sceneMaterials, shading, materials],
  )
  // Sculpted medallions and ceiling frames have downward FrontSide normals.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dynamic library registration changes finish resolution
  const defaultOrnamentMaterial = useMemo(() => {
    if (!textures) return createSurfaceRoleMaterial('ceiling', colorPreset, FrontSide, sceneTheme)
    return (
      resolveCeilingOrnamentFinish(node.slots?.surface, sceneMaterials, shading) ??
      resolveCeilingOrnamentFinish(node.materialPreset, sceneMaterials, shading) ??
      resolveCeilingOrnamentFinish(node.material, sceneMaterials, shading) ??
      resolveCeilingOrnamentFinish(CEILING_ORNAMENT_DEFAULT_COLOR, sceneMaterials, shading)!
    )
  }, [
    textures,
    libraryMaterialsVersion,
    colorPreset,
    sceneTheme,
    sceneMaterials,
    shading,
    node.slots?.surface,
    node.materialPreset,
    node.material,
  ])
  const ornamentMaterial = useCallback<CeilingOrnamentMaterial>(
    (finish) => {
      if (!textures) return defaultOrnamentMaterial
      return (
        resolveCeilingOrnamentFinish(finish, sceneMaterials, shading) ?? defaultOrnamentMaterial
      )
    },
    [textures, sceneMaterials, shading, defaultOrnamentMaterial],
  )
  useLayoutEffect(() => {
    const mesh = ref.current
    if (!mesh) return
    mesh.userData.ceilingRegionMaterial = regionMaterial
    mesh.userData.ceilingRegionMaterial = regionMaterial
    mesh.userData.ceilingTopMaterial = materials.topMaterial
    mesh.userData.ceilingOrnamentMaterial = ornamentMaterial
    const activeGrid = mesh.getObjectByName('ceiling-grid') as Mesh | undefined
    if (activeGrid && !activeGrid.userData.__pascalCeilingGridBaseMaterial) {
      activeGrid.material = materials.topMaterial
    }
    let repainted = false
    for (const child of mesh.children)
      if (child.name === CEILING_REGION_MESH) {
        ;(child as Mesh).material = regionMaterial(child.userData.finish)
        repainted = true
      } else if (child.name === CEILING_MEDALLION_MESH || child.name === CEILING_FRAME_MESH) {
        ;(child as Mesh).material = ornamentMaterial(child.userData.ornamentFinish)
        repainted = true
      }
    // A batched copy keeps the old material until the ceiling is rebuilt.
    if (repainted) useScene.getState().markDirty(node.id as AnyNodeId)
  }, [node.id, regionMaterial, ornamentMaterial, materials.topMaterial])

  // An automatic ceiling's regions and ornaments live on its room: edits there rebuild it.
  const regionsKey = useSceneNodeSelector((nodes) =>
    JSON.stringify(ceilingPaintRegions(node, nodes)),
  )
  const builtRegionsKey = useRef(regionsKey)
  useEffect(() => {
    if (builtRegionsKey.current === regionsKey) return
    builtRegionsKey.current = regionsKey
    useScene.getState().markDirty(node.id as AnyNodeId)
  }, [node.id, regionsKey])
  const ornamentsKey = useScene((s) => JSON.stringify(ceilingOrnaments(node, s.nodes)))
  const builtOrnamentsKey = useRef(ornamentsKey)
  useEffect(() => {
    if (builtOrnamentsKey.current === ornamentsKey) return
    builtOrnamentsKey.current = ornamentsKey
    useScene.getState().markDirty(node.id as AnyNodeId)
  }, [node.id, ornamentsKey])

  const surfaceScript = useScene((s) => ceilingSurfaceScript(node, s.nodes))

  return (
    <>
      <mesh
        castShadow
        geometry={placeholderGeometry}
        material={materials.bottomMaterial}
        position={position}
        receiveShadow
        ref={ref}
        visible={node.visible !== false}
        {...handlers}
      >
        {showTop && (
          <mesh
            geometry={placeholderGeometry}
            material={materials.capMaterial}
            name={CEILING_CAP_MESH}
            raycast={noopRaycast}
            receiveShadow
          />
        )}
        {(node.children ?? []).map((childId) => (
          <NodeRenderer key={childId} nodeId={childId} />
        ))}
      </mesh>
      {surfaceScript ? (
        <group
          position={[position[0], ceilingY - CEILING_SCRIPT_DROP, position[2]]}
          visible={node.visible !== false}
        >
          <FinishScriptModel ownerId={node.id} parentId={node.parentId} script={surfaceScript} />
        </group>
      ) : null}
    </>
  )
}

export default CeilingRenderer
