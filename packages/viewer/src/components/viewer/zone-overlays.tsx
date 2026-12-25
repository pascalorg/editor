'use client'

import { polygonBounds, sceneRegistry, type ZoneNode } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react'
import { Box3, Frustum, Matrix4, Vector3 } from 'three'
import { requestViewerFrame } from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'

// Only the working level participates. Limit new allocations per frame, even on a cold view.
const OVERLAYS = 96
const LABELS = 32
const MOUNTS = 12
type Display = 'hidden' | 'shape' | 'label'
type Candidate = {
  levelId: string
  bounds: Box3
  show: (display: Display) => void
  display: Display
  distance: number
}

class ZoneBudget {
  readonly candidates = new Map<string, Candidate>()
  readonly visible = new Set<string>()
  private readonly levels = new Map<
    string,
    { count: number; projection: Matrix4; frustum: Frustum }
  >()
  private readonly view = new Matrix4()
  private readonly current = new Matrix4()
  private selected?: string | null
  private pending: [string, Candidate][] = []
  dirty = true

  register(id: string, levelId: string, show: Candidate['show']) {
    let level = this.levels.get(levelId)
    if (!level) {
      level = { count: 0, projection: new Matrix4(), frustum: new Frustum() }
      this.levels.set(levelId, level)
    }
    level.count++
    this.candidates.set(id, { levelId, bounds: new Box3(), show, display: 'hidden', distance: 0 })
    return () => {
      this.candidates.delete(id)
      this.visible.delete(id)
      if (!--level.count) this.levels.delete(levelId)
      this.dirty = true
    }
  }

  setBounds({ id, polygon }: ZoneNode) {
    const { bounds } = this.candidates.get(id)!
    const rect = polygonBounds(polygon)
    bounds.min.set(rect.minX, 0, rect.minZ)
    bounds.max.set(rect.maxX, 3, rect.maxZ)
    this.dirty = true
    requestViewerFrame('zone-overlays')
  }

  update(camera: import('three').Camera) {
    if (!this.candidates.size) return
    const { zoneId } = useViewer.getState().selection
    camera.updateWorldMatrix(true, false)
    this.view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    for (const [id, level] of this.levels) {
      const frame = sceneRegistry.mounted.get(id)
      this.current.copy(this.view)
      if (frame) {
        frame.updateWorldMatrix(true, false)
        this.current.multiply(frame.matrixWorld)
      }
      if (!this.dirty && level.projection.equals(this.current)) continue
      level.projection.copy(this.current)
      level.frustum.setFromProjectionMatrix(
        this.current,
        camera.coordinateSystem,
        camera.reversedDepth,
      )
      this.dirty = true
    }
    if (this.dirty || this.selected !== zoneId) {
      this.dirty = false
      this.selected = zoneId
      const center = new Vector3()
      const inView: [string, Candidate][] = []
      for (const [id, entry] of this.candidates) {
        const { frustum, projection } = this.levels.get(entry.levelId)!
        if (!frustum.intersectsBox(entry.bounds)) continue
        entry.bounds.getCenter(center).applyMatrix4(projection)
        entry.distance = id === zoneId ? -1 : center.x ** 2 + center.y ** 2
        inView.push([id, entry])
      }
      inView.sort((a, b) => a[1].distance - b[1].distance)
      this.pending = inView.slice(0, OVERLAYS)
      // Release labels before spending this frame's allocation budget on new ones.
      const next = new Map(this.pending.map(([id], index) => [id, index]))
      for (const id of this.visible) {
        const rank = next.get(id)
        const entry = this.candidates.get(id)!
        if (rank === undefined) {
          entry.display = 'hidden'
          entry.show('hidden')
          this.visible.delete(id)
        } else if (rank >= LABELS && entry.display === 'label') {
          entry.display = 'shape'
          entry.show('shape')
        }
      }
    }
    let mounted = 0
    for (const [index, [id, entry]] of this.pending.entries()) {
      const display = index < LABELS ? 'label' : 'shape'
      if (entry.display === display) continue
      if (mounted === MOUNTS) {
        requestViewerFrame('zone-overlays')
        return
      }
      if (entry.display === 'hidden' || display === 'label') mounted++
      entry.display = display
      entry.show(display)
      this.visible.add(id)
    }
    this.pending = []
  }
}

const Budget = createContext<ZoneBudget | null | undefined>(undefined)

/** The view supplies its policy before the first scene child renders. */
export function ZoneOverlayProvider({
  enabled,
  children,
}: {
  enabled?: boolean
  children: ReactNode
}) {
  const show = useViewer((state) => enabled ?? state.showZones)
  const budget = useMemo(() => new ZoneBudget(), [])
  useFrame(({ camera }) => {
    if (show) budget.update(camera)
  })
  return <Budget.Provider value={show ? budget : null}>{children}</Budget.Provider>
}

export function useVisibleZones() {
  const budget = useContext(Budget)
  return budget === undefined ? sceneRegistry.byType.zone! : budget?.visible
}

export function useZoneOverlay(node: ZoneNode): Display {
  const budget = useContext(Budget)
  const active = useViewer((state) =>
    budget === undefined
      ? state.showZones
      : !!budget && (!state.selection.levelId || state.selection.levelId === node.parentId),
  )
  const [display, show] = useState<Display>('hidden')
  const eligible = active && node.visible !== false && node.polygon.length >= 3
  useLayoutEffect(() => {
    show('hidden')
    if (!budget || !eligible) return
    return budget.register(node.id, node.parentId ?? '', show)
  }, [budget, eligible, node.id, node.parentId])
  useLayoutEffect(() => {
    if (budget && eligible) budget.setBounds(node)
  }, [budget, eligible, node])
  return !eligible ? 'hidden' : budget ? display : 'label'
}
