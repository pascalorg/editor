import type { ZoneNode } from '../schema'

export const OUTDOOR_ROOM_TYPES = ['porch', 'deck', 'patio'] as const
export type OutdoorRoomType = (typeof OUTDOOR_ROOM_TYPES)[number]

export function isOutdoorRoomType(value: unknown): value is OutdoorRoomType {
  return typeof value === 'string' && (OUTDOOR_ROOM_TYPES as readonly string[]).includes(value)
}

/** Whether a room is one of the outdoor room types. */
export function isOutdoorRoom(zone: Pick<ZoneNode, 'roomType'>): boolean {
  return isOutdoorRoomType(zone.roomType)
}
