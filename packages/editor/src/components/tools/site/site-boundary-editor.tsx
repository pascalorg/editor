import {
  emitter,
  type SiteNode,
  useLiveNodeOverrides,
  useNodesOfKind,
  useScene,
} from '@pascal-app/core'
import { selectSceneRoot } from '@pascal-app/core/site-placement'
import { useCallback, useEffect, useRef, useState } from 'react'
import { sfxEmitter } from '../../../lib/sfx-bus'
import { SITE_BOUNDARY_DRAG_LABEL } from '../../../lib/site-boundary'
import useEditor, { selectSiteFloorplanContext } from '../../../store/use-editor'
import useInteractionScope from '../../../store/use-interaction-scope'
import { ARROW_COLOR } from '../../editor/node-arrow-handles'
import { PolygonEditor } from '../shared/polygon-editor'

export const SiteBoundaryEditor: React.FC = () => {
  const sites = useNodesOfKind('site')
  const rootNodeIds = useScene((state) => (sites.length > 1 ? state.rootNodeIds : null))
  const updateNode = useScene((state) => state.updateNode)
  const phase = useEditor((state) => state.phase)
  const mode = useEditor((state) => state.mode)
  const [hoveredVertex, setHoveredVertex] = useState<number | null>(null)
  const [hoveredMidpoint, setHoveredMidpoint] = useState<number | null>(null)

  const site = selectSceneRoot(sites, rootNodeIds)
  const siteId = site?.id
  const isSiteEditing = phase === 'site'
  const showSiteHandles = isSiteEditing || mode === 'select'
  const isSiteBoundaryHighlighted =
    isSiteEditing || hoveredVertex !== null || hoveredMidpoint !== null
  const [isDraggingSiteBoundary, setIsDraggingSiteBoundary] = useState(false)
  const isDraggingSiteBoundaryRef = useRef(false)
  const livePolygon = useLiveNodeOverrides(
    useCallback(
      (state) => {
        if (!siteId) return null
        return (state.overrides.get(siteId)?.polygon as SiteNode['polygon'] | undefined) ?? null
      },
      [siteId],
    ),
  )
  const displayPolygon =
    !(isDraggingSiteBoundary || isDraggingSiteBoundaryRef.current) && livePolygon?.points
      ? livePolygon.points
      : site?.polygon?.points

  const handlePolygonChange = useCallback(
    (newPolygon: Array<[number, number]>) => {
      if (site) {
        updateNode(site.id, {
          polygon: {
            type: 'polygon',
            points: newPolygon,
          },
        })
      }
    },
    [site, updateNode],
  )

  const handlePolygonPreview = useCallback(
    (previewPolygon: ReadonlyArray<readonly [number, number]> | null) => {
      if (!siteId) return

      if (!previewPolygon) {
        useLiveNodeOverrides.getState().clearFields(siteId, ['polygon'])
        return
      }

      useLiveNodeOverrides.getState().set(siteId, {
        polygon: {
          type: 'polygon',
          points: previewPolygon.map(([x, z]) => [x, z] as [number, number]),
        },
      })
    },
    [siteId],
  )

  const handleSiteBoundaryDragChange = useCallback(
    (isDragging: boolean) => {
      isDraggingSiteBoundaryRef.current = isDragging
      setIsDraggingSiteBoundary(isDragging)

      if (!siteId) return

      if (isDragging) {
        useInteractionScope
          .getState()
          .begin({ kind: 'handle-drag', nodeId: siteId, handle: SITE_BOUNDARY_DRAG_LABEL })
      } else {
        const scope = useInteractionScope.getState().scope
        const activeHandleDrag =
          scope.kind === 'handle-drag' ? { nodeId: scope.nodeId, label: scope.handle } : null
        if (
          activeHandleDrag?.nodeId === siteId &&
          activeHandleDrag.label === SITE_BOUNDARY_DRAG_LABEL
        ) {
          useInteractionScope.getState().endIf((sc) => sc.kind === 'handle-drag')
        }
      }

      if (!isDragging) {
        useLiveNodeOverrides.getState().clearFields(siteId, ['polygon'])
      }
    },
    [siteId],
  )

  useEffect(
    () => () => {
      if (!siteId) return
      const scope = useInteractionScope.getState().scope
      const activeHandleDrag =
        scope.kind === 'handle-drag' ? { nodeId: scope.nodeId, label: scope.handle } : null
      if (
        activeHandleDrag?.nodeId === siteId &&
        activeHandleDrag.label === SITE_BOUNDARY_DRAG_LABEL
      ) {
        useInteractionScope.getState().endIf((sc) => sc.kind === 'handle-drag')
      }
      useLiveNodeOverrides.getState().clearFields(siteId, ['polygon'])
      isDraggingSiteBoundaryRef.current = false
    },
    [siteId],
  )

  useEffect(() => {
    if (isSiteEditing && siteId) {
      selectSiteFloorplanContext()
    }
  }, [isSiteEditing, siteId])

  const activateSiteEditing = useCallback(() => {
    isDraggingSiteBoundaryRef.current = true
    setIsDraggingSiteBoundary(true)
    const editor = useEditor.getState()
    // A boundary drag takes ownership away from the terrain brush. Going
    // through setMode releases the sustained sculpting scope before the
    // PolygonEditor begins its handle-drag scope.
    if (editor.mode !== 'select') editor.setMode('select')
    if (editor.phase !== 'site') editor.setPhase('site')
    selectSiteFloorplanContext()
  }, [])

  const exitSiteEditing = useCallback(() => {
    const editor = useEditor.getState()
    editor.setPhase('building')
    editor.setMode('select')
  }, [])

  useEffect(() => {
    // Terrain sculpting also lives in the site phase so its corners stay
    // available, but its ordinary terrain clicks belong to the brush. Only
    // select mode treats an empty site-grid click as "leave site editing".
    if (!isSiteEditing || mode !== 'select') return

    const onGridClick = () => {
      const editor = useEditor.getState()
      if (editor.phase !== 'site' || editor.mode !== 'select') return
      exitSiteEditing()
    }

    emitter.on('grid:click', onGridClick)
    return () => {
      emitter.off('grid:click', onGridClick)
    }
  }, [exitSiteEditing, isSiteEditing, mode])

  if (!displayPolygon || displayPolygon.length < 3) return null
  if (!showSiteHandles) return null

  return (
    <PolygonEditor
      color={isSiteBoundaryHighlighted ? ARROW_COLOR : '#10b981'}
      minVertices={3}
      onBeforeVertexDrag={activateSiteEditing}
      onDragCancel={exitSiteEditing}
      onDragCommit={() => {
        sfxEmitter.emit('sfx:item-place')
        exitSiteEditing()
      }}
      onDragStart={() => sfxEmitter.emit('sfx:item-pick')}
      onDragStateChange={handleSiteBoundaryDragChange}
      onMidpointHoverChange={setHoveredMidpoint}
      onPolygonChange={handlePolygonChange}
      onPolygonPreview={handlePolygonPreview}
      onVertexHoverChange={setHoveredVertex}
      polygon={displayPolygon}
      quiet={!isSiteEditing}
      showBorderLine={isSiteBoundaryHighlighted}
      showMidpointHandles={showSiteHandles}
    />
  )
}
