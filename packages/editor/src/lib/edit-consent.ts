import {
  type AnyNode,
  type AnyNodeId,
  capabilityOf,
  editRecord,
  type HandleEditPlan,
  isNativeWall,
  readWallLevel,
  settleSceneEdit,
  useScene,
  type WallEdit,
  wallEdit,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import useEditor from '../store/use-editor'
import useFloorplanMode from '../store/use-floorplan-mode'
import useInteractionScope from '../store/use-interaction-scope'
import { carriedEdit } from './carried-edit'
import { scopeMatcher } from './gesture-lifecycle'
import { nodeWith } from './node-with'
import { editKey } from './shown-edit'
import {
  deletedRoomsNotice,
  goAhead,
  refusalOf,
  type WordedEdit,
  wordedWallEdit,
} from './wall-edit'

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>

/**
 * What a person is asked about: one edit that takes something away, as it was planned on one state
 * of the scene. There is one in the whole editor, and it is open only until something else is
 * begun: `watchQuestion` ends it, whoever put it.
 */
type Question = {
  key: string
  nodes: Nodes
  /** The state of the whole scene, materials and all. */
  revision: ReturnType<typeof useScene.document.revision>
  notice: number
  /** What the person was doing when it was put, or put again. */
  by: Event | null
  /** Keys that have been down since it was asked. */
  held: Set<string>
  /** Writes the edit as planned; null while a drag goes on. */
  write: (() => void) | null
  /** What follows when the button has written it. */
  answered?: () => void
}
let asked: Question | null = null
/** The notice of why the last edit was refused. */
let refusedBy: number | undefined

/** An edit a person agreed to is being written: what writes it does not ask again. */
let agreed = false

const down = new Set<string>()
let pressed: KeyboardEvent | null = null
let doing: Event | null = null
const nameOf = ({ code, key }: KeyboardEvent) => code || key

const FIELD =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="textbox"]'
/** Keys that begin nothing: those held with others, and the way to the button by keyboard. */
const PASSING = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Tab'])

const isIn = (target: EventTarget | null, selector: string) =>
  !!(target as Element | null)?.closest?.(selector)
/** On the notice itself nothing else is begun. */
const isOnNotice = (target: EventTarget | null) => isIn(target, '[data-editor-notice]')

/** Whether a key asks for the same again: the one that asked, in the same place or in none. */
const isSameKey = (by: Event | null, event: KeyboardEvent) =>
  by?.type === 'keydown' &&
  nameOf(by as KeyboardEvent) === nameOf(event) &&
  (by.target === event.target || !isIn(event.target, `button, a, ${FIELD}`))

/** Whether what a person does now begins, calls off or leaves something. */
function isElse(event: Event): boolean {
  switch (event.type) {
    case 'keydown':
      return (
        !isOnNotice(event.target) &&
        !PASSING.has((event as KeyboardEvent).key) &&
        !isSameKey(asked!.by, event as KeyboardEvent)
      )
    case 'pointerdown':
      return !isOnNotice(event.target)
    case 'focusin':
      return isIn(event.target, FIELD)
    case 'focusout': {
      // Without a next place it can be the field that closes on its own question.
      const next = (event as FocusEvent).relatedTarget
      return isIn(event.target, FIELD) && !!next && !isOnNotice(next)
    }
    case 'input':
      return true
  }
  return false
}
const ACTS = ['keydown', 'pointerdown', 'wheel', 'focusin', 'focusout', 'input'] as const

/** The tool and what is selected: another one, and the question was about something else. */
function placeOf(): readonly unknown[] {
  const { phase, mode, tool, room } = useEditor.getState()
  const { selection, selectedSubId } = useViewer.getState()
  return [
    phase,
    mode,
    tool,
    selection.levelId,
    selection.zoneId,
    room?.zoneId,
    selection.selectedIds.join(),
    selectedSubId,
  ]
}

/**
 * Follows all a question depends on: what a person does, the scene it was asked in, and what is in
 * hand and selected. Mounted with what draws the question: undrawn,
 * none is answered.
 */
