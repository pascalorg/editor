'use client'

import {
  emitter,
  HedgeNode,
  resolveSiteGround,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import {
  ARROW_COLOR,
  ARROW_HOVER_COLOR,
  BOUNDARY_OUTLINE_COLOR,
  beginGesture,
  boundaryReshapeScope,
  isTypingTarget,
  markToolCancelConsumed,
  PolygonEditor,
  type PolygonEditorProps,
  type SelectionAffordanceProps,
  useEditor,
  useInteractionScope,
  visibleScene,
} from '@pascal-app/editor'
import { createPortal, useThree } from '@react-three/fiber'
import { useCallback, useEffect, useRef, useState } from 'react'
import { snapHedgeDraftPoint } from './draft'

type Point = [number, number]

/** Two points of the line closer than this would plant nothing between them. */
const MIN_SEGMENT_M = 0.05

function pathIsPlantable(path: Point[], closed: boolean): boolean {
  const count = closed ? path.length : path.length - 1
  for (let index = 0; index < count; index++) {
    const [x1, z1] = path[index]!
    const [x2, z2] = path[(index + 1) % path.length]!
    if (Math.hypot(x2 - x1, z2 - z1) < MIN_SEGMENT_M) return false
  }
  return true
}

/** A point drag previews on the live overrides and lands as one write on release. */
function createHedgePathSession(node: HedgeNode) {
  let path: Point[] | null = null
  const clear = () => {
    useLiveNodeOverrides.getState().clear(node.id)
    useScene.getState().markDirty(node.id)
  }
  const current = () => {
    const live = useScene.getState().nodes[node.id]
    return live?.type === 'hedge' && live.path === node.path ? live : null
  }
  return {
    preview(proposed: Point[]) {
      const live = current()
      const parsed = live ? HedgeNode.safeParse({ ...live, path: proposed }) : null
      // A refused line keeps the last one that held, so the hedge does not flicker away.
      if (!parsed?.success || !pathIsPlantable(parsed.data.path, parsed.data.closed)) return
      path = parsed.data.path
      useLiveNodeOverrides.getState().set(node.id, { path })
      useScene.getState().markDirty(node.id)
    },
    commit() {
      if (path && current()) useScene.getState().updateNode(node.id, { path })
      path = null
      clear()
    },
    clear() {
      path = null
      clear()
    },
  }
}

type PointsRuntime = {
  gesture: ReturnType<typeof beginGesture> | null
  session: ReturnType<typeof createHedgePathSession> | null
  generation: number
  mounted: boolean
}

function useHedgePointEditing(id: HedgeNode['id']) {
  const runtime = useRef<PointsRuntime>({
    gesture: null,
    session: null,
    generation: 0,
    mounted: false,
  })
  const [epoch, setEpoch] = useState(0)
  const invalidate = useCallback(() => setEpoch(runtime.current.generation), [])
  const cancel = useCallback(() => {
    if (!runtime.current.gesture?.active) return
    markToolCancelConsumed()
    runtime.current.gesture.cancel()
  }, [])

  useEffect(() => {
    const state = runtime.current
    state.mounted = true
    invalidate()
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isTypingTarget(event.target) || !state.gesture?.active) return
      event.preventDefault()
      event.stopImmediatePropagation()
      cancel()
    }
    window.addEventListener('keydown', key, true)
    window.addEventListener('pointercancel', cancel, true)
    emitter.on('tool:cancel', cancel)
    return () => {
      state.mounted = false
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('pointercancel', cancel, true)
      emitter.off('tool:cancel', cancel)
      state.gesture?.cancel('unmount')
      state.session?.clear()
      state.generation++
    }
  }, [cancel, invalidate])

  const start = () => {
    const state = runtime.current
    if (epoch !== state.generation) return
    const node = useScene.getState().nodes[id]
    if (node?.type !== 'hedge') return
    state.session = createHedgePathSession(node)
    state.gesture = beginGesture({
      kind: 'hedge-path',
      scope: boundaryReshapeScope(node.id),
      onCancel: () => {
        state.session?.clear()
        state.session = null
        state.generation++
        if (state.mounted) invalidate()
      },
      stale: () => useScene.getState().nodes[node.id]?.type !== 'hedge',
    })
    state.gesture.trackOverride(node.id)
  }

  const preview = (path: ReadonlyArray<readonly [number, number]> | null) => {
    const state = runtime.current
    if (epoch !== state.generation) return
    if (path) state.session?.preview(path.map(([x, z]): Point => [x, z]))
    else state.session?.clear()
  }

  const commit = (path: Point[]) => {
    const state = runtime.current
    if (epoch !== state.generation) return
    const current = useScene.getState().nodes[id]
    if (current?.type !== 'hedge') return
    // A double-click delete commits without a drag: it has no session of its own yet.
    const edit = state.session ?? createHedgePathSession(current)
    edit.preview(path)
    if (state.gesture?.active) state.gesture.finish(edit.commit)
    else edit.commit()
    state.session = null
  }

  /**
   * A press released without moving changes nothing, and is half of a double-click: close its
   * gesture quietly (no cancel, which would remount the handles under the second click).
   */
  const release = () => {
    const state = runtime.current
    if (!state.gesture?.active) return
    state.session?.clear()
    state.gesture.end()
    state.session = null
  }

  return { epoch, start, preview, commit, release }
}

