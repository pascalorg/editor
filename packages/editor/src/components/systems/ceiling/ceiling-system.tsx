import {
  type AnyNode,
  type AnyNodeId,
  sceneRegistry,
  servesAsRoofLevel,
  useScene,
} from '@pascal-app/core'
import { isProceduralItem } from '@pascal-app/core/procedural-items'
import { useViewer } from '@pascal-app/viewer'
import { useEffect, useState } from 'react'
import { type BufferGeometry, Color, type Material, Mesh } from 'three'
import useEditor from '../../../store/use-editor'
import useInteractionScope, { useMovingNode } from '../../../store/use-interaction-scope'

const CEILING_GRID_HIGHLIGHT_COLOR = '#ffffff'
const CEILING_GRID_BASE_MATERIAL_KEY = '__pascalCeilingGridBaseMaterial'
const CEILING_GRID_HIGHLIGHT_MATERIAL_KEY = '__pascalCeilingGridHighlightMaterial'

type CeilingGridUserData = {
  [CEILING_GRID_BASE_MATERIAL_KEY]?: Material | Material[]
  [CEILING_GRID_HIGHLIGHT_MATERIAL_KEY]?: Material | Material[]
}

type HighlightableMaterial = Material & {
  color?: Color
  depthWrite?: boolean
  needsUpdate?: boolean
  opacity?: number
  transparent?: boolean
}

function cloneCeilingGridHighlightMaterial(material: Material | Material[]): Material | Material[] {
  const cloneOne = (entry: Material): Material => {
    const clone = entry.clone() as HighlightableMaterial
    if (clone.color instanceof Color) {
      clone.color.set(CEILING_GRID_HIGHLIGHT_COLOR)
    }
    clone.depthWrite = false
    clone.opacity = 1
    clone.transparent = true
    clone.needsUpdate = true
    return clone
  }

  return Array.isArray(material) ? material.map(cloneOne) : cloneOne(material)
}

function disposeMaterial(material: Material | Material[] | undefined) {
  if (!material) return
  const materials = Array.isArray(material) ? material : [material]
  for (const entry of materials) {
    entry.dispose()
  }
}

function setCeilingGridHighlighted(ceilingGrid: Mesh, highlighted: boolean) {
  const userData = ceilingGrid.userData as CeilingGridUserData

  if (highlighted) {
    if (!userData[CEILING_GRID_BASE_MATERIAL_KEY]) {
      userData[CEILING_GRID_BASE_MATERIAL_KEY] = ceilingGrid.material
      userData[CEILING_GRID_HIGHLIGHT_MATERIAL_KEY] = cloneCeilingGridHighlightMaterial(
        ceilingGrid.material,
      )
    }

    const highlightMaterial = userData[CEILING_GRID_HIGHLIGHT_MATERIAL_KEY]
    if (highlightMaterial) {
      ceilingGrid.material = highlightMaterial
    }
    return
  }

  const baseMaterial = userData[CEILING_GRID_BASE_MATERIAL_KEY]
  if (baseMaterial) {
    ceilingGrid.material = baseMaterial
  }
  disposeMaterial(userData[CEILING_GRID_HIGHLIGHT_MATERIAL_KEY])
  delete userData[CEILING_GRID_BASE_MATERIAL_KEY]
  delete userData[CEILING_GRID_HIGHLIGHT_MATERIAL_KEY]
}

/**
 * The "Ceilings" setting that applies on `levelId`: the roof level's, on until turned off; the
 * floor plans', off until turned on. On, ceilings read as solid from above too.
 */
export function useCeilingsSetting(levelId: string | null | undefined): {
  onRoofLevel: boolean
  shown: boolean
  setShown: (show: boolean) => void
} {
  const onRoofLevel = useScene((state) => {
    const level = levelId ? state.nodes[levelId as AnyNodeId] : undefined
    return level?.type === 'level' && servesAsRoofLevel(state.nodes, level)
  })
  const shown = useEditor((state) => (onRoofLevel ? state.showRoofCeilings : state.showCeilings))
  const setRoof = useEditor((state) => state.setShowRoofCeilings)
  const setFloor = useEditor((state) => state.setShowCeilings)
  return { onRoofLevel, shown, setShown: onRoofLevel ? setRoof : setFloor }
}

function useIsCeilingToolActive(): boolean {
  const tool = useEditor((state) => state.tool)
  const selectedItem = useEditor((state) => state.selectedItem)
  const movingNode = useMovingNode()
  return (
    tool === 'ceiling' ||
    selectedItem?.attachTo === 'ceiling' ||
    (movingNode?.type === 'item' && movingNode?.asset?.attachTo === 'ceiling') ||
    (isProceduralItem(movingNode) && movingNode.recipe.mounting?.attachTo === 'ceiling')
  )
}

/**
 * Whether the viewer draws ceiling tops (`showCeilingTops`), from the level's Ceilings setting.
 * Mounted once by the editor, outside the canvases: the editor and preview viewers each mount a
 * `CeilingSystem`, and two writers each turning the tops off on unmount raced.
 */
export const CeilingTopsSync = () => {
  const activeLevelId = useViewer((state) => state.selection.levelId)
  const ceilingsShown = useCeilingsSetting(activeLevelId).shown
  const isPreviewMode = useEditor((state) => state.isPreviewMode)
  const isCaptureMode = useEditor((state) => state.isCaptureMode)
  const isCeilingToolActive = useIsCeilingToolActive()
  // Placing on a ceiling looks through it from above, so the tops step aside; preview and
  // captures keep the open look.
  const showTops = ceilingsShown && !isCeilingToolActive && !isPreviewMode && !isCaptureMode
  useEffect(() => {
    useViewer.getState().setShowCeilingTops(showTops)
    return () => useViewer.getState().setShowCeilingTops(false)
  }, [showTops])
  return null
}

