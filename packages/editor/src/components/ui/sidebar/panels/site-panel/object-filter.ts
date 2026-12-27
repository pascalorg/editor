import type { SceneEntry } from '@pascal-app/core'
import { sceneRoles } from '@pascal-app/core'

export const categories = ['all', 'mep', 'furniture', 'walls', 'roof', 'mounted', 'review'] as const
export type Category = (typeof categories)[number]
export type ObjectFilter = {
  category: Category
  query: string
  discipline: string
  kind: string
  system: string
  systemGroup: string
  level: string
  status: string
}

export const noFilters: ObjectFilter = {
  category: 'all',
  query: '',
  discipline: '',
  kind: '',
  system: '',
  systemGroup: '',
  level: '',
  status: '',
}

const isService = (e: SceneEntry) => !!e.discipline || !!e.run
const missingLength = (e: SceneEntry) => !!e.run && e.lengthM == null
const missingSystem = (e: SceneEntry) => isService(e) && !e.system
const matches: Record<Category, (e: SceneEntry, roof?: ReadonlySet<string>) => boolean> = {
  roof: (e, roof) =>
    roof?.has(e.id) ??
    (e.ifcClass === 'IfcRoof' || sceneRoles.roof.entry(e) || sceneRoles.roofSegment.entry(e)),
  all: () => true,
  mep: isService,
  furniture: (e) =>
    !!e.furnishing ||
    e.kind === 'furniture' ||
    e.ifcClass === 'IfcFurniture' ||
    e.ifcClass === 'IfcSystemFurnitureElement',
  walls: (e) =>
    sceneRoles.wall.entry(e) || e.ifcClass === 'IfcWall' || e.ifcClass === 'IfcCurtainWall',
  mounted: (e) => !!e.hostId,
  review: (e) => !!e.issue || missingLength(e) || missingSystem(e),
}

export const classLabel = (e: SceneEntry) => e.ifcClass ?? e.kind
const unique = (labels: Iterable<string>) => [...new Set(labels)].filter(Boolean).sort()

/** The facets and host references are shared by every search on this revision. */
export function objectIndex(entries: SceneEntry[], roof?: ReadonlySet<string>) {
  const byId = new Map<string, SceneEntry>()
  const hosted = new Map<string, SceneEntry[]>()
  const counts = { all: 0, mep: 0, furniture: 0, walls: 0, roof: 0, mounted: 0, review: 0 }
  for (const entry of entries) {
    byId.set(entry.id, entry)
    for (const key of categories) if (matches[key](entry, roof)) counts[key]++
    if (entry.hostId) {
      const list = hosted.get(entry.hostId) ?? []
      list.push(entry)
      hosted.set(entry.hostId, list)
    }
  }
  return {
    byId,
    hosted,
    counts,
    disciplines: unique(entries.map((e) => e.discipline ?? '')),
    classes: unique(entries.map(classLabel)),
    systems: unique(entries.flatMap((e) => e.systemNames ?? [e.system ?? ''])),
    systemGroups: unique(entries.map((e) => e.systemGroup ?? '')),
    levels: unique(entries.map((e) => e.levelId ?? '')),
  }
}

export function matchingObjects(
  entries: SceneEntry[],
  filter: ObjectFilter,
  roof?: ReadonlySet<string>,
) {
  const terms = filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const list: SceneEntry[] = []
  let visible = 0
  const runs = new Map<
    NonNullable<SceneEntry['run']>,
    { length: number; known: number; unknown: number }
  >()
  for (const entry of entries) {
    if (!matches[filter.category](entry, roof)) continue
    if (filter.kind && filter.kind !== classLabel(entry)) continue
    if (filter.discipline && filter.discipline !== entry.discipline) continue
    if (
      filter.system &&
      filter.system !== entry.system &&
      !entry.systemNames?.includes(filter.system)
    )
      continue
    if (filter.systemGroup && filter.systemGroup !== entry.systemGroup) continue
    if (filter.level && filter.level !== entry.levelId) continue
    if (filter.status === 'hidden' && entry.visible) continue
    if (filter.status === 'visible' && !entry.visible) continue
    if (filter.status === 'issue' && !entry.issue) continue
    if (filter.status === 'comment' && !entry.comment) continue
    if (filter.status === 'unknown' && !missingLength(entry)) continue
    if (filter.status === 'unassigned' && !missingSystem(entry)) continue
    if (!terms.every((term) => entry.search.includes(term))) continue
    list.push(entry)
    if (entry.visible) visible++
    if (entry.run) {
      const total = runs.get(entry.run) ?? { length: 0, known: 0, unknown: 0 }
      if (entry.lengthM == null) total.unknown++
      else {
        total.length += entry.lengthM
        total.known++
      }
      runs.set(entry.run, total)
    }
  }
  return { list, visible, runs }
}

/** Follow an outside selection only when that occurrence is in the result set. */
export function resultPage(size: number, page: number, selected: number, count: number) {
  const last = Math.max(0, Math.ceil(count / size) - 1)
  return Math.min(last, selected < 0 ? page : Math.floor(selected / size))
}