type HandleRenderProps = Parameters<NonNullable<PolygonEditorProps['renderVertexHandle']>>[0]
type MidpointRenderProps = Parameters<NonNullable<PolygonEditorProps['renderMidpointHandle']>>[0]

const NO_RAYCAST = () => null
const POINT_RADIUS = 0.14
const MIDPOINT_RADIUS = 0.09

/**
 * A point of the hedge: a ball floating just over the foliage on a thin stem down to the line.
 * Only the ball takes the pointer; within the foliage the hedge itself would take it first.
 */
function HedgePointHandle({
  handleProps,
  height,
  position: [x, y, z],
  radius,
  highlighted,
  secondary,
}: {
  handleProps: HandleRenderProps['handleProps']
  height: number
  position: [number, number, number]
  radius: number
  highlighted: boolean
  secondary?: boolean
}) {
  const top = y + height / 2
  const color = highlighted ? ARROW_HOVER_COLOR : ARROW_COLOR
  return (
    <group>
      <mesh position={[x, top / 2, z]} raycast={NO_RAYCAST} renderOrder={1009}>
        <cylinderGeometry args={[0.012, 0.012, top, 6]} />
        <meshBasicMaterial
          color={color}
          depthTest={false}
          opacity={secondary ? 0.35 : 0.6}
          transparent
        />
      </mesh>
      <mesh position={[x, top + radius, z]} renderOrder={1010} {...handleProps}>
        <sphereGeometry args={[radius, 20, 14]} />
        <meshBasicMaterial
          color={color}
          depthTest={false}
          opacity={secondary && !highlighted ? 0.7 : 1}
          transparent
        />
      </mesh>
    </group>
  )
}

const renderPoint = (props: HandleRenderProps) => (
  <HedgePointHandle
    handleProps={props.handleProps}
    height={props.height}
    highlighted={props.isHovered || props.isDragging}
    position={props.position}
    radius={POINT_RADIUS}
  />
)

const renderMidpoint = (props: MidpointRenderProps) => (
  <HedgePointHandle
    handleProps={props.handleProps}
    height={props.height}
    highlighted={props.isHovered}
    position={props.position}
    radius={MIDPOINT_RADIUS}
    secondary
  />
)

function HedgePointEditor({ hedge }: { hedge: HedgeNode }) {
  const scene = useThree((state) => state.scene)
  const edit = useHedgePointEditing(hedge.id)
  const ground = resolveSiteGround(hedge.parentId ?? undefined, useScene.getState().nodes)
  const first = hedge.path[0]
  // Each point floats just over the hedge, so it is seen and grabbed above the foliage
  // rather than lost inside it.
  return createPortal(
    <group
      position={[0, first ? ground.heightAt(first[0], first[1]) : 0, 0]}
      userData={{ pascalExport: 'strip' }}
    >
      <PolygonEditor
        closed={hedge.closed}
        color={BOUNDARY_OUTLINE_COLOR}
        highlightConnectedHandles
        key={edit.epoch}
        minVertices={hedge.closed ? 3 : 2}
        onDragCommit={edit.release}
        onDragStart={edit.start}
        onPolygonChange={edit.commit}
        onPolygonPreview={edit.preview}
        polygon={hedge.path}
        resolvePlanPoint={({ rawPoint, nativeEvent }) =>
          snapHedgeDraftPoint(rawPoint, nativeEvent?.altKey)
        }
        renderMidpointHandle={renderMidpoint}
        renderVertexHandle={renderPoint}
        surfaceHeight={hedge.height}
      />
    </group>,
    scene,
  )
}

/** A selected hedge shows the points it was drawn through: drag one to move it, drag a
 * midpoint to add one, double-click a point to take it away. */
export default function HedgeSelectionAffordance({ node, readOnly }: SelectionAffordanceProps) {
  const mode = useEditor((state) => state.mode)
  const view = useEditor(visibleScene)
  const allowed = useInteractionScope(
    ({ scope }) =>
      scope.kind === 'idle' ||
      (scope.kind === 'reshaping' &&
        scope.nodeId === node.id &&
        scope.reshape === 'boundary' &&
        scope.driver === 'tool'),
  )
  const live = useScene((state) => state.nodes[node.id])
  if (readOnly || live?.type !== 'hedge' || mode !== 'select' || view === '2d' || !allowed)
    return null
  return <HedgePointEditor hedge={live} />
}
