'use client'

import {
  emitter,
  HedgeNode,
  resolveSiteGround,
  useLiveNodeOverrides,
  usePascalI18n,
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
import { Html } from '@react-three/drei'
import { createPortal, useFrame, useThree } from '@react-three/fiber'
import { Plus } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type Group, Vector3 } from 'three'
import { snapHedgeDraftPoint, startHedgeExtension } from './draft'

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

/**
 * How near, on screen, a dragged point must come to another before it snaps onto it: the
 * same reach at any zoom, where a distance on the ground would be a hair from afar.
 */
const SNAP_RADIUS_PX = 24

/** Screen pixels between two points of the line, as they are seen from the camera. */
type ScreenDistance = (a: readonly [number, number], b: readonly [number, number]) => number

type HedgeShape = { path: Point[]; closed: boolean }

/**
 * The points a dragged one may land on and become one with: its neighbours, and on an open
 * line the far end, which closes it into a ring. Each only while enough points would remain.
 */
function mergeTargets(count: number, closed: boolean, dragged: number): number[] {
  const targets: number[] = []
  if (count - 1 >= (closed ? 3 : 2)) {
    if (closed || dragged > 0) targets.push((dragged - 1 + count) % count)
    if (closed || dragged < count - 1) targets.push((dragged + 1) % count)
  }
  const isEnd = dragged === 0 || dragged === count - 1
  if (!closed && isEnd && count - 1 >= 3) targets.push(dragged === 0 ? count - 1 : 0)
  return [...new Set(targets)].filter((target) => target !== dragged)
}

/** The nearest point within reach that the dragged one may merge into, if any. */
function findSnapTarget(
  polygon: ReadonlyArray<readonly [number, number]>,
  closed: boolean,
  dragged: number,
  point: [number, number],
  screenDistance: ScreenDistance,
): number | null {
  let best: number | null = null
  let bestDistance = SNAP_RADIUS_PX
  for (const target of mergeTargets(polygon.length, closed, dragged)) {
    const distance = screenDistance(polygon[target]!, point)
    if (distance <= bestDistance) {
      best = target
      bestDistance = distance
    }
  }
  return best
}

/** The line once the dragged point, resting on its target, has become one with it. */
function mergePoint(path: Point[], closed: boolean, dragged: number, target: number): HedgeShape {
  const rest = path.filter((_, index) => index !== dragged)
  const joinsEnds = !closed && Math.abs(dragged - target) === path.length - 1
  return { path: rest, closed: closed || joinsEnds }
}

