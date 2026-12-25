import {
  type AnyNode,
  getWallCurveLength,
  isNativeWall,
  planWallDivisions,
  runAsSingleSceneHistoryStep,
  TUNING,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import {
  captureElementActionOrigin,
  completeElementAction,
  type ElementActionOrigin,
  isGridSnapActive,
  isMagneticSnapActive,
  triggerSFX,
  useEditor,
  useInteractionScope,
} from '@pascal-app/editor'
import {
  snapWallSplitDistance,
  WALL_SPLIT_MAX_CUTS,
  wallSplitAnchors,
  wallSplitDistance,
  wallSplitDistances,
  wallSplitPreview,
} from './split-preview'
import { useWallSplit, type WallSplitDraft, type WallSplitPiece } from './split-store'

const ownsSplit = () => {
  const { scope } = useInteractionScope.getState()
  return scope.kind === 'reshaping' && scope.reshape === 'split'
}
const currentWall = (draft: WallSplitDraft) => {
  const wall = useScene.getState().nodes[draft.wallId]
  return isNativeWall(wall) ? wall : null
}
/** The pieces of a wall that is one again: an undo, or an edit from elsewhere. */
const whole = (wall: WallNode): WallSplitPiece[] => [
  { id: wall.id, from: 0, to: getWallCurveLength(wall) },
]
const stands = ({ id, from, to }: WallSplitPiece) => {
  const wall = useScene.getState().nodes[id]
  return isNativeWall(wall) && Math.abs(getWallCurveLength(wall) - (to - from)) < 1e-4
}
const withPreview = (draft: Omit<WallSplitDraft, 'preview'>, wall: WallNode): WallSplitDraft => ({
  ...draft,
  preview: wallSplitPreview(
    useScene.getState().nodes,
    wall,
    wallSplitDistances(getWallCurveLength(wall), draft.cuts, draft.distance),
  ),
})

let teardown: (() => void) | null = null
// The room the wall was drilled from: a committed split lands back on it.
let origin: ElementActionOrigin | null = null
// The pieces after each cut, latest last. Undo and redo step `at` along them.
let cuts: WallSplitPiece[][] = []
let at = 0
let writing = false

/**
 * A split session: the wall's `reshaping` scope (so the snapping chip and the
 * kind's HUD hints resolve), one centred cut, and the watchers that end it —
 * Esc, the wall or its edit rights going away, another interaction, leaving
 * select mode. Each click cuts and the session stays for the next one. Both
 * views render the same draft; either can commit.
 */
export function openWallSplit(wall: WallNode) {
  if (useScene.getState().readOnly) return
  closeWallSplit()
  origin = captureElementActionOrigin([wall.id])
  cuts = [whole(wall)]
  at = 0
  useEditor.getState().setMode('select')
  useInteractionScope
    .getState()
    .begin({ kind: 'reshaping', nodeId: wall.id, reshape: 'split', driver: 'tool' })
  useWallSplit.getState().setDraft(
    withPreview(
      {
        wallId: wall.id,
        pieces: cuts[0]!,
        cuts: 1,
        distance: getWallCurveLength(wall) / 2,
        snap: null,
      },
      wall,
    ),
  )
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopImmediatePropagation()
    leaveWallSplit()
  }
  const stopScene = useScene.subscribe((state, previous) => {
    if (state.readOnly || !isNativeWall(state.nodes[wall.id])) closeWallSplit()
    else if (state.nodes !== previous.nodes && !writing) refreshWallSplit()
  })
  const stopScope = useInteractionScope.subscribe(({ scope }) => {
    if (!(scope.kind === 'reshaping' && scope.reshape === 'split')) closeWallSplit()
  })
  const stopEditor = useEditor.subscribe((state) => {
    if (
      state.mode !== 'select' ||
      state.isCaptureMode ||
      state.isPreviewMode ||
      state.isFirstPersonMode
    )
      closeWallSplit()
  })
  const hasWindow = typeof window !== 'undefined'
  if (hasWindow) window.addEventListener('keydown', onKey, true)
  teardown = () => {
    if (hasWindow) window.removeEventListener('keydown', onKey, true)
    stopScene()
    stopScope()
    stopEditor()
  }
}

/** Done cutting: back to the room the wall was drilled from, when it was cut. */
export function leaveWallSplit() {
  const from = at > 0 ? origin : null
  closeWallSplit()
  completeElementAction(from)
}

export function closeWallSplit() {
  const stop = teardown
  teardown = null
  origin = null
  cuts = []
  at = 0
  stop?.()
  useWallSplit.getState().setDraft(null)
  useInteractionScope
    .getState()
    .endIf((scope) => scope.kind === 'reshaping' && scope.reshape === 'split')
}

