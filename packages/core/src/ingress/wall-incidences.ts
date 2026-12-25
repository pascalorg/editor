import {
  ELEMENT_ACTIVATIONS,
  elementBaseKind,
  isNativeConstruction,
} from '../schema/element-base-kinds'
import type { WallNode } from '../schema/nodes/wall'
import { type PortLink, PortLinks } from '../schema/port-link'
import { isLevelNode } from '../services/storey'
import { planWallJoinEdit } from '../systems/wall/wall-join-edit'
import { deriveWallLinks, readWallJoins, type WallJoinIndex } from '../systems/wall/wall-joins'
import type { SceneQuarantine } from './normalize-scene'

type Wall = WallNode & { links?: PortLink[] }
const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1)
function sortRow(row: PortLink[]) {
  return row.sort(
    (a, b) =>
      compare(a.port, b.port) || compare(a.target, b.target) || compare(a.targetPort, b.targetPort),
  )
}
export function remapWallRow(
  row: PortLink[],
  ids: ReadonlyMap<string, string>,
  stripExternal = false,
) {
  return sortRow(
    row.flatMap((link) =>
      stripExternal && !ids.has(link.target)
        ? []
        : [{ ...link, target: ids.get(link.target) ?? link.target }],
    ),
  )
}

/** Recover only the missing halves of saved incidences. A live edit that invalidates
 * the original complete row leaves the restored participants in quarantine. */
export function* prepareWallIncidences(
  nodes: Record<string, unknown>,
  legacy: ReadonlySet<string>,
  held: SceneQuarantine | undefined,
  fail: (id: string, family: string, cause: unknown) => void,
  roots: readonly string[],
) {
  const indexes: WallJoinIndex[] = []
  const restorations = new Map<string, Array<{ id: string; index: number }>>()
  for (const [id, slot] of Object.entries(held?.links ?? {})) {
    if (!slot.parentId || !(held?.wallLinks?.[id] || legacy.has(id))) continue
    const list = restorations.get(slot.parentId) ?? []
    list.push({ id, index: slot.index })
    restorations.set(slot.parentId, list)
  }
  function* containers() {
    yield { id: '', children: roots }
    for (const id in nodes) {
      const level = nodes[id] as { type: string; children?: string[] }
      yield isLevelNode(level) ? { id, children: level.children ?? [] } : null
    }
  }
  for (const container of containers()) {
    yield
    if (!container) continue
    const { id, children } = container
    const order = [...children]
    for (const slot of (restorations.get(id) ?? []).sort((a, b) => a.index - b.index)) {
      const existing = order.indexOf(slot.id)
      if (existing >= 0) order.splice(existing, 1)
      order.splice(Math.max(0, slot.index), 0, slot.id)
    }
    const walls: Wall[] = []
    for (const key of order) {
      yield
      const wall = nodes[key] as Wall
      if (
        wall &&
        elementBaseKind(wall.type, ELEMENT_ACTIVATIONS)?.traits.includes('joins') &&
        (legacy.has(key) || isNativeConstruction(wall)) &&
        Array.isArray(wall.start) &&
        Array.isArray(wall.end)
      )
        walls.push(wall)
    }
    if (!walls.length) continue
    const historical = walls.filter((w) => legacy.has(w.id) && !held?.wallLinks?.[w.id])
    const derived = historical.length ? deriveWallLinks(historical) : undefined
    const retry = walls.filter((w) => held?.wallLinks?.[w.id])
    const rows = new Map<string, PortLink[]>()
    for (const wall of walls) {
      yield
      const saved = held?.wallLinks?.[wall.id]
      const row = PortLinks.safeParse(saved ?? derived?.get(wall.id) ?? wall.links)
      if (!row.success) fail(wall.id, 'wall', row.error)
      rows.set(wall.id, row.success ? row.data : [])
    }
    for (const wall of retry)
      for (const link of rows.get(wall.id)!) {
        if (held?.wallLinks?.[link.target]) continue
        const row = rows.get(link.target)
        if (row)
          row.push({
            target: wall.id,
            port: link.targetPort,
            targetPort: link.port,
            mode: 'linked',
          })
      }
    if (retry.length) for (const row of rows.values()) sortRow(row)
    try {
      indexes.push(readWallJoins(walls, rows))
    } catch (cause) {
      if (!retry.length) {
        for (const wall of walls) if (rows.get(wall.id)?.length) fail(wall.id, 'wall', cause)
        continue
      }
      for (const wall of retry) fail(wall.id, 'wall', cause)
      const live = walls.filter((w) => !held?.wallLinks?.[w.id])
      const liveRows = new Map(live.map((w) => [w.id, derived?.get(w.id) ?? w.links ?? []]))
      try {
        indexes.push(readWallJoins(live, liveRows))
      } catch (liveCause) {
        for (const wall of live) if (liveRows.get(wall.id)?.length) fail(wall.id, 'wall', liveCause)
      }
    }
  }
  return indexes
}

export function projectWallIncidences(
  indexes: WallJoinIndex[],
  nodes: Record<string, unknown>,
  failed: ReadonlySet<string>,
  held: SceneQuarantine | undefined,
  quarantine: SceneQuarantine,
) {
  for (const [id, links] of Object.entries(held?.wallLinks ?? {}))
    if (failed.has(id)) {
      quarantine.wallLinks ??= {}
      quarantine.wallLinks[id] = links
    }
  for (const index of indexes) {
    const survivors = index.walls.filter((w) => !failed.has(w.id))
    const patch =
      survivors.length === index.walls.length
        ? undefined
        : planWallJoinEdit(index, survivors).forward
    for (const wall of index.walls) {
      const row = index.links.get(wall.id) ?? []
      if (failed.has(wall.id)) {
        quarantine.wallLinks ??= {}
        quarantine.wallLinks[wall.id] = [...row]
      } else nodes[wall.id] = { ...wall, links: patch?.links.get(wall.id) ?? row }
    }
  }
}