export function watchQuestion(): () => void {
  // The same key can take the walls in hand again before it asks. If it does not ask, `onTaken`.
  const begin = () => {
    if (doing?.type === 'keydown' && doing.eventPhase && asked)
      if (isSameKey(asked.by, doing as KeyboardEvent)) return
    dropQuestion()
  }
  let place = placeOf()
  const onPlace = () => {
    const now = placeOf()
    if (now.every((value, i) => value === place[i])) return
    place = now
    begin()
  }
  const stops = [
    useScene.document.subscribe(() => {
      if (asked && !isOfNow(asked)) dropQuestion()
    }),
    useInteractionScope.subscribe(({ scope }, { scope: was }) => {
      // What ends, or goes on with other numbers, begins nothing.
      if (scope.kind !== 'idle' && !scopeMatcher(scope)(was)) begin()
    }),
    useEditor.subscribe(onPlace),
    useViewer.subscribe(onPlace),
  ]
  const forget = () => {
    down.clear()
    asked?.held.clear()
  }
  const onAct = (event: Event) => {
    doing = event
    if (asked && isElse(event)) dropQuestion()
  }
  // A control took a key or the wheel that did not put this question.
  const onTaken = (event: Event) => {
    if (!asked || !event.defaultPrevented || asked.by === event || isOnNotice(event.target)) return
    if (event.type === 'keydown') {
      const { key, repeat } = event as KeyboardEvent
      if (!repeat && !PASSING.has(key)) dropQuestion()
    } else if (!isIn(event.target, 'canvas, svg')) dropQuestion()
  }
  const onDown = (event: KeyboardEvent) => {
    pressed = event
    down.add(nameOf(event))
  }
  const onUp = (event: KeyboardEvent) => {
    // A Mac tells of no other key let go while Command is down.
    if (event.key === 'Meta') return forget()
    down.delete(nameOf(event))
    asked?.held.delete(nameOf(event))
  }
  const onBlur = () => {
    forget()
    dropQuestion()
  }
  for (const type of ACTS) window.addEventListener(type, onAct, true)
  window.addEventListener('keydown', onTaken)
  window.addEventListener('wheel', onTaken)
  window.addEventListener('keydown', onDown, true)
  window.addEventListener('keyup', onUp, true)
  window.addEventListener('blur', onBlur)
  return () => {
    for (const stop of stops) stop()
    for (const type of ACTS) window.removeEventListener(type, onAct, true)
    window.removeEventListener('keydown', onTaken)
    window.removeEventListener('wheel', onTaken)
    window.removeEventListener('keydown', onDown, true)
    window.removeEventListener('keyup', onUp, true)
    window.removeEventListener('blur', onBlur)
    forget()
    dropQuestion()
    pressed = null
    doing = null
  }
}

/** Whether the scene is still the one it was asked in. */
const isOfNow = ({ nodes, revision }: Pick<Question, 'nodes' | 'revision'>) =>
  nodes === useScene.getState().nodes && revision === useScene.document.revision()

/**
 * Whether what asks now is a key pressed for it, let go since the question was put. All else counts
 * as one movement that goes on: a wheel, a key held down, a drag, or what is not known.
 */
const isPress = ({ held }: Question): boolean =>
  !!pressed && pressed.eventPhase !== 0 && !pressed.repeat && !held.has(nameOf(pressed))

/** Writes it; why not, where the scene refused it for a door or window it would cut. */
function write(edit: () => void): string | null {
  const within = agreed
  agreed = true
  try {
    edit()
    return null
  } catch (error) {
    const reason = refusalOf(error)
    if (!reason) throw error
    refuse(reason)
    return reason
  } finally {
    agreed = within
  }
}

/** The button: once, and only while this very question is open. */
function answer(question: Question) {
  if (asked !== question || !question.write || !isOfNow(question)) return
  const { notice, drawnNotice } = useFloorplanMode.getState()
  if (notice?.id !== question.notice || drawnNotice !== question.notice) return
  dropQuestion()
  if (!write(question.write)) question.answered?.()
}

/** Puts the question, or lets the one that is up already stay up. */
function ask(
  put: Pick<Question, 'key' | 'nodes' | 'write' | 'answered'>,
  { notice: message, answer: label }: WordedEdit,
) {
  const { showNotice, renewNotice } = useFloorplanMode.getState()
  const by = doing?.eventPhase ? doing : null
  const again = isUp(put) ? asked : null
  const question: Question = again ?? {
    ...put,
    revision: useScene.document.revision(),
    by,
    notice: -1,
    held: new Set(down),
  }
  Object.assign(question, put, { by })
  const button = put.write ? { label: label || goAhead(), run: () => answer(question) } : undefined
  if (again) return renewNotice(button)
  dropQuestion()
  showNotice(message!, button)
  question.notice = useFloorplanMode.getState().notice!.id
  asked = question
}