/** The pointer's distance along the wall as the split opened on it; Alt (`free`) skips snapping. */
export function hoverWallSplit(station: number, free = false) {
  const draft = useWallSplit.getState().draft
  if (!draft || !ownsSplit()) return
  const piece = draft.pieces.find(({ to }) => station <= to) ?? draft.pieces.at(-1)!
  const other = piece.id !== draft.wallId
  // Several cuts stay evenly spaced, so the pointer only says on which piece.
  if (draft.cuts > 1 && !other) return
  const wall = currentWall({ ...draft, wallId: piece.id })
  if (!wall) return closeWallSplit()
  const raw = station - piece.from
  const { distance, snap } =
    free || draft.cuts > 1
      ? { distance: raw, snap: null }
      : snapWallSplitDistance(wall, raw, {
          gridStep: isGridSnapActive() ? useEditor.getState().gridSnapStep : null,
          anchors: isMagneticSnapActive()
            ? wallSplitAnchors(useScene.getState().nodes, wall)
            : null,
          tolerance: TUNING.line.wallCut,
        })
  if (!other && distance === draft.distance && snap?.kind === draft.snap?.kind) return
  useWallSplit
    .getState()
    .setDraft(withPreview({ ...draft, wallId: piece.id, distance, snap }, wall))
}

export function setWallSplitCuts(cuts: number) {
  const draft = useWallSplit.getState().draft
  if (!draft || !ownsSplit()) return
  const next = Math.min(WALL_SPLIT_MAX_CUTS, Math.max(1, Math.round(cuts)))
  if (next === draft.cuts) return
  const wall = currentWall(draft)
  if (!wall) return closeWallSplit()
  useWallSplit.getState().setDraft(withPreview({ ...draft, cuts: next }, wall))
}

/** Re-plan against the current scene (after an undo or an external edit). */
export function refreshWallSplit() {
  const draft = useWallSplit.getState().draft
  if (!draft) return
  const first = useScene.getState().nodes[cuts[0]![0]!.id]
  if (!isNativeWall(first)) return closeWallSplit()
  at = cuts.length - 1
  while (at >= 0 && !cuts[at]!.every(stands)) at--
  // Reshaped from elsewhere: the wall as it stands is where the split goes on.
  if (at < 0) {
    cuts = [whole(first)]
    at = 0
  }
  const pieces = cuts[at]!
  const wallId = pieces.some(({ id }) => id === draft.wallId) ? draft.wallId : pieces[0]!.id
  const wall = currentWall({ ...draft, wallId })
  if (!wall) return closeWallSplit()
  useWallSplit.getState().setDraft(withPreview({ ...draft, pieces, wallId }, wall))
}

/** Cuts at the marks, in one undo step, and stays for the next cut. */
export function commitWallSplit() {
  const draft = useWallSplit.getState().draft
  const current = useScene.getState()
  if (!draft || current.readOnly || !ownsSplit()) return
  const wall = currentWall(draft)
  if (!wall) return closeWallSplit()
  const checked = withPreview(draft, wall)
  if (!checked.preview.valid) return useWallSplit.getState().setDraft(checked)
  const { distances } = checked.preview
  const plan = planWallDivisions(current.nodes, wall.id, distances)
  writing = true
  try {
    runAsSingleSceneHistoryStep(useScene, () => current.applyNodeChanges(plan.changes))
  } finally {
    writing = false
  }
  cuts.splice(
    ++at,
    cuts.length,
    piecesAfter(
      checked,
      wall,
      distances,
      plan.changes.create.map(({ node }) => node),
    ),
  )
  triggerSFX('sfx:structure-build')
  // The next mark waits in the middle of the piece after the cut, until the pointer moves.
  const pieces = cuts[at]!
  const next = pieces[pieces.findIndex(({ id }) => id === wall.id) + 1] ?? pieces[0]!
  const rest = currentWall({ ...draft, wallId: next.id })
  if (!rest) return closeWallSplit()
  useWallSplit
    .getState()
    .setDraft(
      withPreview(
        { wallId: next.id, pieces, cuts: 1, distance: (next.to - next.from) / 2, snap: null },
        rest,
      ),
    )
}

/** The pieces with one of them cut: it keeps its start, and the new walls follow it in order. */
function piecesAfter(
  { pieces }: WallSplitDraft,
  wall: WallNode,
  distances: readonly number[],
  created: readonly AnyNode[],
): WallSplitPiece[] {
  const { from, to } = pieces.find(({ id }) => id === wall.id)!
  const edges = [0, ...[...distances].sort((a, b) => a - b), to - from]
  const walls = created
    .filter((node): node is WallNode => isNativeWall(node))
    .map((node) => ({ id: node.id, at: wallSplitDistance(wall, node.start) }))
    .sort((a, b) => a.at - b.at)
  const ids = [wall.id, ...walls.map(({ id }) => id)]
  return pieces.flatMap((piece) =>
    piece.id === wall.id
      ? ids.map((id, index) => ({
          id,
          from: from + edges[index]!,
          to: from + edges[index + 1]!,
        }))
      : [piece],
  )
}
