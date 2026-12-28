import { type AnyNodeId, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'
import { EDITOR_LAYER } from '../../../lib/constants'
import { drawingSurface, drawingSurfaceId } from '../../../lib/drawing-surface'
import useEditor from '../../../store/use-editor'

/** What a tool draws on instead of a floor holds for one session there: leaving the floor drops it. */
export function useDrawnSurfaceStorey() {
  const tool = useEditor((s) => s.tool)
  const hostId = useEditor((s) => drawingSurfaceId(s.tool ?? undefined))
  const levelId = useViewer((s) => s.selection.levelId)
  const elsewhere = useScene(
    (s) => typeof hostId === 'string' && s.nodes[hostId as AnyNodeId]?.parentId !== levelId,
  )
  useEffect(() => {
    if (!tool || !elsewhere) return
    const { supportSurfaceNodeId: _host, ...rest } = useEditor.getState().toolDefaults[tool] ?? {}
    useEditor.getState().setToolDefaults(tool, rest)
  }, [tool, elsewhere])
}

/** The corners of what the armed tool draws on instead of a floor: a deck its railing goes round. */
export function DrawingSurfaceCorners() {
  const hostId = useEditor((s) => drawingSurfaceId(s.tool ?? undefined))
  const levelId = useViewer((s) => s.selection.levelId)
  const levelMode = useViewer((s) => s.levelMode)
  useScene((s) => {
    const surface = drawingSurface(s.nodes, hostId, levelId, levelMode)
    return surface ? surface.levelElevation + surface.elevation : null
  })
  useScene((s) => (typeof hostId === 'string' ? s.nodes[hostId as AnyNodeId] : undefined))
  const surface = drawingSurface(undefined, hostId, levelId, levelMode)
  return surface?.boundary.map(([x, z], index) => (
    <mesh
      key={index}
      layers={EDITOR_LAYER}
      position={[x!, surface.levelElevation + surface.elevation + 0.025, z!]}
      renderOrder={2}
    >
      <sphereGeometry args={[0.045, 12, 8]} />
      <meshBasicMaterial color="#f97316" depthTest={false} opacity={0.8} transparent />
    </mesh>
  ))
}