/** Whether this is what the question on screen asks. */
const isUp = ({ key, nodes }: Pick<Question, 'key' | 'nodes'>): boolean =>
  !!asked &&
  asked.key === key &&
  asked.nodes === nodes &&
  isOfNow(asked) &&
  asked.notice === useFloorplanMode.getState().notice?.id

/** The question, or why one was refused, is about an edit nobody asks for any more. */
export function dropQuestion() {
  const { notice, dismissNotice } = useFloorplanMode.getState()
  const up = notice && (notice.id === asked?.notice || notice.id === refusedBy)
  asked = null
  if (up) dismissNotice()
}

function refuse(reason: string) {
  useFloorplanMode.getState().showNotice(reason)
  refusedBy = useFloorplanMode.getState().notice!.id
}

/** A drag that is called off takes its question along, which nobody could answer yet. */
export function dropDraggedQuestion() {
  if (asked && !asked.write) dropQuestion()
}

/** What a person should know of an edit before it is written, or null. */
export const editWords = ({ reason, notice, refused }: HandleEditPlan): string | null =>
  (refused ? reason : notice) || null

/**
 * Writes an edit, or asks first. The one place that decides it, whatever started the edit: a drag, a
 * key or a typed size. One that takes something away is written only once a person has seen that it
 * does. `shown` is the key of the edit a drag has on screen, with its notice beside the pointer;
 * without one the question is put up instead of the edit. That is answered by a separate act once it
 * has been drawn: a key pressed anew that asks for the same, or its button, which writes this edit
 * and then calls `answered`. False when it is not written now.
 */
export function acceptEdit(
  edit: HandleEditPlan,
  nodes: Nodes,
  writes: () => void,
  { shown, answered }: { shown?: string; answered?: () => void } = {},
): boolean {
  if (edit.refused) {
    if (edit.reason) refuse(edit.reason)
    return false
  }
  if (edit.notice && !agreed) {
    const question = { key: editKey(edit, nodes), nodes, write: writes, answered }
    const seen = isUp(question) && useFloorplanMode.getState().drawnNotice === asked!.notice
    if (shown !== question.key && !(seen && isPress(asked!))) {
      ask(question, edit)
      return false
    }
  }
  dropQuestion()
  return !write(writes)
}

let previewing: { ask: boolean; stopped: boolean } | null = null

/**
 * Shows what a control is being set to. False when that would take a room away: it is not shown,
 * and the control stays at what it showed last. `ask` puts the question for a drag, which goes on
 * and is let go before anybody can answer.
 */
export function previewByHand(run: () => void, { ask = false } = {}): boolean {
  const own = { ask, stopped: false }
  const outer = previewing
  previewing = own
  try {
    run()
  } finally {
    previewing = outer
  }
  return !own.stopped
}

/** Whether an edit may be shown on the nodes while a control is being set. */
export function acceptPreview(update: Updates, plan?: HandleEditPlan | null): boolean {
  const { nodes } = useScene.getState()
  const worded = plan ?? fieldsPlan(nodes, update)
  if (!worded?.notice || worded.refused) {
    if (previewing?.ask) dropQuestion()
    return true
  }
  if (previewing) previewing.stopped = true
  if (previewing?.ask) ask({ key: editKey(worded, nodes), nodes, write: null }, worded)
  return false
}

type Updates = ReadonlyArray<{ id: AnyNodeId; data: Partial<AnyNode> }>
type Outcome = { ok: true } | { ok: false; reason: string }

/** These fields with all that the scene makes of them: what is linked follows, sizes are worked out. */
function settled(nodes: Nodes, update: Updates): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const after = editRecord(nodes as Record<string, AnyNode>)
  for (const { id, data } of update)
    after[id] = Object.fromEntries(
      Object.entries(nodeWith(after[id], data)).filter(([, value]) => value !== undefined),
    ) as AnyNode
  let edit: ReturnType<typeof settleSceneEdit>
  try {
    edit = settleSceneEdit(
      nodes,
      after,
      update.map(({ id }) => id),
    )
  } catch {
    // The scene does not take these as they are. The walls say why, or bring along what is in the way.
    return [...update]
  }
  return [...edit.changed].flatMap((id) => {
    const was = nodes[id as AnyNodeId] as Record<string, unknown> | undefined
    const is = edit.nodes[id] as Record<string, unknown> | undefined
    if (!was || !is) return []
    const keys = new Set([...Object.keys(was), ...Object.keys(is)])
    const data = Object.fromEntries(
      [...keys].flatMap((key) => (was[key] === is[key] ? [] : [[key, is[key]]])),
    )
    return [{ id: id as AnyNodeId, data: data as Partial<AnyNode> }]
  })
}