/** A point drag previews on the live overrides and lands as one write on release. */
function createHedgePathSession(node: HedgeNode) {
  let shape: HedgeShape | null = null
  const clear = () => {
    useLiveNodeOverrides.getState().clear(node.id)
    useScene.getState().markDirty(node.id)
  }
  const current = () => {
    const live = useScene.getState().nodes[node.id]
    return live?.type === 'hedge' && live.path === node.path ? live : null
  }
  return {
    preview(proposed: HedgeShape) {
      const live = current()
      const parsed = live ? HedgeNode.safeParse({ ...live, ...proposed }) : null
      // A refused line keeps the last one that held, so the hedge does not flicker away.
      if (!parsed?.success || !pathIsPlantable(parsed.data.path, parsed.data.closed)) return
      shape = { path: parsed.data.path, closed: parsed.data.closed }
      useLiveNodeOverrides.getState().set(node.id, shape)
      useScene.getState().markDirty(node.id)
    },
    commit() {
      if (shape && current()) useScene.getState().updateNode(node.id, shape)
      shape = null
      clear()
    },
    clear() {
      shape = null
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

function useHedgePointEditing(id: HedgeNode['id'], screenDistance: ScreenDistance) {
  const runtime = useRef<PointsRuntime>({
    gesture: null,
    session: null,
    generation: 0,
    mounted: false,
  })
  const [epoch, setEpoch] = useState(0)
  // The point being dragged and the one it rests on; the target is also drawn lit.
  const snap = useRef<{ dragged: number | null; target: number | null }>({
    dragged: null,
    target: null,
  })
  const [snapTarget, setSnapTarget] = useState<number | null>(null)
  const setTarget = useCallback((target: number | null) => {
    snap.current.target = target
    setSnapTarget(target)
  }, [])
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
    snap.current.dragged = null
    setTarget(null)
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
        snap.current.dragged = null
        if (state.mounted) {
          setTarget(null)
          invalidate()
        }
      },
      stale: () => useScene.getState().nodes[node.id]?.type !== 'hedge',
    })
    state.gesture.trackOverride(node.id)
  }

  /** The line a drag proposes, with the dragged point merged into the one it rests on. */
  const shapeOf = (path: ReadonlyArray<readonly [number, number]>): HedgeShape | null => {
    const current = useScene.getState().nodes[id]
    if (current?.type !== 'hedge') return null
    const points = path.map(([x, z]): Point => [x, z])
    const { dragged, target } = snap.current
    return dragged !== null && target !== null
      ? mergePoint(points, current.closed, dragged, target)
      : { path: points, closed: current.closed }
  }

  /** A dragged point that comes near a point it can merge into lands exactly on it. */
  const resolvePoint: NonNullable<PolygonEditorProps['resolvePlanPoint']> = ({
    rawPoint,
    nativeEvent,
    mode,
    vertexIndex,
    initialPolygon,
  }) => {
    const snapped = snapHedgeDraftPoint(rawPoint, nativeEvent?.altKey)
    const current = useScene.getState().nodes[id]
    if (mode !== 'vertex' || vertexIndex === null || current?.type !== 'hedge') return snapped
    snap.current.dragged = vertexIndex
    // Alt places freely, without the grid; it lets go of other points too.
    // The handle is drawn at the grid-snapped point: resting on a point there merges too.
    const target = nativeEvent?.altKey
      ? null
      : (findSnapTarget(initialPolygon, current.closed, vertexIndex, rawPoint, screenDistance) ??
        findSnapTarget(initialPolygon, current.closed, vertexIndex, snapped, screenDistance))
    if (target !== snap.current.target) setTarget(target)
    const at = target === null ? null : initialPolygon[target]
    return at ? [at[0], at[1]] : snapped
  }

  const preview = (path: ReadonlyArray<readonly [number, number]> | null) => {
    const state = runtime.current
    if (epoch !== state.generation) return
    const shape = path ? shapeOf(path) : null
    if (shape) state.session?.preview(shape)
    else state.session?.clear()
  }

  const commit = (path: Point[]) => {
    const state = runtime.current
    if (epoch !== state.generation) return
    const current = useScene.getState().nodes[id]
    if (current?.type !== 'hedge') return
    // A double-click delete commits without a drag: it has no session of its own yet.
    const edit = state.session ?? createHedgePathSession(current)
    const shape = shapeOf(path)
    if (shape) edit.preview(shape)
    if (state.gesture?.active) state.gesture.finish(edit.commit)
    else edit.commit()
    state.session = null
    snap.current.dragged = null
    setTarget(null)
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
    snap.current.dragged = null
    setTarget(null)
  }

  return { epoch, start, preview, commit, release, resolvePoint, snapTarget }
}

type HandleRenderProps = Parameters<NonNullable<PolygonEditorProps['renderVertexHandle']>>[0]
type MidpointRenderProps = Parameters<NonNullable<PolygonEditorProps['renderMidpointHandle']>>[0]

const NO_RAYCAST = () => null
const POINT_RADIUS = 0.14
const MIDPOINT_RADIUS = 0.09
/** The dragged point and the one it rests on, while letting go would make them one. */
const MERGE_COLOR = '#22c55e'
/** How far past an end of an open hedge, on screen, its plus button floats. */
const EXTEND_OFFSET_PX = 30
const endOnScreen = new Vector3()
const beforeOnScreen = new Vector3()

/**
 * A point of the hedge: a ball floating just over the foliage on a thin stem down to the line.
 * Only the ball takes the pointer; within the foliage the hedge itself would take it first.
 */
