import {
  junctionAtEnd,
  miterAtEnd,
  type PolygonInput,
  type WallIntersection,
  type WallMiterData,
  type WallNode,
  type WallSlabSupport,
  wallEndKey,
} from '@pascal-app/core'

const PROUD_KEY_PRECISION = 1e6

function proudKey(proud: number) {
  return Math.round(proud * PROUD_KEY_PRECISION) / PROUD_KEY_PRECISION
}

export function treatmentProudKeys(proudOffsets: readonly number[]): number[] {
  return [...new Set([0, ...proudOffsets.map(proudKey)])].sort((a, b) => a - b)
}

export type WallTreatmentLevelData = {
  walls: readonly WallNode[]
  supports?: ReadonlyMap<string, WallSlabSupport>
  miterDataByProud: ReadonlyMap<number, WallMiterData>
  /** The outlines of the floor's openings. */
  voids?: readonly PolygonInput[]
}

export type WallJoints = {
  offset: number
  ends: {
    key: string
    intersection?: WallIntersection
    junction?: ReturnType<WallMiterData['junctions']['get']>
  }[]
}

/** Only the two endpoint results are transferred. Through walls can have many unrelated taps. */
export function wallJoints(wall: WallNode, data: WallMiterData, offset: number): WallJoints {
  return {
    offset,
    ends: (['start', 'end'] as const).map((end) => {
      const [x, y] = wall[end]
      const key = wallEndKey(wall.id, end)
      return {
        key,
        intersection: miterAtEnd(data, wall.id, end, { x, y }),
        junction: offset === 0 ? junctionAtEnd(data, wall, end) : undefined,
      }
    }),
  }
}

export function readWallJoints(wall: WallNode, joints: WallJoints): WallMiterData {
  const endKeys = new Map<string, string>()
  const data: WallMiterData = { endKeys, junctions: new Map(), junctionData: new Map() }
  for (const { key, intersection, junction } of joints.ends) {
    endKeys.set(key, key)
    if (intersection) data.junctionData.set(key, new Map([[wall.id, intersection]]))
    if (junction) data.junctions.set(key, junction)
  }
  return data
}

export function treatmentMiterDataForProud(
  levelData: WallTreatmentLevelData,
  proud: number,
): WallMiterData | undefined {
  return levelData.miterDataByProud.get(proudKey(proud))
}
