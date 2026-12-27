import type { z } from 'zod'
import type { queryBimTool } from '../agent-tools/query-bim'
import { refuse } from '../agent-tools/refusal'
import { buildSceneIndex, type SceneEntry } from '../services/scene-index'
import { requireLevel } from './level-target'
import type { AgentOperation } from './types'

export type BimQuery = {
  [K in keyof typeof queryBimTool.input]?: z.infer<(typeof queryBimTool.input)[K]>
}
const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase()
const round = (m: number) => Math.round(m * 1e6) / 1e6
export function queryEntries(entries: readonly SceneEntry[], input: BimQuery) {
  const ids = input.ids && new Set(input.ids)
  const words = input.search?.toLowerCase().split(/\s+/)
  const matches = entries.filter(
    (n) =>
      (!ids || ids.has(n.id)) &&
      (!input.levelId || n.levelId === input.levelId) &&
      (!input.run || input.run === n.run) &&
      (!input.discipline || same(n.discipline, input.discipline)) &&
      (!input.system ||
        same(n.system, input.system) ||
        n.systemNames?.some((s) => same(s, input.system!))) &&
      (!input.systemGroup || same(n.systemGroup, input.systemGroup)) &&
      (!input.kind || same(n.kind, input.kind) || same(n.ifcClass, input.kind)) &&
      (!input.visibleOnly || n.visible) &&
      (!words || words.every((w) => n.search.includes(w))),
  )
  const totals = new Map<
    string,
    {
      run: string
      count: number
      measured: number
      lengthM: number | null
      missingLength: number
      missingMaterial: number
      missingSpecification: number
      portSpans: number
    }
  >()
  const breakdown = new Map<
    string,
    {
      run: string
      material: string | null
      specification: string | null
      count: number
      lengthM: number | null
      missingLength: number
    }
  >()
  for (const n of matches) {
    if (!n.run) continue
    const t = totals.get(n.run) ?? {
      run: n.run,
      count: 0,
      measured: 0,
      lengthM: null,
      missingLength: 0,
      missingMaterial: 0,
      missingSpecification: 0,
      portSpans: 0,
    }
    const key = JSON.stringify([n.run, n.material, n.specification])
    const b = breakdown.get(key) ?? {
      run: n.run,
      material: n.material || null,
      specification: n.specification || null,
      count: 0,
      lengthM: null,
      missingLength: 0,
    }
    t.count++
    b.count++
    if (!n.material) t.missingMaterial++
    if (!n.specification) t.missingSpecification++
    if (n.lengthBasis === 'IFC port span') t.portSpans++
    if (n.lengthM === undefined) {
      t.missingLength++
      b.missingLength++
    } else {
      t.measured++
      t.lengthM = (t.lengthM ?? 0) + n.lengthM
      b.lengthM = (b.lengthM ?? 0) + n.lengthM
    }
    totals.set(n.run, t)
    breakdown.set(key, b)
  }
  const { offset = 0, limit = 20 } = input
  const rounded = <T extends { lengthM: number | null }>(t: T) => ({
    ...t,
    lengthM: t.lengthM === null ? null : round(t.lengthM),
  })
  return {
    count: matches.length,
    unit: 'm',
    totals: [...totals.values()].map(rounded),
    breakdown: [...breakdown.values()].slice(0, 50).map(rounded),
    omittedGroups: Math.max(0, breakdown.size - 50),
    results: matches.slice(offset, offset + limit).map(({ search: _, ...n }) => ({
      ...n,
      lengthM: n.lengthM === undefined ? undefined : round(n.lengthM),
    })),
    truncated: offset + limit < matches.length,
    scope:
      'Modeled route lengths, one centerline per route. IFC port spans are estimates. No field verification implied.',
  }
}
export const queryBim: AgentOperation<BimQuery> = (nodes, input) => {
  if (input.levelId) requireLevel(nodes, input.levelId)
  for (const id of input.ids ?? [])
    if (!Object.hasOwn(nodes, id)) refuse('node_not_found', `Node not found: ${id}.`, { id })
  return { result: queryEntries(buildSceneIndex(nodes), input) }
}
