'use client'
import {
  type AnyNode,
  analyzePortConnectivity,
  createSceneApi,
  emitter,
  type GridEvent,
  keyTurn,
  nodeRegistry,
  placementRefusal,
  relativeSurfaceFrame,
  resolveConnectivityUpdates,
  sceneRegistry,
  useScene,
  worldPoses,
} from '@pascal-app/core'
import { isTypingTarget, useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'
import { Matrix4, Ray, Vector3 } from 'three'
import { markToolCancelConsumed } from '../../../hooks/use-keyboard'
import { selectReleasedNode } from '../../../lib/carried-selection'
import { commitOrSay } from '../../../lib/commit-or-say'
import { drawingPointSnapper } from '../../../lib/drawing-snap'
import {
  drawnPoints,
  middleOf,
  translateDrawing,
  turnEnds,
  turnsByEnds,
} from '../../../lib/drawing-translation'
import { clientToPlan } from '../../../lib/floorplan/plan-coords'
import { commitFreshPlacementSubtree } from '../../../lib/fresh-planar-placement'
import { changedFields } from '../../../lib/gesture-changes'
import { movesAsDrawing, ownMoveHandle } from '../../../lib/gizmo-handles'
import { pressTravel, viewOf } from '../../../lib/held-press'
import { type NodePreviewUpdate, nodePatchesPreview } from '../../../lib/node-patch-preview'
import {
  isFreeRotatable,
  nodeYaw,
  playRotationKeySFX,
  rotationPivot,
  yawPatch,
} from '../../../lib/node-rotation'
import { nodeWith, patchWith } from '../../../lib/node-with'
import { moveTo, onPlacementDragEnd } from '../../../lib/placement-drag-release'
import { isUnplaced } from '../../../lib/placement-metadata'
import { meetPlane } from '../../../lib/placement-scene'
import { runGesture } from '../../../lib/run-gesture'
import { sayChanged } from '../../../lib/say-changed'
import { triggerSFX } from '../../../lib/sfx-bus'
import { dragNotice } from '../../../lib/shown-edit'
import { writeSurfaceEdit } from '../../../lib/surface-edit'
import { clearSurfacePlanSnapFeedback } from '../../../lib/surface-plan-snap'
import { swallowNextClick } from '../../../lib/swallow-click'
import useEditor from '../../../store/use-editor'
import { clearHandleReadout, useHandleReadout } from '../../../store/use-handle-readout'
import useInteractionScope, { useMovingNode } from '../../../store/use-interaction-scope'
import usePlacementPreview from '../../../store/use-placement-preview'
import { VIEW_2D, VIEW_3D, visibleScene } from '../../../store/view-layout'
import { carryPlane } from '../../editor/group-transform-shared'
import { createPointDrag } from '../../editor/handles/descriptor-drag'
import { steppedRotation } from '../item/placement-math'

type Vec3 = [number, number, number]

/** The move in hand, kept when it goes on in another view: its turns and where it was picked up. */
let carried: {
  gesture: object | null
  inPlan: boolean
  start: [number, number, number]
  turns: (1 | -1)[]
} | null = null

const UPRIGHT: { axes: [Vec3, Vec3, Vec3] } = {
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
}

/** The tool that has the node in hand, in whichever view. */
let holder: object | null = null

/** Whether a place is over what is drawn through these points, or right beside it. */
function isOver(points: readonly (readonly number[])[], [x, , z]: readonly number[]) {
  const within = (at: number, along: number[]) =>
    at > Math.min(...along) - 0.5 && at < Math.max(...along) + 0.5
  return (
    within(
      x!,
      points.map((point) => point[0]!),
    ) &&
    within(
      z!,
      points.map((point) => point.at(-1)!),
    )
  )
}

/** A copy in hand goes when its move ends with no view holding it. */
function dropWhenLetGo(node: AnyNode, move: object, tool: object) {
  const off = useInteractionScope.subscribe(({ gesture }) => {
    if (gesture === move && holder === tool) return
    off()
    if (holder === tool && useScene.document.get(node.id) && isUnplaced(node.id)) {
      useScene.getState().deleteNode(node.id)
      useInteractionScope.getState().finishSubtree(node.id)
    }
  })
}

export function DrawingFamilyMoveTool({ headless = false }: { headless?: boolean }) {
  const node = useMovingNode()
  const scene = useEditor(visibleScene)
  const origin = useEditor((s) => s.movingNodeOrigin)
  const levelId = useViewer((s) => s.selection.levelId)
  useEffect(() => {
    const planOwned =
      scene === '2d' ||
      (scene === 'split' &&
        origin === '2d' &&
        !!node &&
        !nodeRegistry.forNode(node)?.placement &&
        movesAsDrawing(node))
    if (!node || !levelId || headless !== !!planOwned) return
    const { gesture: move } = useInteractionScope.getState()
    const tool = {}
    holder = tool
    const before = move && carried?.gesture === move ? carried : null
    let start = before?.inPlan === headless ? before.start : null
    let patch: Partial<AnyNode> = {}
    let committed = false
    let valid = true
    let connected: NodePreviewUpdate[] = []
    const stored = !!useScene.document.get(node.id)
    let turns = before?.turns ?? []
    const byEnds = turnsByEnds(node)
    // The node as it stands now, turned: someone else can edit or delete it while it is in hand.
    let seen: Readonly<Record<string, AnyNode>> | null = null
    let base = node
    let rotated = node
    let connectivity = analyzePortConnectivity(node, useScene.getState().nodes)
    const refresh = (): boolean => {
      const { nodes } = useScene.getState()
      const current = nodes[node.id] ?? (stored ? undefined : node)
      if (!current) return false
      if (seen === nodes) return true
      seen = nodes
      if (base !== current || !connectivity) connectivity = analyzePortConnectivity(current, nodes)
      base = current
      const pivot = isFreeRotatable(base) ? rotationPivot(base, nodes) : null
      const turn = (turned: AnyNode, direction: 1 | -1) =>
        byEnds
          ? turnEnds(turned, direction)
          : yawPatch(turned, steppedRotation(nodeYaw(turned) ?? 0, direction), pivot)
      rotated = turns.reduce<AnyNode>(
        (turned, direction) => nodeWith(turned, turn(turned, direction)),
        base,
      )
      drag = null
      return true
    }
    // A preview is up: only then does a release put it down.
    let held = false
    let leaving = false
    let closing = false
    let lastEvent: GridEvent | null = null
    let free = false
    let heard = ''
    const snap = drawingPointSnapper(node)
    let anchor: [number, number] | null = null
    const source = node as unknown as { position?: number[] }
    const points = source.position ? [source.position] : (drawnPoints(node) ?? [])
    // A kind that declares its own grip moves by it: the same snaps and the same commit.
    const grip = ownMoveHandle(node)
    const notice = dragNotice()
    const sceneApi = createSceneApi(useScene)
    let drag: ReturnType<typeof createPointDrag> | null = null
    let committedId = node.id
    const placeOf = (of: AnyNode): [number, number, number] => {
      const { position } = of as { position?: [number, number, number] }
      if (position) return position
      const [x, z] = middleOf(drawnPoints(of) ?? [])
      return [x, 0, z]
    }
    /** The pointer's line of sight in the frame the node is stored in. */
    const rayOf = ({ localRay, localFrameId }: GridEvent) => {
      const parent = sceneRegistry.nodes.get(node.parentId!)
      if (!localRay || !parent) return undefined
      const frame = localFrameId && sceneRegistry.nodes.get(localFrameId)
      const ray = new Ray(new Vector3(...localRay.origin), new Vector3(...localRay.direction))
      if (frame) ray.applyMatrix4(frame.matrixWorld)
      ray.applyMatrix4(new Matrix4().copy(parent.matrixWorld).invert())
      return { origin: ray.origin.toArray(), direction: ray.direction.toArray() }
    }
    /** Back where it was taken it is as it was, off the grid too. */
    const isBack = (point: [number, number, number]) =>
      Math.hypot(point[0] - start![0], point[2] - start![2]) < 1e-3
    const gripPreview = (point: [number, number, number], ray: ReturnType<typeof rayOf>) => {
      drag ??= createPointDrag({
        descriptor: grip!,
        initialNode: rotated,
        authored: base,
        nodeId: node.id,
        sceneApi,
        start: placeOf(base),
      })
      const from = start!
      patch = drag.move([point[0] - from[0], 0, point[2] - from[2]], {
        altKey: free || (!turns.length && isBack(point)),
        shiftKey: false,
        ray,
      })!
      // One held by its points is redrawn where it stands: no ghost beside it.
      if (source.position) usePlacementPreview.getState().set(nodeWith(base, patch), null)
      const writes: NodePreviewUpdate[] = (drag.related?.() ?? []).map(([id, data]) => ({
        id,
        data,
      }))
      return nodePatchesPreview(
        writes.some(({ id }) => id === node.id)
          ? writes
          : [{ id: node.id, data: patch }, ...writes],
      )
    }
    /** A tick each time the node lands on another place, as for everything that is carried. */
    const tick = (place: string) => {
      if (heard && heard !== place) triggerSFX('sfx:grid-snap')
      heard = place
    }
    const cleanup = () => {
      clearSurfacePlanSnapFeedback()
      clearHandleReadout()
      usePlacementPreview.getState().clear()
      if (committed || !node.metadata?.isNew || !useScene.document.get(node.id)) return
      // Closing this view leaves it in hand for the other one.
      if (closing && move && useInteractionScope.getState().gesture === move)
        dropWhenLetGo(node, move, tool)
      else {
        useScene.getState().deleteNode(node.id)
        useInteractionScope.getState().finishSubtree(node.id)
      }
    }
    /** What the preview changes, whatever it looked like when it was worked out. */
    const shown = () =>
      drag?.plan ? drag.plan() : { key: JSON.stringify([valid, connected.map(({ id }) => id)]) }
    /** What the hand itself last led to: shown anew after someone else's edit, it is not agreed to. */
    let agreed: ReturnType<typeof shown> = null
    const lead = (event: GridEvent) => {
      gesture.preview(event)
      agreed = shown()
    }
    const finish = () => {
      useEditor.getState().setMovingNode(null)
      usePlacementPreview.getState().clear()
    }
    const createGesture = () =>
      runGesture<GridEvent>(
        {
          begin() {},
          preview(event) {
            lastEvent = event
            if (!refresh()) return {}
            held = true
            const frame = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(
              node.parentId!,
            )
            const local = (at: [number, number, number]) =>
              frame ? relativeSurfaceFrame({ ...UPRIGHT, position: at }, frame).position : at
            const point = local(event.position)
            // Held by its own grip, or going on from the other view, it comes under the pointer: the
            // ray through a button, or through the view bar, meets the ground somewhere far behind.
            // So does an outline or a run the pointer does not come in over.
            const pressed = useEditor.getState().placementDragMode
            const press = start || before ? null : pressedAt(event.position[1])
            start ??= press ? local(press) : null
            start ??=
              before || (!pressed && (grip || (!source.position && !isOver(points, point))))
                ? placeOf(base)
                : point
            carried = { gesture: move, inPlan: headless, start, turns }
            if (grip) {
              const preview = gripPreview(point, rayOf(event))
              const { stop } = useHandleReadout.getState()
              const plan = drag?.plan?.()
              notice.show(plan?.refused ? null : plan?.notice)
              valid = !plan?.refused
              usePlacementPreview
                .getState()
                .setValidity(!stop || stop.notice, stop?.reason, stop && point)
              tick(`${placeOf(nodeWith(base, patch))}`)
              return preview
            }
            anchor ??= points
              .reduce((nearest, p) =>
                Math.hypot(p[0]! - start![0], p.at(-1)! - start![2]) <
                Math.hypot(nearest[0]! - start![0], nearest.at(-1)! - start![2])
                  ? p
                  : nearest,
              )
              .filter((_, i, p) => i === 0 || i === p.length - 1) as [number, number]
            const target = isBack(point)
              ? anchor
              : snap([anchor[0] + point[0] - start[0], anchor[1] + point[2] - start[2]], free)
            tick(`${target}`)
            const dx = target[0] - anchor[0],
              dz = target[1] - anchor[1]
            patch = Object.assign(
              {},
              source.position ? yawPatch(rotated, nodeYaw(rotated) ?? 0, null) : {},
              translateDrawing(rotated, dx, dz),
            ) as Partial<AnyNode>
            const next = nodeWith(base, patch)
            const definition = nodeRegistry.forNode(node)
            // The kind's own check (the one its handle edits run) refuses what it cannot build.
            const reason =
              definition?.schema.safeParse(next).success === false
                ? undefined
                : placementRefusal(definition?.placement, next, useScene.getState().nodes)
            valid = reason === null
            const updates = resolveConnectivityUpdates(connectivity, next)
            valid &&= updates !== null
            connected = updates ?? []
            usePlacementPreview.getState().setValidity(valid, reason ?? undefined)
            if (!valid) return {}
            usePlacementPreview.getState().set(next, null)
            const preview = nodePatchesPreview(connected)
            return {
              ...preview,
              transforms: {
                ...preview.transforms,
                [node.id]: {
                  position:
                    'position' in next && Array.isArray(next.position)
                      ? next.position
                      : [dx, 0, dz],
                  rotation: nodeYaw(next) ?? 0,
                  hostLocal: true,
                },
              },
            }
          },
          commit(tx) {
            for (const update of connected) tx.updateNode(update.id, update.data)
            const { isNew, ...metadata } = base.metadata ?? {}
            const edit = patchWith(
              changedFields(base, nodeWith(base, patch)),
              isNew ? { metadata, visible: true } : {},
            )
            if (grip && node.metadata?.isNew) {
              const id = commitFreshPlacementSubtree(node.id, edit, undefined, tx)
              if (!id) throw Error('The copy could not be placed')
              useInteractionScope.getState().finishSubtree(node.id)
              committedId = id
              committed = true
              return
            }
            if (drag?.commit) {
              drag.commit(patch)
              committed = true
              return
            }
            writeSurfaceEdit(node.id, edit, (data) => tx.updateNode(node.id, data))
            committed = true
          },
          cancel() {
            held = false
            if (leaving) usePlacementPreview.getState().clear()
            else cleanup()
          },
        },
        {
          kind: 'family-move',
          keepSelection: true,
          holds: stored && !isUnplaced(node.id) ? node.id : undefined,
          stale: stored ? () => !useScene.document.get(node.id) : undefined,
          onEnd: (cancelled) => {
            notice.show()
            clearSurfacePlanSnapFeedback()
            clearHandleReadout()
            // Someone else hung it elsewhere: it is out of hand, where they put it.
            if (cancelled !== 'stale' || !useScene.document.get(node.id)) return
            finish()
            selectReleasedNode(node)
          },
        },
      )
    let gesture = createGesture()
    const follow = (event: GridEvent) => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (
        native?.ctrlKey ||
        native?.metaKey ||
        (native?.buttons ?? 0) & 6 ||
        useViewer.getState().cameraDragging
      )
        return
      free = native?.altKey ?? false
      lead(event)
    }
    let carriedTo: ReturnType<typeof carryPlane> | null = null
    const overBody = (clientX: number, clientY: number) => {
      if (!sceneRegistry.nodes.has(node.id)) return null
      carriedTo ??= carryPlane([node.id])
      return carriedTo(clientX, clientY)
    }
    /** Over the 3D view it is carried by its own body, not by the floor seen behind that. */
    const inView = (event: GridEvent): GridEvent => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (native?.clientX === undefined) return event
      const hit = overBody(native.clientX, native.clientY)
      return hit ? { ...event, position: [hit.x, event.position[1], hit.z] } : event
    }
    const overPlan = (event: PointerEvent) => {
      const element = document.querySelector?.('[data-floorplan-scene]') as SVGGElement | null
      const rect = element?.ownerSVGElement?.getBoundingClientRect()
      return (
        !!rect &&
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      )
    }
    const planPlace = (clientX: number, clientY: number) => {
      const point = clientToPlan(clientX, clientY)
      const frame = worldPoses(useScene.getState().nodes, { explicitParents: true }).pose(levelId)
      if (!point || !frame) return null
      const position = frame.position.map(
        (v, i) => v + point[0] * frame.axes[0][i]! + point[1] * frame.axes[2][i]!,
      ) as [number, number, number]
      return { point, position }
    }
    const planMove = (event: PointerEvent) => {
      if (!overPlan(event)) return
      const place = planPlace(event.clientX, event.clientY)
      if (!place) return
      const { point, position } = place
      follow({ position, localPosition: [point[0], 0, point[1]], nativeEvent: event as never })
    }
    /** Where the press that took it was, as this view reads the moves after it. */
    const pressedAt = (height: number): [number, number, number] | null => {
      const { placementDragPointer: press } = useEditor.getState()
      if (press?.clientX === undefined || press.clientY === undefined) return null
      const view = viewOf(press.target)
      if (view === VIEW_2D)
        return headless ? (planPlace(press.clientX, press.clientY)?.position ?? null) : null
      if (view !== VIEW_3D || headless) return null
      const seen = overBody(press.clientX, press.clientY)
      if (seen) return [seen.x, height, seen.z]
      return (press.ray && meetPlane(press.ray, [0, height, 0], [0, 1, 0])?.point) ?? null
    }
    /** Kept in hand past its release: from here a click puts it down, not any release. */
    const stay = (event: PointerEvent | null) => {
      swallowNextClick(event)
      if (useEditor.getState().placementDragMode) useEditor.getState().setPlacementDragMode(false)
    }
    /** Someone else's edit since the last preview: what comes out otherwise is shown first. */
    const asShown = () => {
      if (!held || !lastEvent) return true
      if (seen !== useScene.getState().nodes) gesture.preview(lastEvent)
      const before = agreed
      agreed = shown()
      if (agreed?.key === before?.key) return true
      sayChanged()
      return false
    }
    const commit = (event: PointerEvent | null) => {
      if (!asShown()) return stay(event)
      if (!held || !gesture.active) return
      if (!valid || notice.unseen) return stay(event)
      const { nodes } = useScene.getState()
      if (!commitOrSay(() => gesture.commit())) {
        committed = false
        stay(event)
        // It stays in hand, to be put down elsewhere.
        gesture = createGesture()
        if (lastEvent) lead(lastEvent)
        return
      }
      if (nodes !== useScene.getState().nodes) triggerSFX('sfx:item-place')
      swallowNextClick(event)
      finish()
      useViewer.getState().setSelection({ selectedIds: [committedId] })
    }
    const click = (event: GridEvent) => {
      const native = event.nativeEvent?.nativeEvent ?? null
      if (!asShown()) return stay(native)
      follow(inView(event))
      commit(native)
    }
    const release = (event: PointerEvent) => {
      if (!useEditor.getState().placementDragMode && event.button === 0 && overPlan(event))
        commit(event)
    }
    const cancel = () => {
      markToolCancelConsumed()
      gesture.cancel()
      finish()
      selectReleasedNode(node)
    }
    // The release may never be heard: nothing stays shown, and a held drag ends.
    const blur = () => {
      leaving = true
      gesture.cancel('blur')
      leaving = false
      gesture = createGesture()
    }
    const gridMove = (event: GridEvent) => {
      const native = event.nativeEvent?.nativeEvent ?? event.nativeEvent
      if (native && overPlan(native as PointerEvent)) return
      follow(inView(event))
    }
    // Alt pressed or let go with the pointer at rest shows at once.
    const alt = (event: KeyboardEvent) => {
      if (event.key !== 'Alt' || free === (event.type === 'keydown')) return
      free = !free
      if (held && lastEvent) lead(lastEvent)
    }
    const key = (event: KeyboardEvent) => {
      alt(event)
      if (
        event.ctrlKey ||
        event.metaKey ||
        isTypingTarget(event.target) ||
        !(byEnds || isFreeRotatable(node))
      )
        return
      const direction = keyTurn(event.key)
      if (!direction) return
      event.preventDefault()
      turns = [...turns, direction]
      if (carried) carried = { ...carried, turns }
      seen = null
      playRotationKeySFX()
      if (lastEvent) lead(lastEvent)
    }
    window.addEventListener('keydown', key)
    window.addEventListener('keyup', alt)
    const travelled = pressTravel(useEditor.getState().placementDragPointer ?? {})
    const stopDrag = onPlacementDragEnd((event) => {
      // Dragged in one movement, it can have heard of none before this.
      if (!held && travelled(event)) {
        if (overPlan(event)) planMove(event)
        else moveTo(event)
      }
      commit(event)
    }, cancel)
    window.addEventListener('blur', blur)
    emitter.on('grid:move', gridMove)
    emitter.on('grid:click', click)
    emitter.on('tool:cancel', cancel)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointermove', planMove)
    return () => {
      leaving = true
      gesture.cancel()
      closing = true
      cleanup()
      window.removeEventListener('keydown', key)
      window.removeEventListener('keyup', alt)
      window.removeEventListener('blur', blur)
      stopDrag()
      emitter.off('grid:move', gridMove)
      emitter.off('grid:click', click)
      emitter.off('tool:cancel', cancel)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('pointermove', planMove)
    }
  }, [node, scene, headless, levelId, origin])
  return null
}
