import type { SceneEntry } from '@pascal-app/core'
import type { SystemGroup } from '../../../../editor/bim-systems'

export function groupPath(group: SystemGroup | undefined, byKey: ReadonlyMap<string, SystemGroup>) {
  const parents: SystemGroup[] = []
  const seen = new Set<string>()
  let current = group
  while (current && !seen.has(current.key)) {
    parents.push(current)
    seen.add(current.key)
    current = current.parentKey ? byKey.get(current.parentKey) : undefined
  }
  return parents.reverse()
}

const metadataKinds = new Set(['element-type', 'level', 'site', 'building', 'zone', 'unit'])
export function canFocus(entry: SceneEntry) {
  return entry.visible && !metadataKinds.has(entry.kind)
}

export function summarizeGroup(group: SystemGroup, byId: ReadonlyMap<string, SceneEntry>) {
  const runs = new Map<
    NonNullable<SceneEntry['run']>,
    { metres: number; known: number; missing: number }
  >()
  let physical = 0
  for (const id of group.ids) {
    const entry = byId.get(id)
    if (!entry) continue
    if (canFocus(entry)) physical++
    if (!entry.run) continue
    const item = runs.get(entry.run) ?? { metres: 0, known: 0, missing: 0 }
    if (entry.lengthM == null) item.missing++
    else {
      item.known++
      item.metres += entry.lengthM
    }
    runs.set(entry.run, item)
  }
  return { physical, runs }
}

const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
export function searchMembers(
  ids: readonly string[],
  byId: ReadonlyMap<string, SceneEntry>,
  query: string,
) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const members: SceneEntry[] = []
  for (const id of ids) {
    const e = byId.get(id)
    if (e && words.every((word) => e.search.includes(word))) members.push(e)
  }
  return members.sort((a, b) => names.compare(a.name, b.name) || names.compare(a.id, b.id))
}

/** Include group names and their ancestors, even when entries use only a circuit code. */
export function searchGroups(
  byKey: ReadonlyMap<string, SystemGroup>,
  scope: SystemGroup | undefined,
  term: string,
) {
  const words = term.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const matched: SystemGroup[] = []
  if (!words.length) return matched
  for (const group of byKey.values()) {
    if (scope && !group.key.startsWith(scope.key + '/')) continue
    const name = group.name.toLowerCase()
    if (!words.some((w) => name.includes(w))) continue
    const path = groupPath(group, byKey)
      .map((g) => g.name)
      .join(' ')
      .toLowerCase()
    if (words.every((w) => path.includes(w))) matched.push(group)
  }
  return matched.sort((a, b) => names.compare(a.name, b.name))
}

/** Keep one compact snapshot per open branch, including direct jumps via search. */
export type SystemPage = {
  key?: string
  focused: boolean
  query: string
  page: number
  previous?: SystemPage
}

export function systemPage(key?: string, focused = false): SystemPage {
  return { key, focused, query: '', page: 0 }
}

export function visitGroup(current: SystemPage, key: string, focused: boolean): SystemPage {
  let previous: SystemPage | undefined = current
  // Breadcrumb clicks can skip several ancestors. Never push an ancestor
  // onto its own descendant's history.
  while (previous?.key && previous.key !== key && !key.startsWith(previous.key + '/')) {
    previous = previous.previous
  }
  if (previous?.key === key) return { ...previous, focused }
  return { ...systemPage(key, focused), previous }
}
