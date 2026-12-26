import {
  getLocale,
  defaultI18n as i18n,
  openedFloor,
  readSceneSnapshot,
  subscribeSceneCommits,
  type ZoneNode,
} from '@pascal-app/core'
import { displayRoomName } from '@pascal-app/viewer/ui'
import useFloorplanMode, { type FloorplanModeNotice } from '../store/use-floorplan-mode'
import { runUndo } from './history'

/** Rooms named one by one; of more, how many. */
const NAMED = 3

export function openedFloorWords(rooms: readonly ZoneNode[]): string {
  if (!rooms.length)
    return i18n._({ id: 'editor.room.openedFloorAbove', message: 'Opened the floor above' })
  const names = [...new Set(rooms.map(({ name }) => displayRoomName(name, i18n)))].sort()
  const more = names.length > NAMED ? names.splice(NAMED - 1).length : 0
  if (more)
    names.push(
      i18n._({
        id: 'editor.room.openedFloorMore',
        message: '{count} more rooms',
        values: { count: more },
      }),
    )
  return i18n._({
    id: 'editor.room.openedFloor',
    message: 'Opened the floor above in {rooms}',
    values: { rooms: new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(names) },
  })
}

/**
 * Says, once it is done, that a person's edit opened floor above, whatever edit it was, with a way
 * back. Other people's edits and an agent's are told of elsewhere; undo and redo go back to what
 * was already said. What else is said of the same edit stays in the one notice.
 */
export function sayWhenFloorOpens(): () => void {
  let fresh: FloorplanModeNotice | null = null
  let said: number | null = null
  const stopNotices = useFloorplanMode.subscribe(({ notice }, { notice: was }) => {
    if (!notice || notice.id === was?.id) return
    fresh = notice
    setTimeout(() => {
      if (fresh === notice) fresh = null
    })
  })
  const stopCommits = subscribeSceneCommits(
    ({ origin, author, before, current, replay, patch, changedNodeIds }) => {
      if (origin !== 'local') return
      const { notice, dismissNotice } = useFloorplanMode.getState()
      // Undo takes back the last edit, which this no longer is.
      if (!patch.automatic && said !== null && notice?.id === said) dismissNotice()
      if (author || replay || !changedNodeIds) return
      const rooms = openedFloor(readSceneSnapshot(before).nodes, readSceneSnapshot(current).nodes)
      if (!rooms) return
      queueMicrotask(() => {
        const { notice, showNotice } = useFloorplanMode.getState()
        const also = fresh && !fresh.answer && notice?.id === fresh.id ? `${fresh.message}\n` : ''
        showNotice(also + openedFloorWords(rooms), {
          label: i18n._({ id: 'editor.room.openedFloorUndo', message: 'Undo' }),
          run: () => {
            useFloorplanMode.getState().dismissNotice()
            runUndo()
          },
          offer: true,
        })
        said = useFloorplanMode.getState().notice!.id
      })
    },
  )
  return () => {
    stopNotices()
    stopCommits()
  }
}
