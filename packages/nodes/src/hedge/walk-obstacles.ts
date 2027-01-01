import {
  HEDGE_EMBED,
  type HedgeFootRun,
  type HedgeNode,
  hedgeLateral,
  hedgeLine,
  hedgeNormal,
  planHedge,
} from '@pascal-app/core'
import type { WalkObstacle, WalkObstacleContext } from '@pascal-app/viewer'
import {
  blockingHeight,
  columnBounds,
  type Point,
  type SolidWriter,
  solid,
} from '../shared/walk-solid'

function writeHedgeRun(out: SolidWriter, run: HedgeFootRun, height: number): void {
  const sections = run.stations.map((station) => {
    const [nx, nz] = hedgeNormal(station)
    const corner = (side: 1 | -1, y: number): Point => {
      const offset = hedgeLateral(station, side * station.half)
      return [station.x + nx * offset, y, station.z + nz * offset]
    }
    const top = station.yTop + height
    return [
      corner(1, station.yR - HEDGE_EMBED),
      corner(1, top),
      corner(-1, top),
      corner(-1, station.yL - HEDGE_EMBED),
    ] as const
  })
  const last = sections.length - 1
  if (last < 1) return
  for (let i = 0; i < (run.ring ? sections.length : last); i++) {
    const a = sections[i]!
    const b = sections[(i + 1) % sections.length]!
    for (let j = 0; j < 4; j++) {
      const k = (j + 1) % 4
      out.quad(a[j]!, b[j]!, b[k]!, a[k]!)
    }
  }
  if (run.ring) return
  const [first, end] = [sections[0]!, sections[last]!]
  out.quad(first[0], first[1], first[2], first[3])
  out.quad(end[0], end[3], end[2], end[1])
}

export function hedgeWalkObstacles(
  node: HedgeNode,
  { ground }: WalkObstacleContext,
): WalkObstacle[] {
  const stations = hedgeLine(node).runs.flatMap((run) => run.stations)
  if (stations.length === 0) return []
  return [
    {
      surface: false,
      bounds: columnBounds(
        stations.map(({ x, z }) => [x, z] as const),
        node.width,
      ),
      *extract() {
        const { runs, withinBudget } = planHedge(node, ground)
        if (!withinBudget) return null
        return solid((out) => {
          for (const run of runs) writeHedgeRun(out, run, blockingHeight(node.height))
        })
      },
    },
  ]
}