/**
 * An edit of the walls among these nodes, by what it makes of the rooms on every storey: which
 * fields it writes says nothing. Null for no walls.
 */
function editOfWalls(
  nodes: Nodes,
  { update = [], delete: gone = [] }: { update?: Updates; delete?: readonly AnyNodeId[] },
): WallEdit | null {
  const whole = update.some(({ id }) => isNativeWall(nodes[id])) ? settled(nodes, update) : []
  // An invisible wall bounds rooms as much as one that is built.
  const bounds = gone.filter((id) => nodes[id] && capabilityOf(nodes[id], 'boundsRooms'))
  const levels = new Set(
    [...whole.map(({ id }) => id).filter((id) => isNativeWall(nodes[id])), ...bounds]
      .map((id) => nodes[id]!.parentId)
      .filter((levelId) => levelId && !gone.includes(levelId as AnyNodeId)),
  )
  const edits = [...levels].map((levelId) =>
    wallEdit(
      readWallLevel(nodes, levelId),
      { create: [], update: [...whole], delete: [...bounds] },
      {},
    ),
  )
  const [first] = edits
  if (!first) return null
  const refusal = edits.find(({ refused }) => refused)
  const lost = new Map(edits.flatMap((edit) => edit.lost).map((one) => [one.room.id, one]))
  return {
    ...first,
    refused: !!refusal,
    reason: (refusal ?? edits.find(({ reason }) => reason) ?? first).reason,
    lost: [...lost.values()],
  }
}

let planned: { nodes: Nodes; fields: string; plan: HandleEditPlan | null } | null = null

/** Fields of walls as an edit, in the words a drag shows beside the pointer; null for no walls. */
export function fieldsPlan(nodes: Nodes, update: Updates): HandleEditPlan | null {
  if (!update.some(({ id }) => isNativeWall(nodes[id]))) return null
  // A control shows, commits and asks about the same fields one after the other.
  const fields = JSON.stringify(update, (_, value) => (value === undefined ? '\0' : value))
  if (planned?.nodes !== nodes || planned.fields !== fields) {
    const edit = editOfWalls(nodes, { update })
    planned = { nodes, fields, plan: edit && wordedWallEdit(edit) }
  }
  return planned.plan
}

/**
 * Writes fields of nodes a person set by hand: typed, picked or switched. Whatever does that to a
 * wall comes through here, which asks before it does away with a room. `writes` is for what writes
 * more than the fields themselves: made for these nodes, it is called on no others.
 */
export function editByHand(update: Updates, writes?: () => void, answered?: () => void): Outcome {
  const { nodes } = useScene.getState()
  const { update: whole, refusal } = carriedEdit(update, nodes)
  if (refusal) {
    refuse(refusal)
    return { ok: false, reason: refusal }
  }
  writes ??= () => useScene.getState().updateNodes(whole)
  const worded = fieldsPlan(nodes, update)
  if (worded)
    return acceptEdit(worded, nodes, writes, { answered })
      ? { ok: true }
      : {
          ok: false,
          reason: editWords(worded) ?? useFloorplanMode.getState().notice?.message ?? '',
        }
  dropQuestion()
  const reason = update.length ? write(writes) : null
  return reason ? { ok: false, reason } : { ok: true }
}

/**
 * Deletes what a person chose to. That is asked for already: it goes at once, and what it did to
 * the rooms beside it is said afterwards.
 */
export function deleteByHand(ids: readonly AnyNodeId[]): void {
  const { nodes, deleteNodes } = useScene.getState()
  const edit = editOfWalls(nodes, { delete: ids })
  dropQuestion()
  if (write(() => deleteNodes([...ids]))) return
  const said = edit && deletedRoomsNotice(edit.lost.filter(({ room }) => !ids.includes(room.id)))
  if (said) useFloorplanMode.getState().showNotice(said)
}
