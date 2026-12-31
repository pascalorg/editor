'use client'

import {
  type AnyNode,
  type AnyNodeId,
  drawsApartFromRoof,
  type RoofNode,
  type RoofSegmentNode,
  roofFaceOf,
  shownNode,
  useDrawnOverrides,
  useLiveNode,
  useRegistry,
  useRegistryVersion,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import {
  getRoofMaterialArray,
  isRevealAssembling,
  NodeRenderer,
  subscribeRevealAssembling,
  useLevelWallRefs,
  useNodeEvents,
  useViewer,
} from '@pascal-app/viewer'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type * as THREE from 'three'
import { useShallow } from 'zustand/react/shallow'
import { createPlaceholderGeometry } from '../shared/placeholder-geometry'
import { supportsRoofCovering } from './covering-detail'
import { getRoofDebugMaterials, getRoofMaterials } from './roof-materials'
import { useRoofCoveringDetail } from './use-covering-detail'

export const RoofRenderer = ({ node: rawNode }: { node: RoofNode }) => {
  const ref = useRef<THREE.Group>(null!)
  const node = useLiveNode(rawNode)

  useRegistry(node.id, 'roof', ref)
  useLayoutEffect(() => {
    useScene.getState().markDirty(node.id)
  }, [node.id])

  // A roof an agent builds assembles: its segments drop in drawn apart, then
  // the merged shell (built meanwhile) takes over. Imperative and synchronous,
  // so a capture that ends the reveal sees the whole shell in the same tick.
  useLayoutEffect(() => {
    const group = ref.current
    const show = (assembling: boolean) => {
      const merged = group.getObjectByName('merged-roof')
      const wrapper = group.getObjectByName('segments-wrapper')
      const elements = group.getObjectByName('roof-elements')
      if (merged) merged.visible = !assembling
      if (wrapper) wrapper.visible = assembling
      if (elements) elements.visible = !assembling
      if (assembling || !wrapper) return
      // Hidden meshes still meet rays: back to empty placeholders, as after a reload.
      for (const child of wrapper.children) {
        const mesh = child as THREE.Mesh
        if (!mesh.isMesh || mesh.geometry?.userData.placeholder) continue
        mesh.geometry?.dispose()
        mesh.geometry = createPlaceholderGeometry(4)
      }
    }
    if (isRevealAssembling(node.id)) show(true)
    return subscribeRevealAssembling(node.id, show)
  }, [node.id])

  const handlers = useNodeEvents(node, 'roof')
  const debugColors = useViewer((s) => s.debugColors)
  const shading = useViewer((s) => s.shading)
  const textures = useViewer((s) => s.textures)
  const colorPreset = useViewer((s) => s.colorPreset)
  const sceneTheme = useViewer((s) => s.sceneTheme)

  // Collect roof element IDs (chimneys, skylights, etc.) hosted by any segment.
  // Rendered outside segments-wrapper (invisible during normal mode) so elements
  // stay visible at all times.
  const readElementIds = (segmentOf: (id: string) => AnyNode | undefined) =>
    (node.children ?? []).flatMap((segmentId) => {
      const segment = segmentOf(segmentId)
      return segment?.type === 'roof-segment' ? ((segment.children ?? []) as AnyNodeId[]) : []
    })
  // The stored segments are read through the selector's own record: that is what subscribes to them.
  useSceneNodeSelector(useShallow((nodes) => readElementIds((id) => nodes[id])))
  const roofElementIds = useDrawnOverrides(useShallow(() => readElementIds(shownNode)))

  // Faces of other kinds (`capabilities.roofs`: a plugin's roof planes) render as their own kind,
  // in the roof's frame, beside the shell its segments merge into. A plugin registers its kinds
  // after the first mount: the version re-reads them.
  useRegistryVersion()
  const faceIds = useScene(
    useShallow(
      (state) =>
        (node.children ?? []).filter((childId) =>
          roofFaceOf(state.nodes[childId as AnyNodeId]),
        ) as AnyNodeId[],
    ),
  )

  // Segments that carry their own material/preset are rendered outside the
  // segments-wrapper so they stay visible after edit mode exits — the merged
  // shell skips them (see updateMergedRoofGeometry) to avoid overdraw.
  //
  // Two separate selectors: `useShallow` walks arrays element-wise but only
  // walks the *outer* keys of a returned object, so nested arrays inside an
  // object compare by reference and trigger an infinite re-render loop.
  const paintedSegmentIds = useSceneNodeSelector(
    useShallow((nodes) => {
      const ids: AnyNodeId[] = []
      for (const segmentId of node.children ?? []) {
        const seg = nodes[segmentId as AnyNodeId]
        if (seg?.type !== 'roof-segment') continue
        if (drawsApartFromRoof(seg)) ids.push(segmentId as AnyNodeId)
      }
      return ids
    }),
  )
  const unpaintedSegmentIds = useSceneNodeSelector(
    useShallow((nodes) => {
      const ids: AnyNodeId[] = []
      for (const segmentId of node.children ?? []) {
        const seg = nodes[segmentId as AnyNodeId]
        if (seg?.type !== 'roof-segment') continue
        if (!drawsApartFromRoof(seg)) ids.push(segmentId as AnyNodeId)
      }
      return ids
    }),
  )

  // 4 groups map 1:1 to the roof's 4-material array (see getRoofMaterialArray).
  const placeholderGeometry = useMemo(() => createPlaceholderGeometry(4), [])

  // The gable band is clad like the walls below it (their assemblies).
  const { cladding: wallCladdingRef, face: wallFaceRef } = useLevelWallRefs(node.parentId)
  const sceneMaterials = useScene((state) => state.materials)
  const customMaterial = useMemo(
    () =>
      getRoofMaterialArray(
        node,
        shading,
        textures,
        colorPreset,
        sceneTheme,
        wallCladdingRef,
        sceneMaterials,
        wallFaceRef,
      ),
    [
      node,
      shading,
      textures,
      colorPreset,
      sceneTheme,
      wallCladdingRef,
      sceneMaterials,
      wallFaceRef,
    ],
  )

  const material = debugColors
    ? getRoofDebugMaterials(shading)
    : customMaterial || getRoofMaterials(shading, textures, colorPreset)
  // The merged shell wears its covering's near detail only when every segment supports it.
  const coveringSupported = useSceneNodeSelector(
    (nodes) =>
      node.children.length > 0 &&
      node.children.every((id) => {
        const segment = nodes[id]
        return (
          segment?.type === 'roof-segment' && supportsRoofCovering(segment, node.covering?.profile)
        )
      }),
  )
  const readConical = (segmentOf: (id: string) => AnyNode | undefined) =>
    node.children.flatMap((id): RoofSegmentNode[] => {
      const segment = segmentOf(id)
      return segment?.type === 'roof-segment' && segment.roofType === 'conical' ? [segment] : []
    })
  useSceneNodeSelector(useShallow((nodes) => readConical((id) => nodes[id])))
  const conicalSegments = useDrawnOverrides(useShallow(() => readConical(shownNode)))
  useRoofCoveringDetail(
    ref,
    material,
    node.covering,
    coveringSupported && !debugColors && textures && shading === 'rendered',
    'merged-roof',
    node,
    conicalSegments,
  )
  // The roof system swaps in the shell it builds; that goes with the mesh.
  const shell = useRef<THREE.Mesh>(null!)
  useEffect(() => {
    const mesh = shell.current
    return () => {
      placeholderGeometry.dispose()
      mesh.geometry.dispose()
    }
  }, [placeholderGeometry])

  return (
    <group
      position={node.position}
      ref={ref}
      rotation-y={node.rotation}
      visible={node.visible}
      {...handlers}
    >
      <mesh
        castShadow
        geometry={placeholderGeometry}
        material={material}
        name="merged-roof"
        receiveShadow
        ref={shell}
      />
      <group name="segments-wrapper" visible={false}>
        {unpaintedSegmentIds.map((childId) => (
          <NodeRenderer key={childId} nodeId={childId} />
        ))}
      </group>
      <group name="painted-segments">
        {paintedSegmentIds.map((childId) => (
          <NodeRenderer key={childId} nodeId={childId} />
        ))}
      </group>
      <group name="roof-elements">
        {roofElementIds.map((childId) => (
          <NodeRenderer key={childId} nodeId={childId} />
        ))}
      </group>
      <group name="roof-faces">
        {faceIds.map((childId) => (
          <NodeRenderer key={childId} nodeId={childId} />
        ))}
      </group>
    </group>
  )
}

export default RoofRenderer
