'use client'

import { resolveTreeParameters, TREE_SEASONS, type TreeNode, usePascalI18n } from '@pascal-app/core'
import { seasonFoliage } from './season'

/**
 * The season dropdown. Picking a season also sets the foliage to that season's colour, so the
 * colour picker always shows what the leaves are drawn in and tunes them from there.
 */
export function TreeSeasonControl({
  node,
  onUpdate,
}: {
  node: TreeNode
  onUpdate: (patch: Partial<TreeNode>) => void
}) {
  const i18n = usePascalI18n()
  const { form, season } = resolveTreeParameters(node)
  const labels = {
    spring: i18n._({ id: 'editor.inspector.option.spring.1ng89l8', message: 'Spring' }),
    summer: i18n._({ id: 'editor.inspector.option.summer.ikvmtw', message: 'Summer' }),
    autumn: i18n._({ id: 'editor.inspector.option.autumn.3bhdtf', message: 'Autumn' }),
    winter: i18n._({ id: 'editor.inspector.option.winter.2zyib0', message: 'Winter' }),
  } as const
  return (
    <div className="flex items-center justify-between px-3 py-2">
      <span className="text-foreground/80 text-xs">
        {i18n._({ id: 'editor.inspector.field.season.5t5ldk', message: 'Season' })}
      </span>
      <select
        className="rounded-md border border-border/50 bg-black/4 px-2 py-1 text-foreground text-xs focus:outline-none focus:ring-1 focus:ring-foreground/30 dark:bg-[#2C2C2E]"
        onChange={(e) => {
          const next = e.target.value as TreeNode['season']
          if (next !== season) onUpdate({ season: next, foliage: seasonFoliage(form, next) })
        }}
        value={season}
      >
        {TREE_SEASONS.map((option) => (
          <option key={option} value={option}>
            {labels[option]}
          </option>
        ))}
      </select>
    </div>
  )
}
