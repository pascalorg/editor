import {
  type DoorNode,
  getOpeningWallPlacement,
  type WallNode,
  type WindowNode,
} from '@pascal-app/core'

/** Put the opening's wall-relative placement into the level's world frame. */
export function openingWorldPosition(
  wall: WallNode,
  opening: DoorNode | WindowNode,
  levelY: number,
  slabY: number,
) {
  const {
    position: [x, y, z],
  } = getOpeningWallPlacement(wall, opening, { [wall.id]: wall, [opening.id]: opening })
  const angle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
  return [
    wall.start[0] + x * Math.cos(angle) - z * Math.sin(angle),
    slabY + y + levelY,
    wall.start[1] + x * Math.sin(angle) + z * Math.cos(angle),
  ]
}
