import { bestJoin, TUNING } from '@pascal-app/core'
import type { ScenePort } from './ports'

export type PortScreenPoint = { x: number; y: number; depth: number }

export function findScreenPort(
  ports: readonly ScenePort[],
  pointer: readonly [number, number],
  project: (point: ScenePort['position']) => PortScreenPoint | null,
  source: Pick<ScenePort, 'nodeId' | 'id'> | null,
  radius = TUNING.run.connectionPx,
): { port: ScenePort; screen: PortScreenPoint } | null {
  const offers = ports.flatMap((port) => {
    if (source?.nodeId === port.nodeId && source.id === port.id) return []
    const screen = project(port.position)
    const pixels = screen ? Math.hypot(screen.x - pointer[0], screen.y - pointer[1]) : Infinity
    if (!screen || !(pixels <= radius)) return []
    // On screen what is right on it is so many pixels, which stand for so far in the scene.
    const gap = (pixels / TUNING.run.joinedPx) * TUNING.wall.touch
    const end = { position: port.position }
    return [{ a: { end }, b: { end }, seen: { gap, depth: screen.depth }, port, screen }]
  })
  const best = bestJoin(offers, { nodes: {} })
  return best && { port: best.port, screen: best.screen }
}
