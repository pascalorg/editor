import {
  type AnyNodeId,
  bboxCornerAnchors,
  collectAlignmentAnchors,
  collectParticipants,
  createSceneApi,
  type HandleEditPlan,
  isNativeWall,
  type LiveTransform,
  pauseSpaceDetection,
  resolveAlignment,
  resumeSpaceDetection,
  TUNING,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import type { Ray } from 'three'
import type { CarriedCopies } from '../../lib/carried-copies'
import { commitOrSay } from '../../lib/commit-or-say'
import { acceptEdit } from '../../lib/edit-consent'
import type { GestureCancelReason } from '../../lib/gesture-lifecycle'
import { holdPress, turnKey } from '../../lib/held-press'
import { markGestureCancelled } from '../../lib/input-marks'
import type { PressEvent } from '../../lib/press'
import { endWallGroupDimensions, showWallGroupDimensions } from '../../lib/room-handle-drag'
import { runGesture } from '../../lib/run-gesture'
import { sayChanged } from '../../lib/say-changed'
import { sfxEmitter } from '../../lib/sfx-bus'
import { dragNotice, drawnEdit } from '../../lib/shown-edit'
import type { SpatialPointerId } from '../../lib/spatial-pointer-input'
import useAlignmentGuides from '../../store/use-alignment-guides'
import useEditor, {
  isAlignmentGuideActive,
  isGridSnapActive,
  isMagneticSnapActive,
} from '../../store/use-editor'
import { useGroupDrag } from '../../store/use-group-drag'
import { clearHandleReadout, stopOf, useHandleReadout } from '../../store/use-handle-readout'
import usePlacementPreview from '../../store/use-placement-preview'
import { groupPlanner } from './group-edit'
import {
  groupPlanBounds,
  levelFrame,
  planBoundsCenter,
  rotatePlanBounds,
  type Vec2,
} from './group-transform-shared'
import { type ShownPlan, shownAs } from './handles/descriptor-drag'

export type GroupSession = {
  readonly active: boolean
  /** What the group turns about: the middle of its box, on the plan of its level. */
  readonly pivot: Vec2
  /** Carries the group by a pointer's travel, onto the grid or what it lines up with. */
  carry(travel: Vec2, at: Vec2): void
  /** Turns the group to a bearing from where it stood. */
  turnTo(angle: number, at: Vec2): void
  /** Turns it one step further, as R (1) and T (-1) do. */
  turnStep(direction: 1 | -1): void
  /** Writes what is shown. Stays in hand where that cannot be, or has changed since. */
  drop(keepsRefused?: boolean): void
  /** What is shown, and the scene it was made from. */
  readonly shown: {
    edit: HandleEditPlan
    nodes: ReturnType<typeof useScene.getState>['nodes']
  } | null
  cancel(reason?: GestureCancelReason): void
}

export type GroupSessionOptions = {
  ids: readonly string[]
  levelId: string | null
  /** The member it was taken by. */
  nodeId?: string
  /** The drag's scope label. */
  label: string
  /** The group is copies still in hand: they stand nowhere yet. */
  copies?: CarriedCopies
  /** Turned by a key in one go: it is not picked up first. */
  atOnce?: boolean
  /** The view it is carried in: closing it puts the group back. */
  view?: string
  /** It ended; with a reason when it was called off. */
  onEnd?: (cancelled?: GestureCancelReason) => void
}

/**
 * A group in hand, however it was picked up. It is previewed as the one edit `groupPlanner` makes
 * of it, always from the scene as it stands, and written by the drop in one undo step.
 */
export function beginGroupSession({
  ids,
  levelId,
  nodeId = ids[0],
  label,
  copies,
  atOnce = false,
  view,
  onEnd,
}: GroupSessionOptions): GroupSession | null {
  const { nodes, collections } = useScene.getState()
  const starts = collectParticipants(ids, nodes, levelId)
  const bounds = starts.length ? groupPlanBounds(starts, levelFrame(levelId).inverse) : null
  if (!bounds) return null
  const pivot = planBoundsCenter(bounds)
  const plan = groupPlanner({ ids, levelId, pivot, copies: !!copies })
  const scalars = new Set(
    starts.flatMap((node) =>
      'position' in node && 'rotation' in node && typeof node.rotation === 'number'
        ? [node.id as string]
        : [],
    ),
  )
  const wallIds = starts.flatMap((node) => (isNativeWall(node) ? [node.id as string] : []))
  // Walls alone move square to themselves, not as one box.
  const pushes = !copies && wallIds.length === starts.length

  // What goes along with the group is nothing it can line up with.
  const along = new Set<string>(starts.map(({ id }) => id))
  if (!pushes) for (const [id] of plan(nodes, { turn: 0, by: [0.01, 0.01] }).writes) along.add(id)
  const candidates = pushes
    ? []
    : collectAlignmentAnchors(
        Object.fromEntries(Object.entries(nodes).filter(([id]) => !along.has(id))),
        '',
        levelId,
      )

  let turn = 0
  let by: Vec2 = [0, 0]
  let at: Vec2 = pivot
  let moved = !!copies
  let edit: HandleEditPlan | null = null
  const notice = dragNotice()
  let shown: ShownPlan | null = null
  /** What the hand itself last led to: shown anew after someone else's edit, it is not agreed to. */
  let agreed: ShownPlan | null = null
  /** The scene the edit was last shown in. */
  let seen = nodes
  let listed = collections
  const isSeen = () =>
    seen === useScene.getState().nodes && listed === useScene.getState().collections
  let cancelled: GestureCancelReason | undefined

  for (const { id } of starts) useLiveTransforms.getState().clear(id)
  if (!atOnce) sfxEmitter.emit('sfx:item-pick')
  const gesture = runGesture<null>(
    {
      begin() {},
      preview() {
        ;({ nodes: seen, collections: listed } = useScene.getState())
        edit = plan(seen, { turn, by })
        const { writes, drafts } = drawnEdit(edit, seen)
        shown = shownAs(edit, seen)
        notice.show(edit.refused ? null : edit.notice)
        const stop = stopOf(edit, [at[0], 0, at[1]])
        useHandleReadout.setState({
          nodeId: (wallIds[0] ?? starts[0]!.id) as AnyNodeId,
          items: [],
          drafts,
          edit,
          stop,
        })
        usePlacementPreview.getState().setValidity(!stop || stop.notice, stop?.reason, stop?.at)
        const transforms: Record<string, LiveTransform> = {}
        const overrides: Record<string, Record<string, unknown>> = {}
        for (const [id, data] of writes) {
          overrides[id] = data as Record<string, unknown>
          const { position, rotation } = overrides[id] as Partial<LiveTransform>
          if (scalars.has(id) && position && typeof rotation === 'number')
            transforms[id] = { position, rotation }
        }
        return { transforms, overrides }
      },
      commit(tx) {
        const { create = [], update = [], delete: gone = [] } = edit?.changes ?? {}
        tx.applyNodeChanges({ create: [...create], update: [...update], delete: [...gone] })
      },
      cancel: () => copies?.discard(),
    },
    {
      kind: 'group-move',
      scope: { kind: 'handle-drag', nodeId: (nodeId ?? '') as AnyNodeId, handle: label },
      // Its own members may be deleted by someone else: what is left goes on.
      stale: () => !starts.some(({ id }) => useScene.document.get(id)),
      keepSelection: true,
      refresh: () => show(false),
      view,
      onEnd: (reason) => {
        notice.show()
        cancelled = reason
        useAlignmentGuides.getState().clear()
        clearHandleReadout()
        usePlacementPreview.getState().clear()
        useGroupDrag.setState({ delta: null, rotation: null })
        endWallGroupDimensions()
        onEnd?.(cancelled)
      },
    },
  )

  const show = (byHand = true) => {
    gesture.preview(null)
    if (byHand) agreed = shown
    if (!gesture.active) return
    useGroupDrag.setState({
      delta: by[0] || by[1] ? by : null,
      rotation: turn ? { pivotX: pivot[0], pivotZ: pivot[1], angle: turn } : null,
    })
    if (pushes && !turn && levelId) showWallGroupDimensions(wallIds, levelId, by)
    else endWallGroupDimensions()
  }

  return {
    get active() {
      return gesture.active
    },
    pivot,
    get shown() {
      return edit && { edit, nodes: seen }
    },
    carry(travel, pointer) {
      if (!gesture.active) return
      // The travel is what lands on the grid, so what stood on it in the group still does.
      const step = isGridSnapActive() ? useEditor.getState().gridSnapStep : 0
      const next = travel.map((v) => (step > 0 ? Math.round(v / step) * step : v)) as Vec2
      if (candidates.length && isAlignmentGuideActive()) {
        const box = turn ? rotatePlanBounds(bounds, { x: pivot[0], z: pivot[1] }, turn) : bounds
        const { snap, guides } = resolveAlignment({
          moving: bboxCornerAnchors('group-move', box.minX, box.minZ, box.maxX, box.maxZ).map(
            (anchor) => ({ ...anchor, x: anchor.x + next[0], z: anchor.z + next[1] }),
          ),
          candidates,
          threshold: TUNING.line.align,
        })
        if (snap && isMagneticSnapActive()) {
          next[0] += snap.dx
          next[1] += snap.dz
        }
        useAlignmentGuides.getState().set(guides)
      } else useAlignmentGuides.getState().clear()
      const same = next[0] === by[0] && next[1] === by[1]
      at = pointer
      if (same && edit && isSeen()) {
        agreed = shown
        return
      }
      if (!same || !edit) sfxEmitter.emit('sfx:grid-snap')
      moved = true
      by = next
      show()
    },
    turnTo(angle, pointer) {
      at = pointer
      if (angle === turn && edit && isSeen()) {
        agreed = shown
        return
      }
      turn = angle
      moved = true
      show()
    },
    turnStep(direction) {
      // Yaw turns against the bearing: R turns the group as it turns one node.
      turn -= direction * TUNING.turn.key
      if (Math.abs(Math.sin(turn)) < 1e-9 && Math.cos(turn) > 0) turn = 0
      moved = true
      sfxEmitter.emit('sfx:item-rotate')
      show()
    },
    drop(keepsRefused = true) {
      if (!gesture.active) return
      if (!moved) return gesture.end()
      // Someone else's edit since it was shown: what comes out otherwise is shown first.
      if (!shown || !isSeen()) show(false)
      if (!gesture.active) return
      const before = agreed
      agreed = shown
      if (before && shown !== before && shown?.key !== before.key) {
        sayChanged()
        return
      }
      if (!edit || edit.refused) return
      if (notice.unseen) {
        if (!keepsRefused) sayChanged(notice.unseen)
        return
      }
      const { create = [], update = [], delete: gone = [] } = edit.changes
      if (!copies && !create.length && !update.length && !gone.length) return gesture.end()
      const { changes } = edit
      const write = () => {
        if (!copies) return gesture.commit()
        // Not inside the gesture's own step: undo would put the copies back in hand.
        gesture.end()
        copies.place(changes)
      }
      if (writeGroup(edit, write) && !atOnce) sfxEmitter.emit('sfx:item-place')
    },
    cancel: (reason) => gesture.cancel(reason),
  }
}

/** Where no wall moves, no room is drawn anew: floors and ceilings carried off stay as they are. */
function writeGroup({ rooms }: HandleEditPlan, write: () => void): boolean {
  if (rooms) return commitOrSay(write)
  pauseSpaceDetection()
  try {
    return commitOrSay(write)
  } finally {
    resumeSpaceDetection()
  }
}

/** Turns a group standing in the scene by one step; says why where it does not. */
export function turnGroup(
  options: Pick<GroupSessionOptions, 'ids' | 'levelId' | 'label'>,
  direction: 1 | -1,
): boolean {
  const session = beginGroupSession({ ...options, atOnce: true })
  if (!session) return false
  session.turnStep(direction)
  const { shown } = session
  session.cancel()
  if (!shown) return true
  const { edit, nodes } = shown
  const { create = [], update = [], delete: gone = [] } = edit.changes
  acceptEdit(edit, nodes, () => {
    if (create.length || update.length || gone.length)
      writeGroup(edit, () =>
        createSceneApi(useScene).applyChanges!({ create, update, delete: gone }),
      )
  })
  return true
}

/**
 * A group held by the pointer that pressed it, until that is let go. With a threshold, a press let
 * go before it is a click. Refused or changed at the release, it stays in hand until another.
 */
export function holdGroup({
  press,
  spatial,
  view,
  begin,
  follow,
  onClick,
  immediate = false,
  keepsRefused = true,
}: {
  press: PressEvent
  /** A controller's pointer, followed by its ray. */
  spatial?: { pointerId: SpatialPointerId; onMove: (session: GroupSession, ray: Ray) => void }
  view: string
  begin: (onEnd: () => void) => GroupSession | null
  follow: (session: GroupSession, event: PointerEvent, free: boolean) => void
  onClick?: (event?: PointerEvent) => void
  immediate?: boolean
  /** Whether what cannot be there stays in hand; a turn springs back. */
  keepsRefused?: boolean
}): boolean {
  let session: GroupSession | null = null
  const end = () => {
    held.end()
    if (document.body.style.cursor === 'grabbing') document.body.style.cursor = ''
  }
  const held = holdPress({
    press,
    view,
    spatial: spatial && {
      pointerId: spatial.pointerId,
      onMove: (ray) => session && spatial.onMove(session, ray),
    },
    onStart: () => {
      session = begin(end)
      if (session) document.body.style.cursor = 'grabbing'
      return !!session
    },
    onClick,
    onMove: (event) => session && follow(session, event, held.alt),
    onRelease: () => {
      session?.drop(keepsRefused)
      if (!session?.active) return
      if (keepsRefused) return 'carry'
      session.cancel()
    },
    onCancel: (reason) => (session ? session.cancel(reason) : markGestureCancelled()),
    onKey: (event) => {
      // Under the threshold still: the turn belongs to this drag, not to the group at rest.
      const turned = turnKey(event)
      if (turned && held.start()) session?.turnStep(turned)
      if (turned) return true
      // Put back first; the key then deletes what is selected.
      if (event.key === 'Delete' || event.key === 'Backspace') held.cancel()
      return false
    },
  })
  return !immediate || held.start()
}