function HedgePointHandle({
  handleProps,
  height,
  lift,
  position: [x, y, z],
  radius,
  highlighted,
  merging,
  secondary,
  passive,
}: {
  handleProps: HandleRenderProps['handleProps'] | null
  height: number
  /**
   * The ground under this point above the ground the editor stands on: the hedge grows from
   * the ground under each of its points, so on a slope each ball rises or sinks with it.
   */
  lift: number
  position: [number, number, number]
  radius: number
  highlighted: boolean
  /** This point and another are about to become one: drawn green. */
  merging?: boolean
  secondary?: boolean
  /** Shown while another point is dragged, as a place to aim for; it takes no pointer. */
  passive?: boolean
}) {
  const stem = y + height / 2
  const top = lift + stem
  const color = merging ? MERGE_COLOR : highlighted ? ARROW_HOVER_COLOR : ARROW_COLOR
  return (
    <group>
      <mesh position={[x, lift + stem / 2, z]} raycast={NO_RAYCAST} renderOrder={1009}>
        <cylinderGeometry args={[0.012, 0.012, stem, 6]} />
        <meshBasicMaterial
          color={color}
          depthTest={false}
          opacity={secondary ? 0.35 : 0.6}
          transparent
        />
      </mesh>
      <mesh
        position={[x, top + radius, z]}
        raycast={passive ? NO_RAYCAST : undefined}
        renderOrder={1010}
        {...(passive ? {} : handleProps)}
      >
        <sphereGeometry args={[radius, 20, 14]} />
        <meshBasicMaterial
          color={color}
          depthTest={false}
          opacity={(secondary || passive) && !highlighted ? 0.7 : 1}
          transparent
        />
      </mesh>
    </group>
  )
}

/**
 * Past each end of an open hedge: a plus button that goes back to drawing the hedge from that
 * end. It floats a set distance past the end's point on screen, along the line, so at any zoom
 * it stays clear of the point. A page button over the canvas, so a press on it never reaches the
 * selection in the scene.
 */
