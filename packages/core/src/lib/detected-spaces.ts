import type { WallNode } from '../schema'
import {
  type ExtractedRoom,
  extractRooms,
  pointToTuple,
  polygonSignature,
  type SpaceBoundaryFace,
} from './room-graph'
import type { BoundaryNode } from './room-topology-index'

export type Space = {
  id: string
  levelId: string
  polygon: Array<[number, number]>
  holes?: Array<Array<[number, number]>>
  wallIds: Array<WallNode['id']>
  boundaryFaces: SpaceBoundaryFace[]
  isExterior: boolean
}

export function buildSpace(levelId: string, room: ExtractedRoom): Space {
  const signature = polygonSignature(room.polygon)
  return {
    id: `space-${levelId}-${signature.slice(0, 12)}`,
    levelId,
    polygon: room.polygon.map(pointToTuple),
    holes: room.holes,
    wallIds: [...new Set(room.boundaryFaces.map((boundary) => boundary.wallId))],
    boundaryFaces: room.boundaryFaces,
    isExterior: false,
  }
}

/** The rooms a level's boundaries close. Reads no store. */
export const spacesWithin = (levelId: string, boundaries: BoundaryNode[]): Space[] =>
  extractRooms(boundaries).map((room) => buildSpace(levelId, room))
