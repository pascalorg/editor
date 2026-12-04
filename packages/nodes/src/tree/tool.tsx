'use client'

import { resolveSiteGround, usePascalI18n } from '@pascal-app/core'
import {
  clearGroundGridCursor,
  useEditor,
  useRegistryToolContext,
  visibleScene,
} from '@pascal-app/editor'
import { Html } from '@react-three/drei'
import { createPortal, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Mesh, MeshStandardMaterial, Object3D } from 'three'
import { GardenGhost, GardenToolTarget } from '../shared/garden-draft-preview'
import { applyGhost } from '../shared/ghost-materials'
import { siteFrame } from '../shared/site-frame'
import { useSiteGroundNavigationGuard } from '../shared/site-ground-navigation'
import { buildTreeGeometry, disposeTreeResources } from './geometry'
import { drawTreeSeed, ownsTreePlacement, previewTree, treePlacementRefusal } from './placement'
import { installTreePlacementInput } from './placement-input'
import { treePlacementMessage } from './placement-message'
import { useTreePlacementScope } from './placement-scope'

type PlacementRefusal = { code: string; at: [number, number] }
type Point = [number, number]

function useTreePlacementInput(
  context: ReturnType<typeof useRegistryToolContext>,
  onRefusal: (refusal: PlacementRefusal | null) => void,
  onTarget: (point: Point | null) => void,
  seed: number,
) {
  const camera = useThree((state) => state.camera)
  const canvas = useThree((state) => state.gl.domElement)
  const navigationAllows = useSiteGroundNavigationGuard()
  useEffect(() => {
    const uninstall = installTreePlacementInput({
      canvas,
      camera,
      sceneApi: context.sceneApi,
      activeLevelId: context.activeLevelId,
      selectNode: context.selectNode,
      owns: (event) =>
        ownsTreePlacement('3d', event.target) &&
        !context.isCameraDragging() &&
        navigationAllows(event),
      seed,
      onTarget,
      onRefusal,
      onPlanted: () => {
        useEditor.getState().setTool(null)
        useEditor.getState().setMode('select')
      },
    })
    const stopViewWatch = useEditor.subscribe((state, before) => {
      if (visibleScene(state) !== visibleScene(before)) {
        clearGroundGridCursor()
        onRefusal(null)
        onTarget(null)
      }
    })
    return () => {
      uninstall()
      clearGroundGridCursor()
      stopViewWatch()
    }
  }, [
    context.sceneApi,
    context.activeLevelId,
    context.selectNode,
    context.isCameraDragging,
    navigationAllows,
    onRefusal,
    onTarget,
    seed,
    camera,
    canvas,
  ])
}

/**
 * The tree a click would plant, as a body for the ghost: the tree's own geometry, built once,
 * with its foot at the group's origin (the tool moves it over the ground).
 */
function treeGhost(
  nodes: Parameters<typeof previewTree>[0],
  siteId: string | undefined,
  seed: number,
): Object3D | null {
  const tree = previewTree(nodes, siteId, seed)
  if (!tree) return null
  const root = buildTreeGeometry(tree)
  root.traverse((object) => {
    const mesh = object as Mesh<Mesh['geometry'], MeshStandardMaterial>
    if (!mesh.isMesh) return
    mesh.userData.leafCutoff = mesh.material.alphaTest
    mesh.position.y = 0
    mesh.castShadow = false
    mesh.receiveShadow = false
  })
  return root
}

/**
 * The editor's ghost treatment (`applyGhost`: green where the click will plant, red where it is
 * refused), on the ghost's own copies of the tree's material. The leaf cut-off follows the
 * ghost's opacity, or the translucent leaves would fall under it and the crown vanish.
 */
function tintTreeGhost(root: Object3D, refused: boolean) {
  const release = applyGhost(root, { invalid: refused, valid: !refused })
  root.traverse((object) => {
    const mesh = object as Mesh<Mesh['geometry'], MeshStandardMaterial>
    if (!mesh.isMesh || typeof mesh.userData.leafCutoff !== 'number') return
    mesh.material.alphaTest = mesh.userData.leafCutoff * mesh.material.opacity
  })
  return release
}

/** Keep the same point object while the landing point has not moved, so a still pointer redraws nothing. */
const samePoint = (next: Point | null) => (current: Point | null) =>
  current && next && current[0] === next[0] && current[1] === next[1] ? current : next

export default function TreeTool() {
  useTreePlacementScope()
  const i18n = usePascalI18n()
  const scene = useThree((state) => state.scene)
  const context = useRegistryToolContext()
  const [refusal, setRefusal] = useState<PlacementRefusal | null>(null)
  const [target, setTarget] = useState<Point | null>(null)
  const showTarget = useCallback((point: Point | null) => setTarget(samePoint(point)), [])
  // The tree a click plants is the one shown: drawn once, when the tool is taken.
  const [seed] = useState(drawTreeSeed)
  useTreePlacementInput(context, setRefusal, showTarget, seed)
  const frame = siteFrame(context.sceneApi, context.activeLevelId)
  const siteId = frame?.site.id
  const ground = resolveSiteGround(siteId, context.sceneApi.nodes())
  const ghost = useMemo(
    () => treeGhost(context.sceneApi.nodes(), siteId, seed),
    [context.sceneApi, siteId, seed],
  )
  useEffect(
    () => () => {
      if (ghost) disposeTreeResources(ghost)
    },
    [ghost],
  )
  // Red where the operation would refuse the tree (inside a house), green where it will stand.
  const refusedHere =
    target !== null && treePlacementRefusal(context.sceneApi.nodes(), siteId, target) !== null
  useEffect(() => (ghost ? tintTreeGhost(ghost, refusedHere) : undefined), [ghost, refusedHere])
  // ToolManager mounts under the active building; the Site-space target must not inherit it.
  return createPortal(
    <group userData={{ pascalExport: 'strip' }}>
      <GardenToolTarget at={target} ground={ground} />
      <GardenGhost at={target} ground={ground} object={ghost} />
      {refusal && (
        <Html
          position={[
            refusal.at[0],
            ground.heightAt(refusal.at[0], refusal.at[1]) + 0.2,
            refusal.at[1],
          ]}
          style={{ pointerEvents: 'none', width: 260 }}
        >
          <p className="rounded-lg bg-background p-2 text-xs text-foreground" role="status">
            {treePlacementMessage(refusal.code, i18n)}
          </p>
        </Html>
      )}
    </group>,
    scene,
  )
}
