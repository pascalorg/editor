import {
  type AnyNode,
  getLevelDisplayName,
  type HandleEditPlan,
  defaultI18n as i18n,
  type LostRoom,
  needsRoom,
  nodeRegistry,
  type WallEdit,
  type WallReason,
} from '@pascal-app/core'
import { inspectorFieldLabel, nodeLabel } from '../i18n/node-messages'

const calledOf = ({ type = 'collection', name }: { type?: string; name?: string }): string =>
  name || nodeLabel(type, nodeRegistry.get(type)?.presentation?.label ?? type, i18n)

/** Why walls cannot be there, or stop short of it. */
export const wallReason = (reason: WallReason): string =>
  needsRoom(reason)
    ? i18n._({
        id: 'node.wall.move.neededBy',
        message: '{name} needs this space.',
        values: { name: calledOf(reason.needs) },
      })
    : 'shut' in reason
      ? i18n._({
          id: 'node.wall.edit.shut',
          message: '{name} cannot close here.',
          values: { name: calledOf(reason.shut) },
        })
      : 'short' in reason
        ? i18n._({
            id: 'node.wall.edit.tooShort',
            message: '{name} would be too short.',
            values: { name: calledOf(reason.short) },
          })
        : !reason.there.name
          ? i18n._({ id: 'node.wall.draw.alreadyHere', message: 'There is already a wall here.' })
          : i18n._({
              id: 'node.wall.edit.there',
              message: '{name} is already there.',
              values: { name: calledOf(reason.there) },
            })

/** What to say of an edit the scene refused for a door or window it cuts; null for another error. */
export const refusalOf = (error: unknown): string | null =>
  error instanceof Error && 'needs' in error ? wallReason({ needs: error.needs as AnyNode }) : null

/** The settings a floor or ceiling loses are told of alike before and after. */
const settingsGo = (room: string, surface: AnyNode) =>
  nodeRegistry.forNode(surface)?.surfaceRole === 'ceiling'
    ? i18n._({
        id: 'node.wall.edit.ceilingSettings',
        message: 'Part of the ceiling of {room} takes the settings of the rest.',
        values: { room },
      })
    : i18n._({
        id: 'node.wall.edit.floorSettings',
        message: 'Part of the floor of {room} takes the settings of the rest.',
        values: { room },
      })

/** A room that has no wall left goes with everything in it. */
const roomDeleted = (room: string, count: number) =>
  i18n._({
    id: 'node.wall.delete.roomDeleted',
    message:
      '{count, plural, =0 {{room} was deleted.} one {{room} was deleted with # object.} other {{room} was deleted with # objects.}}',
    values: { room, count },
  })

/** What of a room that ends no other has. */
const settingsLost = (settings: readonly string[]): string =>
  settings.length
    ? ` ${i18n._({
        id: 'node.wall.edit.settingsLost',
        message: 'Lost with it: {settings}.',
        values: {
          settings: settings.map((key) => inspectorFieldLabel({ key }, i18n)).join(', '),
        },
      })}`
    : ''

/** What an edit takes away, a line each. */
export const lostRoomsNotice = (losses: readonly LostRoom[]): string | null =>
  losses
    .map((lost) => {
      const room = calledOf(lost.room)
      switch (lost.kind) {
        case 'joins':
          return (
            i18n._({
              id: 'node.wall.edit.roomJoins',
              message: '{room} will join {into}.',
              values: { room, into: calledOf(lost.into) },
            }) + settingsLost(lost.settings)
          )
        case 'opens':
          return i18n._({
            id: 'node.wall.edit.roomOpens',
            message: '{room} on {level} will be left open.',
            values: { room, level: getLevelDisplayName(lost.level) },
          })
        case 'settings':
          return settingsGo(room, lost.surface)
        case 'deleted':
          return roomDeleted(room, lost.objects)
        default:
          return (
            i18n._({
              id: 'node.wall.edit.roomGoes',
              message: '{room} will no longer be a room.',
              values: { room },
            }) + settingsLost(lost.settings)
          )
      }
    })
    .join('\n') || null

/** What a deletion took away, a line each. */
export const deletedRoomsNotice = (losses: readonly LostRoom[]): string | null =>
  losses
    .map((lost) => {
      const room = calledOf(lost.room)
      switch (lost.kind) {
        case 'joins':
          return (
            i18n._({
              id: 'node.wall.delete.roomJoined',
              message: '{room} joined {into}.',
              values: { room, into: calledOf(lost.into) },
            }) + settingsLost(lost.settings)
          )
        case 'opens':
          return i18n._({
            id: 'node.wall.delete.roomOpened',
            message: '{room} on {level} is left open.',
            values: { room, level: getLevelDisplayName(lost.level) },
          })
        case 'settings':
          return settingsGo(room, lost.surface)
        case 'deleted':
          return roomDeleted(room, lost.objects)
        default:
          return (
            i18n._({
              id: 'node.wall.delete.roomGone',
              message: '{room} is no longer a room.',
              values: { room },
            }) + settingsLost(lost.settings)
          )
      }
    })
    .join('\n') || null

/** Yes to an edit that does more than one thing. */
export const goAhead = (): string => i18n._({ id: 'node.wall.edit.goAhead', message: 'Go ahead' })

/** Yes to losing these rooms, as a button says it. */
const answerTo = (losses: readonly LostRoom[]): string => {
  const kinds = new Set(losses.map(({ kind }) => kind))
  if (kinds.size !== 1) return goAhead()
  switch ([...kinds][0]) {
    case 'joins':
      return i18n._({ id: 'node.wall.edit.joinRooms', message: 'Join rooms' })
    case 'opens':
      return i18n._({ id: 'node.wall.edit.leaveOpen', message: 'Leave open' })
    case 'settings':
      return i18n._({ id: 'node.wall.edit.changeSettings', message: 'Change settings' })
    default:
      return i18n._({ id: 'node.wall.edit.removeRoom', message: 'Remove room' })
  }
}

/** An edit in words, with what a button says that accepts it. */
export type WordedEdit = HandleEditPlan & { answer?: string }

/** A planned edit of walls in words, as a drag shows it. */
export const wordedWallEdit = ({ reason, lost, ...edit }: WallEdit): WordedEdit => ({
  ...edit,
  reason: reason && wallReason(reason),
  notice: lostRoomsNotice(lost),
  answer: answerTo(lost),
})
