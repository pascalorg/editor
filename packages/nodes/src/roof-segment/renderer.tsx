'use client'

import {
  isGlazedRoofSegment,
  type RoofNode,
  type RoofSegmentNode,
  useLiveNode,
  useNode,
  useRegistry,
  useScene,
} from '@pascal-app/core'
import {
  materialForGeometrySlot,
  resolveMaterialRef,
  SHADOW_ONLY_LAYER,
  useLevelWallRefs,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { roofMaterialSlots } from '@pascal-app/viewer/geometry'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { supportsRoofCovering } from '../roof/covering-detail'
import { syncGlazedRoofShadow } from '../roof/glazed-geometry'
import { createGlazedRoofMaterials } from '../roof/glazed-materials'
import { getRoofDebugMaterials, getRoofMaterials } from '../roof/roof-materials'
import { useRoofCoveringDetail } from '../roof/use-covering-detail'
import { createPlaceholderGeometry } from '../shared/placeholder-geometry'

export const RoofSegmentRenderer = ({ node: storedNode }: { node: RoofSegmentNode }) => {
  const node = useLiveNode(storedNode)
  const glazed = isGlazedRoofSegment(node)
  const ref = useRef<THREE.Mesh>(null!)
  const sceneMaterials = useScene((state) => state.materials)

  useRegistry(node.id, 'roof-segment', ref)
  // A segment mounted after its roof (one dropping into an assembling roof)
  // still gets its own build: the roof system dropped its mark while it was unmounted.
  useLayoutEffect(() => {
    useScene.getState().markDirty(node.id)
  }, [node.id])
  // The renderer loads lazily, so the scene-load dirty mark can be consumed
  // before this mesh registers. A painted segment is built only from its own
  // mesh (the merged shell skips it), so it would keep its empty placeholder.
  useLayoutEffect(() => {
    useScene.getState().markDirty(node.id)
  }, [node.id])

  const handlers = useNodeEvents(node, 'roof-segment')
  const debugColors = useViewer((s) => s.debugColors)
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)
  const parentNode = useNode(node.parentId) as RoofNode | undefined
  // 4 groups map 1:1 to the roof's 4-material array (see getRoofMaterialArray).
  const placeholderGeometry = useMemo(() => createPlaceholderGeometry(4), [])
  const shadowPlaceholder = useMemo(() => createPlaceholderGeometry(1), [])

  // Segment material precedence, per-role:
  //   1. Segment's role-specific override (topMaterial, edgeMaterial, wallMaterial).
  //   2. Segment's catch-all `material` (legacy single-slot paint).
  //   3. Parent roof's role-specific material.
  //   4. Parent roof's catch-all material.
  //   5. Default `roofMaterials` (handled at the `material =` line below).
  //
  // The 4-slot layout matches getRoofMaterialArray:
  //   slot 0 → 'edge'  (wall/trim & rake bands)
  //   slot 1 → 'wall'  (deck top & shingle eave bands)
  //   slot 2 → 'wall'  (interior)
  //   slot 3 → 'top'   (shingle / roof surface)
  //   slot 4 → the heel band (its own, the roof's, else the walls' below)
  //   slot 5 / 6 → the left / right gable (its own, else slot 0's)
  // The gable band is clad like the walls below it (their assemblies).
  const { cladding: wallCladdingRef, face: wallFaceRef } = useLevelWallRefs(parentNode?.parentId)
  // biome-ignore lint/correctness/useExhaustiveDependencies: deps deliberately list the build inputs; depending on the whole object would rebuild on unrelated field changes.
  const customMaterial = useMemo(() => {
    if (glazed || debugColors) return null
    return roofMaterialSlots(node, parentNode, wallCladdingRef, wallFaceRef).map((slot) =>
      materialForGeometrySlot(slot, 'front', {
        materials: sceneMaterials,
        shading,
        // Segment paint has always remained visible when textures are hidden.
        textures:
          textures ||
          !!(resolveMaterialRef(slot.materialRef, sceneMaterials, shading) || slot.material),
        colorPreset,
        sceneTheme,
      }),
    )
  }, [
    glazed,
    debugColors,
    node.material,
    node.materialPreset,
    node.topMaterial,
    node.topMaterialPreset,
    node.edgeMaterial,
    wallCladdingRef,
    node.edgeMaterialPreset,
    node.wallMaterial,
    node.wallMaterialPreset,
    node.fasciaMaterial,
    node.fasciaMaterialPreset,
    node.heelMaterial,
    node.heelMaterialPreset,
    node.gableLeftMaterial,
    node.gableLeftMaterialPreset,
    node.gableRightMaterial,
    node.gableRightMaterialPreset,
    wallFaceRef,
    parentNode,
    sceneMaterials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  ])

  const { glazing, slots } = node
  const glazingMaterials = useMemo(
    () =>
      glazed
        ? createGlazedRoofMaterials({ glazing, slots }, shading, sceneMaterials, {
            textures,
            colorPreset,
            sceneTheme,
            debugColors,
          })
        : null,
    [
      glazed,
      glazing,
      slots,
      shading,
      sceneMaterials,
      textures,
      colorPreset,
      sceneTheme,
      debugColors,
    ],
  )
  useEffect(
    () => () => {
      for (const material of glazingMaterials?.owned ?? []) material.dispose()
    },
    [glazingMaterials],
  )

  const material =
    glazingMaterials?.visible ??
    (debugColors
      ? getRoofDebugMaterials(shading)
      : customMaterial || getRoofMaterials(shading, textures, colorPreset))

  const detailCovering = node.covering ?? parentNode?.covering
  const detailEnabled =
    supportsRoofCovering(node) && !debugColors && textures && shading === 'rendered'
  const capNodes = useScene((state) =>
    detailEnabled && detailCovering?.caps && parentNode ? state.nodes : null,
  )
  useRoofCoveringDetail(
    ref,
    material,
    detailCovering,
    detailEnabled,
    undefined,
    parentNode,
    capNodes,
  )

  useLayoutEffect(() => {
    if (glazed && ref.current) syncGlazedRoofShadow(ref.current, material)
  }, [glazed, material])

  useEffect(() => {
    return () => {
      placeholderGeometry.dispose()
      shadowPlaceholder.dispose()
    }
  }, [placeholderGeometry, shadowPlaceholder])

  return (
    <mesh
      castShadow={!glazed}
      receiveShadow
      geometry={placeholderGeometry}
      material={material}
      position={node.position}
      ref={ref}
      rotation-y={node.rotation}
      visible={node.visible}
      {...handlers}
    >
      <mesh
        name="glazed-roof-shadow"
        userData={{ pascalExport: 'strip' }}
        geometry={shadowPlaceholder}
        layers={SHADOW_ONLY_LAYER}
        castShadow
        visible={glazed}
        raycast={() => {}}
      >
        <meshBasicMaterial />
      </mesh>
    </mesh>
  )
}

export default RoofSegmentRenderer