const isCeiling = (node?: AnyNode | null) => node?.type === 'ceiling'

export const CeilingSystem = () => {
  const [ceilings, setCeilings] = useState(() => useScene.document.byKind('ceiling'))
  useEffect(() => {
    const refresh = () => setCeilings(useScene.document.byKind('ceiling'))
    refresh()
    const stop = useScene.document.subscribe(({ kind, patch }) => {
      if (
        kind === 'load' ||
        patch.nodeCreates.some(({ node }) => isCeiling(node)) ||
        patch.nodeDeletes.some(({ node }) => isCeiling(node)) ||
        patch.nodeUpdates.some(
          ({ id, data, removeFields }) =>
            ('parentId' in data || removeFields?.includes('parentId')) &&
            isCeiling(useScene.document.get(id)),
        )
      )
        refresh()
    })
    const mounted = sceneRegistry.onMountChange((id) => {
      if (isCeiling(useScene.document.get(id as AnyNodeId))) refresh()
    })
    return () => {
      stop()
      mounted()
    }
  }, [])
  const selectedIds = useViewer((state) => state.selection.selectedIds)
  const activeLevelId = useViewer((state) => state.selection.levelId)
  const hoveredId = useViewer((state) => state.hoveredId)
  // A pending gesture (polygon/handle drag, reshape, move) must not flash the
  // ceiling grid when the pointer strays over a ceiling — spatial hover events
  // keep firing during host drags by design (see use-node-events), so the
  // reveal is gated here, on the consumer.
  const inputDragging = useViewer((state) => state.inputDragging)
  const scopeIdle = useInteractionScope((state) => state.scope.kind === 'idle')
  const isCeilingToolActive = useIsCeilingToolActive()

  useEffect(() => {
    const nodes = useScene.getState().nodes
    const hoveredNode = hoveredId ? nodes[hoveredId as AnyNodeId] : null
    const hoveredCeilingId =
      isCeiling(hoveredNode) && scopeIdle && !inputDragging ? hoveredNode.id : null

    const levelsToShowCeilings = new Set<string>()

    if (isCeilingToolActive && activeLevelId) {
      levelsToShowCeilings.add(activeLevelId)
    }

    for (const id of selectedIds) {
      // Only treat a directly-selected ceiling as "reveal the grid"; a
      // selected descendant (e.g. a freshly-placed ceiling light) used to
      // count too, which left the opaque grid overlay covering the room
      // even after the user moved on. With the grid still in front, every
      // subsequent click in 3D hit the grid mesh (its `useNodeEvents`
      // handlers re-selected the ceiling) instead of the items below.
      const selectedNode = nodes[id as AnyNodeId]
      if (!isCeiling(selectedNode)) continue

      let currentId: string | null = selectedNode.parentId as string | null
      let levelId: string | null = null
      while (currentId && nodes[currentId as AnyNodeId]) {
        const node = nodes[currentId as AnyNodeId]
        if (node?.type === 'level') {
          levelId = node.id
          break
        }
        currentId = node?.parentId as string | null
      }

      if (levelId) {
        levelsToShowCeilings.add(levelId)
      }
    }

    const grids = new Map<string, boolean>()
    // Grid intent belongs to the document, even before a compiler ticket publishes.
    ceilings.forEach(({ id: ceiling }) => {
      let belongsToVisibleLevel = false
      let currentId: string | null = ceiling

      while (currentId && nodes[currentId as AnyNodeId]) {
        const node = nodes[currentId as AnyNodeId]
        if (node && levelsToShowCeilings.has(node.id)) {
          belongsToVisibleLevel = true
          break
        }
        currentId = node?.parentId as string | null
      }

      const shouldHighlightGrid = ceiling === hoveredCeilingId
      const shouldShowGrid =
        shouldHighlightGrid ||
        belongsToVisibleLevel ||
        (levelsToShowCeilings.size === 0 && isCeilingToolActive)

      if (shouldShowGrid) grids.set(ceiling, shouldHighlightGrid)
      const mesh = sceneRegistry.mounted.get(ceiling) as Mesh | undefined
      if (!mesh?.isMesh) return
      let ceilingGrid = mesh.getObjectByName('ceiling-grid') as Mesh | undefined
      if (shouldShowGrid) {
        if (!ceilingGrid) {
          const topMaterial = mesh.userData.ceilingTopMaterial as Material | undefined
          const fullGeo =
            (mesh.userData.__ceilingFullGeometry as BufferGeometry | undefined) ?? mesh.geometry
          if (!topMaterial || !fullGeo) return
          ceilingGrid = new Mesh(fullGeo, topMaterial)
          ceilingGrid.name = 'ceiling-grid'
          mesh.add(ceilingGrid)
        }
        setCeilingGridHighlighted(ceilingGrid, shouldHighlightGrid)
        ceilingGrid.visible = true
        ceilingGrid.scale.setScalar(1)
      } else if (ceilingGrid) {
        setCeilingGridHighlighted(ceilingGrid, false)
        ceilingGrid.removeFromParent()
      }
    })
    const previous = useViewer.getState().ceilingGrids
    if (grids.size || previous?.size) useViewer.setState({ ceilingGrids: grids })
  }, [
    ceilings,
    isCeilingToolActive,
    selectedIds,
    activeLevelId,
    hoveredId,
    scopeIdle,
    inputDragging,
  ])
  useEffect(
    () => () => {
      if (useViewer.getState().ceilingGrids?.size) useViewer.setState({ ceilingGrids: undefined })
    },
    [],
  )
  return null
}