function HedgeExtendHandle({
  hedge,
  atStart,
  height,
  lift,
  y,
}: {
  hedge: HedgeNode
  atStart: boolean
  height: number
  lift: (x: number, z: number) => number
  y: number
}) {
  const i18n = usePascalI18n()
  const [hovered, setHovered] = useState(false)
  const endRef = useRef<Group>(null)
  const beforeRef = useRef<Group>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  useFrame(({ camera, size }) => {
    if (!(endRef.current && beforeRef.current && buttonRef.current)) return
    const a = endRef.current.getWorldPosition(endOnScreen).project(camera)
    const b = beforeRef.current.getWorldPosition(beforeOnScreen).project(camera)
    const dx = ((a.x - b.x) * size.width) / 2
    const dy = ((b.y - a.y) * size.height) / 2
    const length = Math.hypot(dx, dy)
    // A line seen end on has no direction on screen: the button then floats straight up.
    const [ux, uy] = length < 1e-3 ? [0, -1] : [dx / length, dy / length]
    buttonRef.current.style.transform = `translate(${ux * EXTEND_OFFSET_PX}px, ${uy * EXTEND_OFFSET_PX}px)`
  })
  const end = atStart ? hedge.path[0] : hedge.path.at(-1)
  const before = atStart ? hedge.path[1] : hedge.path.at(-2)
  if (!(end && before)) return null
  // As high as the balls of the points, so the button reads as one more of them.
  const top = y + height / 2 + POINT_RADIUS
  const color = hovered ? ARROW_HOVER_COLOR : ARROW_COLOR
  return (
    <group>
      <group position={[before[0], lift(before[0], before[1]) + top, before[1]]} ref={beforeRef} />
      <group position={[end[0], lift(end[0], end[1]) + top, end[1]]} ref={endRef}>
        <Html center style={{ pointerEvents: 'none', userSelect: 'none' }} zIndexRange={[60, 0]}>
          <button
            aria-label={
              atStart
                ? i18n._({
                    id: 'node.hedge.extend.fromStart',
                    message: 'Draw the hedge on from its start',
                  })
                : i18n._({
                    id: 'node.hedge.extend.fromEnd',
                    message: 'Draw the hedge on from its end',
                  })
            }
            className="flex h-6 w-6 cursor-copy items-center justify-center rounded-full text-white shadow-md ring-2 ring-white/80"
            onClick={(event) => {
              event.stopPropagation()
              if (event.button === 0) startHedgeExtension(hedge, atStart)
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onPointerEnter={() => setHovered(true)}
            onPointerLeave={() => setHovered(false)}
            onPointerUp={(event) => event.stopPropagation()}
            ref={buttonRef}
            style={{ background: color, pointerEvents: 'auto' }}
            title={i18n._({
              id: 'node.hedge.extend.title',
              message: 'Continue the hedge from here',
            })}
            type="button"
          >
            <Plus className="h-4 w-4" strokeWidth={3} />
          </button>
        </Html>
      </group>
    </group>
  )
}

function HedgePointEditor({ hedge }: { hedge: HedgeNode }) {
  const scene = useThree((state) => state.scene)
  const getThree = useThree((state) => state.get)
  // The ground follows the terrain as it is reshaped, not only as it was when selected.
  const nodes = useScene((state) => state.nodes)
  const parentId = hedge.parentId ?? undefined
  const ground = useMemo(() => resolveSiteGround(parentId, nodes), [parentId, nodes])
  const first = hedge.path[0]
  const groundY = first ? ground.heightAt(first[0], first[1]) : 0
  // Points are told apart where they are grabbed: over the top of the hedge.
  const screenDistance: ScreenDistance = ([ax, az], [bx, bz]) => {
    const { camera, size } = getThree()
    const a = new Vector3(ax, ground.heightAt(ax, az) + hedge.height, az)
    const b = new Vector3(bx, ground.heightAt(bx, bz) + hedge.height, bz)
    // A point behind the camera is not on screen: projected, it would land mirrored anywhere.
    const behind = (v: Vector3) => v.clone().applyMatrix4(camera.matrixWorldInverse).z >= 0
    if (behind(a) || behind(b)) return Number.POSITIVE_INFINITY
    a.project(camera)
    b.project(camera)
    return Math.hypot(((a.x - b.x) * size.width) / 2, ((a.y - b.y) * size.height) / 2)
  }
  const edit = useHedgePointEditing(hedge.id, screenDistance)
  const { snapTarget } = edit
  const liftAt = useCallback(
    (x: number, z: number) => ground.heightAt(x, z) - groundY,
    [ground, groundY],
  )
  const renderPoint = useCallback(
    (props: HandleRenderProps) => {
      const isEnd = props.index === 0 || props.index === hedge.path.length - 1
      // An end of an open line can be drawn on from; not while a point is being dragged.
      const extendable = !hedge.closed && isEnd && !props.isPassive && !props.isDragging
      return (
        <>
          <HedgePointHandle
            handleProps={props.handleProps}
            height={props.height}
            highlighted={props.isHovered || props.isDragging || props.index === snapTarget}
            lift={liftAt(props.position[0], props.position[2])}
            merging={snapTarget !== null && (props.isDragging || props.index === snapTarget)}
            passive={props.isPassive}
            position={props.position}
            radius={POINT_RADIUS}
          />
          {extendable && (
            <HedgeExtendHandle
              atStart={props.index === 0}
              hedge={hedge}
              height={props.height}
              lift={liftAt}
              y={props.position[1]}
            />
          )}
        </>
      )
    },
    [hedge, liftAt, snapTarget],
  )
  const renderMidpoint = useCallback(
    (props: MidpointRenderProps) => (
      <HedgePointHandle
        handleProps={props.handleProps}
        height={props.height}
        highlighted={props.isHovered}
        lift={liftAt(props.position[0], props.position[2])}
        position={props.position}
        radius={MIDPOINT_RADIUS}
        secondary
      />
    ),
    [liftAt],
  )
  // Each point floats just over the hedge, so it is seen and grabbed above the foliage
  // rather than lost inside it.
  return createPortal(
    <group position={[0, groundY, 0]} userData={{ pascalExport: 'strip' }}>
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
        renderMidpointHandle={renderMidpoint}
        renderVertexHandle={renderPoint}
        resolvePlanPoint={edit.resolvePoint}
        showVerticesWhileDragging
        surfaceHeight={hedge.height}
      />
    </group>,
    scene,
  )
}

/** A selected hedge shows the points it was drawn through: drag one to move it, drag a
 * midpoint to add one, double-click a point to take it away. A point dropped on its neighbour
 * becomes one with it; an end dropped on the other end closes the hedge into a ring. Past each
 * end of an open hedge a small ball goes back to drawing it on from that end. */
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
